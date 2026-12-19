"""Game process lifecycle."""

import base64
import binascii
import json
import os
import re
import socket
import struct
import subprocess
import threading
import time
import uuid
import zlib
from pathlib import Path

from ..config import DATA_DIR
from ..crash import diagnose_crash
from ..game_options import write_game_options
from ..instances import (backup_instance_worlds, instance_game_dir,
                         instance_label, instance_mods_dir, parse_java_args,
                         sync_datapacks_to_worlds, write_instance)
from ..java_runtime import ensure_java
from ..loaders import (console_java, neoforge_runtime_missing,
                       repair_neoforge_runtime)
from ..logging_setup import log
from ..vanilla import fetch_missing_libraries
from ..versions import (build_command, game_version_of, load_version,
                        version_meta)
from ..util import InstallCancelled, atomic_write_text


def quick_play_supported(version_id: str) -> bool:
    """Quick Play arguments ship with Minecraft 1.20 and newer releases."""
    match = re.match(r"^(\d+)\.(\d+)", str(version_id or ""))
    if not match:
        return False
    return (int(match.group(1)), int(match.group(2))) >= (1, 20)


# The game session marker survives a launcher crash: on the next start the
# launcher can see that Minecraft is still running and avoid launching a second
# copy of the same profile.
SESSION_MARKER = DATA_DIR / "game_session.json"


def _read_sessions() -> dict:
    try:
        data = json.loads(SESSION_MARKER.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    return data if isinstance(data, dict) else {}


def _write_sessions(data: dict) -> None:
    if data:
        atomic_write_text(SESSION_MARKER, json.dumps(data))
        return
    try:
        SESSION_MARKER.unlink(missing_ok=True)
    except OSError:
        pass


def _remember_session(slug: str, name: str, pid: int) -> None:
    data = _read_sessions()
    data[str(slug)] = {"name": str(name or ""), "pid": int(pid),
                       "started": time.time()}
    _write_sessions(data)


def _forget_session(slug: str, pid: int | None = None) -> None:
    data = _read_sessions()
    current = data.get(str(slug))
    if not isinstance(current, dict):
        return
    if pid is not None and int(current.get("pid") or 0) != int(pid):
        return
    data.pop(str(slug), None)
    _write_sessions(data)


def _pid_alive(pid) -> bool:
    """True while a Windows process with this pid is still running."""
    try:
        pid = int(pid)
    except (TypeError, ValueError):
        return False
    if pid <= 0:
        return False
    try:
        import ctypes
        from ctypes import wintypes

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.OpenProcess.restype = wintypes.HANDLE
        kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL,
                                         wintypes.DWORD]
        kernel32.WaitForSingleObject.restype = wintypes.DWORD
        kernel32.WaitForSingleObject.argtypes = [wintypes.HANDLE,
                                                 wintypes.DWORD]
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        synchronize = 0x00100000
        handle = kernel32.OpenProcess(synchronize, False, pid)
        if not handle:
            return False
        try:
            return kernel32.WaitForSingleObject(handle, 0) == 0x102
        finally:
            kernel32.CloseHandle(handle)
    except Exception:
        return False


class _ExternalProcess:
    """A game that outlived the launcher; only its pid is known."""

    def __init__(self, pid):
        self.pid = int(pid)

    def poll(self):
        return None if _pid_alive(self.pid) else 0


# Play time is persisted locally each minute and profile totals are reconciled
# with the Nexi site while the launcher is online.
PLAYTIME_POLL_SECONDS = 2
PRESENCE_HEARTBEAT_SECONDS = 60
SERVER_PING_TIMEOUT = 2.0
SERVER_STATUS_VERSION = 765
SERVER_ICON_MAX_BYTES = 64 * 1024


def _read_varint(data, offset=0):
    value = 0
    shift = 0
    while offset < len(data) and shift < 35:
        byte = data[offset]
        offset += 1
        value |= (byte & 0x7f) << shift
        if not byte & 0x80:
            return value, offset
        shift += 7
    raise ValueError("Invalid Minecraft VarInt")


def _write_varint(value):
    out = bytearray()
    value = max(0, int(value))
    while True:
        byte = value & 0x7f
        value >>= 7
        if value:
            byte |= 0x80
        out.append(byte)
        if not value:
            return bytes(out)


def _normalize_server_icon(encoded):
    """Accept only small, valid PNG bytes from Minecraft server metadata."""
    value = str(encoded or "")
    prefix = "data:image/png;base64,"
    if value.startswith(prefix):
        value = value[len(prefix):]
    if not value or len(value) > SERVER_ICON_MAX_BYTES * 2:
        return ""
    try:
        raw_icon = base64.b64decode(value, validate=True)
    except (ValueError, binascii.Error):
        return ""
    if (len(raw_icon) > SERVER_ICON_MAX_BYTES
            or not raw_icon.startswith(b"\x89PNG\r\n\x1a\n")):
        return ""
    return "data:image/png;base64," + base64.b64encode(raw_icon).decode("ascii")


def _read_servers_dat(game_dir):
    """Parse Minecraft's servers.dat into ``[{"name", "ip", "icon"}]``.

    The file is a gzipped (or plain, in newer versions) NBT tree whose
    ``servers`` list keeps the order the player last saw in the multiplayer
    screen. Any malformed data yields an empty list.
    """
    path = Path(game_dir) / "servers.dat"
    try:
        file_data = path.read_bytes()
        if len(file_data) > 2 * 1024 * 1024:
            return []
        if file_data.startswith(b"\x1f\x8b"):
            decompressor = zlib.decompressobj(16 + zlib.MAX_WBITS)
            raw = decompressor.decompress(file_data, 8 * 1024 * 1024 + 1)
            if (len(raw) > 8 * 1024 * 1024
                    or decompressor.unconsumed_tail or not decompressor.eof):
                return []
        else:
            # Newer Minecraft versions may store servers.dat as plain NBT.
            raw = file_data
            if len(raw) > 8 * 1024 * 1024:
                return []
        offset = 0

        def take(size):
            nonlocal offset
            if size < 0 or offset + size > len(raw):
                raise ValueError("Truncated NBT data")
            value = raw[offset:offset + size]
            offset += size
            return value

        def read_string():
            size = struct.unpack(">H", take(2))[0]
            if size > 32767:
                raise ValueError("Invalid NBT string")
            return take(size).decode("utf-8")

        def read_payload(tag, depth=0):
            if depth > 64:
                raise ValueError("NBT nesting too deep")
            if tag == 1:
                return take(1)
            if tag == 2:
                return take(2)
            if tag in (3, 5):
                return take(4)
            if tag in (4, 6):
                return take(8)
            if tag in (7, 11, 12):
                count = struct.unpack(">i", take(4))[0]
                if count < 0 or count > 1000000:
                    raise ValueError("Invalid NBT array")
                return take(count * {7: 1, 11: 4, 12: 8}[tag])
            if tag == 8:
                return read_string()
            if tag == 9:
                child_tag = struct.unpack(">b", take(1))[0]
                count = struct.unpack(">i", take(4))[0]
                if count < 0 or count > 100000:
                    raise ValueError("Invalid NBT list")
                return [read_payload(child_tag, depth + 1)
                        for _ in range(count)]
            if tag == 10:
                compound = {}
                while True:
                    child_tag = struct.unpack(">b", take(1))[0]
                    if child_tag == 0:
                        return compound
                    child_name = read_string()
                    compound[child_name] = read_payload(child_tag, depth + 1)
            raise ValueError("Unknown NBT tag")

        root_tag = struct.unpack(">b", take(1))[0]
        if root_tag != 10:
            return []
        read_string()
        root = read_payload(root_tag)
        servers = root.get("servers", []) if isinstance(root, dict) else []
        entries = []
        for entry in servers if isinstance(servers, list) else []:
            if not isinstance(entry, dict):
                continue
            ip = " ".join(str(entry.get("ip", "")).split())[:200]
            if not ip:
                continue
            entries.append({
                "name": " ".join(str(entry.get("name", "")).split())[:120],
                "ip": ip,
                "icon": _normalize_server_icon(entry.get("icon", "")),
            })
        return entries
    except (OSError, EOFError, ValueError, UnicodeError, struct.error,
            zlib.error):
        return []


def _server_list_entry(game_dir, host, port):
    """Read the saved server name and icon from Minecraft's servers.dat."""
    for entry in _read_servers_dat(game_dir):
        saved_ip = entry["ip"].lower()
        if saved_ip not in (host.lower(), f"{host}:{port}".lower()):
            continue
        return entry["name"], entry["icon"]
    return "", ""


def world_for_quick_play(game_dir, world: str) -> str:
    """Return a valid local saves/ folder name, or an empty string."""
    name = str(world or "")
    if not name or name in (".", "..") or Path(name).name != name:
        return ""
    return name if (Path(game_dir) / "saves" / name).is_dir() else ""


def _split_server_address(address: str) -> tuple[str, int]:
    """Split ``host[:port]`` (IPv6 in brackets allowed) into host and port."""
    text = str(address or "").strip()
    if not text or any(ch.isspace() for ch in text):
        return "", 25565
    host, port = text, 25565
    if text.startswith("["):
        closing = text.find("]")
        if closing < 0:
            return "", 25565
        host = text[1:closing]
        rest = text[closing + 1:]
        if rest.startswith(":"):
            try:
                port = int(rest[1:])
            except ValueError:
                return "", 25565
        elif rest:
            return "", 25565
    elif text.count(":") == 1:
        host, raw_port = text.split(":", 1)
        try:
            port = int(raw_port)
        except ValueError:
            return "", 25565
    elif text.count(":") > 1:
        # A bare IPv6 address without a port.
        host = text
    if not host or not 1 <= port <= 65535:
        return "", 25565
    if not re.fullmatch(r"[A-Za-z0-9._\-\[\]:]+", host):
        return "", 25565
    return host, port


def _server_status(host, port):
    """Query a Java server for its MOTD and favicon with a short timeout."""
    host = str(host or "").strip().strip("[]")
    try:
        port = int(port or 25565)
        if not host or not 1 <= port <= 65535:
            return "", ""
        with socket.create_connection((host, port), timeout=SERVER_PING_TIMEOUT) as conn:
            conn.settimeout(SERVER_PING_TIMEOUT)
            host_bytes = host.encode("utf-8")
            handshake = (b"\x00" + _write_varint(SERVER_STATUS_VERSION)
                         + _write_varint(len(host_bytes)) + host_bytes
                         + struct.pack(">H", port) + b"\x01")
            packet = _write_varint(len(handshake)) + handshake + b"\x01\x00"
            conn.sendall(packet)
            length = 0
            shift = 0
            while shift < 35:
                byte = conn.recv(1)
                if not byte:
                    raise OSError("Server closed status connection")
                value = byte[0]
                length |= (value & 0x7f) << shift
                if not value & 0x80:
                    break
                shift += 7
            if not 0 < length <= 1024 * 1024:
                raise ValueError("Invalid status packet size")
            payload = bytearray()
            while len(payload) < length:
                chunk = conn.recv(min(65536, length - len(payload)))
                if not chunk:
                    raise OSError("Incomplete status packet")
                payload.extend(chunk)
        packet_id, offset = _read_varint(payload)
        if packet_id != 0:
            return "", ""
        json_length, offset = _read_varint(payload, offset)
        if json_length > len(payload) - offset:
            return "", ""
        status = json.loads(bytes(payload[offset:offset + json_length]).decode("utf-8"))
        if not isinstance(status, dict):
            return "", ""
        description = status.get("description", "")
        if isinstance(description, dict):
            parts = [description.get("text", "")]
            parts.extend(child.get("text", "") for child in description.get("extra", [])
                         if isinstance(child, dict))
            description = "".join(str(part) for part in parts)
        elif isinstance(description, list):
            description = "".join(
                str(part.get("text", "")) if isinstance(part, dict) else str(part)
                for part in description)
        name = re.sub(r"§.", "", str(description)).strip()
        name = " ".join(name.split())[:120]
        return name, _normalize_server_icon(status.get("favicon", ""))
    except (OSError, EOFError, ValueError, UnicodeError, struct.error,
            zlib.error):
        return "", ""


class LaunchApi:
    def _game_line(self, line):
        if self._log_queue.qsize() < 5000:
            self._log_queue.put(line)

    def _adopt_previous_sessions(self):
        """Re-attach games that were still running when the launcher died."""
        if getattr(self, "_sessions_adopted", False):
            return
        self._sessions_adopted = True
        data = _read_sessions()
        changed = False
        for slug, info in list(data.items()):
            pid = int(info.get("pid") or 0) if isinstance(info, dict) else 0
            if not _pid_alive(pid):
                data.pop(slug, None)
                changed = True
                continue
            with self._game_lock:
                if slug in self._game_processes:
                    continue
                process = _ExternalProcess(pid)
                self._game_processes[slug] = process
            log.info("game %r is still running (pid %s) — reattached", slug, pid)
            threading.Thread(target=self._watch_external,
                             args=(process, slug), daemon=True).start()
        if changed:
            _write_sessions(data)

    def _watch_external(self, process, slug):
        """Watch a reattached game and announce its exit once it ends."""
        while process.poll() is None:
            time.sleep(2.0)
        with self._game_lock:
            if self._game_processes.get(slug) is process:
                self._game_processes.pop(slug, None)
        _forget_session(slug, process.pid)
        self._event("gameproc", running=False, slug=slug,
                    message="The game has closed.")

    def _running_slugs(self):
        """Slugs whose game process is still alive."""
        with self._game_lock:
            items = list(self._game_processes.items())
            slugs = []
            for slug, process in items:
                try:
                    alive = process is not None and process.poll() is None
                except (OSError, ValueError):
                    alive = False
                if alive:
                    slugs.append(slug)
                elif self._game_processes.get(slug) is process:
                    self._game_processes.pop(slug, None)
        return slugs

    def _instance_running(self, slug):
        return str(slug or "") in self._running_slugs()

    def _game_running(self):
        return bool(self._running_slugs())

    def _store_playtime(self, slug, seconds, account_id=""):
        """Persist this profile's lifetime time and per-account increments."""
        seconds = int(seconds)
        if seconds <= 0:
            return
        account_id = str(account_id or "")
        with self._lock:
            instance = next((item for item in self.instances
                             if item.get("_slug") == slug), None)
            if instance is None:
                return
            try:
                total = max(0, int(instance.get("playtime") or 0))
            except (TypeError, ValueError):
                total = 0
            instance["playtime"] = total + seconds
            by_account = instance.get("playtime_by_account")
            if account_id:
                if not isinstance(by_account, dict) or not by_account:
                    # Existing local time is imported for the first Nexi ID.
                    by_account = {account_id: total}
                else:
                    by_account = dict(by_account)
                    unassigned = max(0, int(
                        instance.get("playtime_unassigned") or 0))
                    by_account[account_id] = max(
                        0, int(by_account.get(account_id) or 0)) + unassigned
                    instance["playtime_unassigned"] = 0
                by_account[account_id] = max(
                    0, int(by_account.get(account_id) or 0)) + seconds
                instance["playtime_by_account"] = by_account
            elif isinstance(by_account, dict):
                instance["playtime_unassigned"] = max(
                    0, int(instance.get("playtime_unassigned") or 0)) + seconds
            write_instance(instance["_root"], instance)
        self._event("refresh")

    def _sync_profile_playtime(self, slug, account_id="", quiet=True):
        """Sync one build's cumulative total; duplicate syncs are harmless."""
        account_id = str(account_id or self._current_site_account_id(slug))
        if not account_id:
            return False
        with self._lock:
            instance = next((item for item in self.instances
                             if item.get("_slug") == slug), None)
            if instance is None:
                return False
            try:
                total = max(0, int(instance.get("playtime") or 0))
            except (TypeError, ValueError):
                total = 0
            by_account = instance.get("playtime_by_account")
            changed = False
            if not isinstance(by_account, dict) or not by_account:
                # Import the existing per-build counter to the current Nexi
                # account once; future time is attributed by _store_playtime.
                by_account = {account_id: total}
                instance["playtime_by_account"] = by_account
                changed = True
            else:
                by_account = dict(by_account)
                unassigned = max(0, int(
                    instance.get("playtime_unassigned") or 0))
                if unassigned:
                    by_account[account_id] = max(
                        0, int(by_account.get(account_id) or 0)) + unassigned
                    instance["playtime_unassigned"] = 0
                    instance["playtime_by_account"] = by_account
                    changed = True
            seconds = max(0, int(by_account.get(account_id) or 0))
            profile_id = str(instance.get("activity_profile_id") or "")
            if not profile_id:
                profile_id = uuid.uuid4().hex
                instance["activity_profile_id"] = profile_id
                changed = True
            if changed:
                write_instance(instance["_root"], instance)
        try:
            result = self.nexi_sync_profile_playtime(
                seconds, profile_id=profile_id, account_id=account_id)
        except Exception as exc:
            if not quiet:
                log.warning("Profile play time sync failed for %r: %s", slug, exc)
            return False
        if not result.get("ok") and not quiet:
            log.info("Profile play time sync deferred for %r: %s",
                     slug, result.get("error"))
        return bool(result.get("ok"))

    def _sync_all_profile_playtime(self, quiet=True):
        """Retry stored totals for every build and site account."""
        with self._lock:
            targets = []
            for instance in self.instances:
                slug = str(instance.get("_slug") or "")
                if not slug:
                    continue
                by_account = instance.get("playtime_by_account")
                account_ids = list(str(key) for key in by_account if key) \
                    if isinstance(by_account, dict) else []
                preferred = self._current_site_account_id(slug)
                ordered = ([preferred] if preferred else [])
                ordered.extend(key for key in account_ids if key != preferred)
                if not ordered:
                    continue
                targets.extend((slug, account_id) for account_id in ordered)
        for slug, account_id in targets:
            self._sync_profile_playtime(slug, account_id=account_id,
                                        quiet=quiet)

    def _track_playtime(self, process, slug):
        """Track locally and retry site sync regardless of browser presence."""
        started = time.monotonic()
        stored = 0
        last_presence = started
        site_account_id = self._current_site_account_id(slug)
        presence_warned = not self._sync_presence(True, slug,
                                                  account_id=site_account_id)
        self._sync_profile_playtime(slug, account_id=site_account_id)
        while process.poll() is None:
            time.sleep(PLAYTIME_POLL_SECONDS)
            now = time.monotonic()
            if now - last_presence >= PRESENCE_HEARTBEAT_SECONDS:
                last_presence = now
                if not self._sync_presence(True, slug, quiet=presence_warned,
                                           account_id=site_account_id):
                    presence_warned = True
            elapsed = int(now - started)
            if elapsed - stored >= 60:
                self._store_playtime(slug, elapsed - stored,
                                     account_id=site_account_id)
                stored = elapsed
                self._sync_profile_playtime(slug, account_id=site_account_id)
        elapsed = int(time.monotonic() - started)
        if elapsed > stored:
            self._store_playtime(slug, elapsed - stored,
                                 account_id=site_account_id)
        self._sync_profile_playtime(slug, account_id=site_account_id)
        self._sync_presence(False, slug, quiet=True,
                            account_id=site_account_id)

    def _track_server_history(self, process, slug, account_id=""):
        """Read multiplayer connection entries and sync server addresses."""
        site_account_id = str(account_id or self._current_site_account_id(slug))
        if not site_account_id:
            return
        instance = self._instance_for(slug)
        if instance is None:
            return
        log_path = instance_game_dir(instance["_root"]) / "logs" / "latest.log"
        offset = 0
        while process.poll() is None:
            try:
                size = log_path.stat().st_size
                if size < offset:
                    offset = 0
                with log_path.open("r", encoding="utf-8",
                                   errors="replace") as game_log:
                    game_log.seek(offset)
                    chunk = game_log.read()
                    offset = game_log.tell()
                for line in chunk.splitlines():
                    match = re.search(
                        r"\bConnecting to\s+(\[[^\]\s]+\]|"
                        r"[A-Za-z0-9._-]+)(?:\s*:\s*(\d{1,5}))?"
                        r"(?:\s*,\s*(\d{1,5}))?", line, re.IGNORECASE)
                    if not match:
                        continue
                    host = match.group(1).strip().lower()
                    if host.startswith("[") and host.endswith("]"):
                        host = host[1:-1]
                    port = match.group(2) or match.group(3)
                    if port and not 1 <= int(port) <= 65535:
                        continue
                    address_host = f"[{host}]" if ":" in host else host
                    address = f"{address_host}:{port}" if port else address_host
                    saved_name, saved_icon = _server_list_entry(
                        instance_game_dir(instance["_root"]), host,
                        int(port or 25565))
                    status_name, status_icon = _server_status(
                        host, int(port or 25565))
                    result = self.nexi_send_server_activity(
                        address, account_id=account_id,
                        name=saved_name or status_name,
                        icon=saved_icon or status_icon)
                    if not result.get("ok"):
                        log.debug("Server activity sync deferred: %s",
                                  result.get("error"))
            except (OSError, ValueError):
                pass
            time.sleep(2)

    def _current_site_account_id(self, slug=""):
        with self._lock:
            instance = next((item for item in self.instances
                             if item.get("_slug") == slug), None)
            account = self._account_by_id((instance or {}).get("account", ""))
            if account is None or account.get("type") != "nexi":
                account = self._active_account()
            if account is None or account.get("type") != "nexi":
                account = next((item for item in self._accounts
                                if item.get("type") == "nexi"), None)
            return str((account or {}).get("site_id")
                       or (account or {}).get("id") or "")

    def _sync_presence(self, online, slug, quiet=False, account_id=""):
        try:
            result = self.nexi_send_presence(online, account_id=account_id)
        except Exception as exc:
            if not quiet:
                log.warning("Presence update failed: %s", exc)
            return False
        if not result.get("ok"):
            if not quiet:
                log.info("Presence not updated for %r: %s", slug,
                         result.get("error"))
            return False
        return True

    def _kill_game(self, process):
        try:
            if os.name == "nt":
                subprocess.run(
                    ["taskkill", "/F", "/T", "/PID", str(process.pid)],
                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                    creationflags=subprocess.CREATE_NO_WINDOW, timeout=15)
            else:
                process.terminate()
        except Exception:
            pass
        try:
            process.wait(timeout=10)
        except Exception:
            try:
                process.kill()
            except Exception:
                pass

    def _instance_for(self, slug):
        with self._lock:
            if not slug:
                return self.active_instance()
            return next((item for item in self.instances
                         if item.get("_slug") == slug), None)

    def _explain_crash(self, slug, exit_code, stderr_text=""):
        """Read the game's log and turn the crash into a readable card."""
        instance = self._instance_for(str(slug or ""))
        if instance is None:
            return {}
        game_dir = instance_game_dir(instance["_root"])
        mods_dir = instance_mods_dir(instance["_root"])
        try:
            mods_present = any(mods_dir.glob("*.jar"))
        except OSError:
            mods_present = False
        try:
            ram = int(instance.get("ram") or self.ram)
        except (TypeError, ValueError):
            ram = int(self.ram)
        try:
            return diagnose_crash(
                game_dir, exit_code, ram=ram, ram_max=self.RAM_MAX,
                java_override=bool(self.java_path),
                mods_present=mods_present,
                options_present=(game_dir / "options.txt").is_file(),
                stderr_text=stderr_text)
        except Exception:
            log.exception("could not diagnose the crash of %r", slug)
            return {}

    def crash_fix(self, action, slug=""):
        """Apply the repair offered by the crash card."""
        action = str(action or "")
        slug = str(slug or "")
        instance = self._instance_for(slug)
        if instance is None:
            return {"ok": False, "error": "That profile no longer exists."}
        slug = str(instance.get("_slug", ""))
        game_dir = instance_game_dir(instance["_root"])
        if action == "raise_ram":
            with self._lock:
                try:
                    current = int(instance.get("ram") or self.ram)
                except (TypeError, ValueError):
                    current = int(self.ram)
                target = min(self.RAM_MAX, max(4, current + 2))
                if target <= current:
                    return {
                        "ok": False,
                        "error": f"Memory is already at the maximum "
                                 f"({self.RAM_MAX} GB). Close other programs "
                                 f"or remove heavy mods."}
                instance["ram"] = target
                write_instance(instance["_root"], instance)
                if self.selected_slug == slug:
                    self.ram = target
                self._save()
            self.refresh_instances(select=self.selected_slug)
            self._event("refresh")
            return {"ok": True,
                    "message": f"Memory raised to {target} GB. Start the "
                               f"game again.",
                    "state": self.state()}
        if action == "reset_java":
            if not self.java_path:
                return {"ok": False,
                        "error": "The launcher already picks Java for this "
                                 "version automatically."}
            result = self.set_java("")
            if not result.get("ok"):
                return result
            return {"ok": True,
                    "message": "Custom Java disabled — the launcher will use "
                               "the runtime this version expects.",
                    "state": self.state()}
        if action == "verify_files":
            if self.selected_slug != slug:
                self.refresh_instances(select=slug)
            result = self.verify_files()
            if result.get("ok"):
                result["state"] = self.state()
            return result
        if action == "disable_mods":
            mods = instance_mods_dir(instance["_root"])
            if not mods.is_dir():
                return {"ok": False,
                        "error": "This profile has no mods folder."}
            target = mods.with_name(
                f"{mods.name}.disabled-{time.strftime('%Y%m%d-%H%M%S')}")
            try:
                mods.rename(target)
            except OSError as exc:
                return {"ok": False,
                        "error": f"Could not move the mods folder: {exc}"}
            log.info("mods disabled for %r: %s", slug, target.name)
            self._event("refresh")
            return {"ok": True,
                    "message": f"Mods moved to {target.name}. Rename that "
                               f"folder back to '{mods.name}' to enable them "
                               f"again.",
                    "state": self.state()}
        if action == "reset_graphics":
            options = game_dir / "options.txt"
            if not options.is_file():
                return {"ok": False,
                        "error": "options.txt has already been removed."}
            backup = options.with_name(
                f"options.txt.bak-{time.strftime('%Y%m%d-%H%M%S')}")
            try:
                options.rename(backup)
            except OSError as exc:
                return {"ok": False,
                        "error": f"Could not reset options.txt: {exc}"}
            log.info("options.txt reset for %r: %s", slug, backup.name)
            return {"ok": True,
                    "message": "Graphics settings were reset. Start the game "
                               "again.",
                    "state": self.state()}
        return {"ok": False, "error": "Unknown crash repair."}

    def crash_plan(self, slug=""):
        """Reviewable list of repairs for the last crash of a profile.

        This is the crash counterpart of :meth:`mods_fix_plan`: it never
        changes anything. The crash card renders every proposed change with a
        checkbox, so a repair that disables mods or moves a world can be
        accepted or rejected before it happens.
        """
        instance = self._instance_for(str(slug or ""))
        if instance is None:
            return {"ok": False, "error": "That profile no longer exists.",
                    "actions": [], "manual": []}
        slug = str(instance.get("_slug", ""))
        game_dir = instance_game_dir(instance["_root"])
        last = getattr(self, "_last_crash", None) or {}
        crash = last.get("crash") if last.get("slug") == slug else None
        crash = crash if isinstance(crash, dict) else {}
        kind = str(crash.get("kind") or "unknown")
        actions, manual, seen = [], [], set()

        def add(kind_name, label, detail, severity="warning", enabled=True,
                **extra):
            key = str(extra.get("key") or f"{kind_name}:{label}")
            if key in seen:
                return
            seen.add(key)
            action = {"kind": kind_name, "key": key, "label": label,
                      "detail": detail, "severity": severity,
                      "enabled": bool(enabled)}
            action.update(extra)
            actions.append(action)

        # Memory: offer a bigger heap, exactly like the one-click repair.
        if kind == "memory":
            try:
                current = int(instance.get("ram") or self.ram)
            except (TypeError, ValueError):
                current = int(self.ram)
            target = min(self.RAM_MAX, max(4, current + 2))
            if target > current:
                add("raise_ram", f"Raise memory to {target} GB",
                    f"This profile uses {current} GB; the game needed more.",
                    severity="error")
            else:
                manual.append("Memory is already at the launcher maximum — "
                              "close other programs or remove heavy mods.")

        elif kind == "java":
            if self.java_path:
                add("reset_java", "Stop forcing a custom Java",
                    "The launcher will pick the runtime this version expects.",
                    severity="error")
            else:
                add("verify_files", "Check the Java runtime and game files",
                    "Re-downloads a damaged runtime and missing libraries.",
                    severity="error")

        elif kind in ("mods", "mixin"):
            plan = self.mods_fix_plan(None, slug, None)
            mod_actions = (plan.get("actions") or []) if plan.get("ok") else []
            for change in mod_actions:
                add("mod", str(change.get("label") or "Change a mod"),
                    str(change.get("detail") or ""),
                    severity=str(change.get("severity") or "warning"),
                    key="mod:" + str(change.get("key") or change.get("label")),
                    change=change)
            manual.extend(str(item) for item in (plan.get("manual") or []))
            # The loader rejected the set as a whole: starting without mods is
            # the reliable fallback when no targeted change was found.
            try:
                has_mods = any((game_dir / "mods").glob("*.jar"))
            except OSError:
                has_mods = False
            if has_mods:
                add("disable_mods", "Move the mods folder aside",
                    "Starts the game without mods; rename the folder back to "
                    "restore them.",
                    severity="warning", enabled=not mod_actions,
                    key="disable_mods")

        elif kind == "files":
            add("verify_files", "Check and repair game files",
                "Re-downloads missing or damaged libraries and assets.",
                severity="error")

        elif kind == "graphics":
            if (game_dir / "options.txt").is_file():
                add("reset_graphics", "Reset graphics settings",
                    "Moves options.txt aside so Minecraft starts with "
                    "defaults.", severity="warning")
            else:
                manual.append("Update the graphics driver from the GPU "
                              "manufacturer's site.")

        elif kind == "shaders":
            shaderpacks = game_dir / "shaderpacks"
            if shaderpacks.is_dir():
                add("disable_shaderpacks", "Switch shaders off",
                    "Moves the shaderpacks folder aside; rename it back to "
                    "restore the packs.", severity="warning")
            if (game_dir / "options.txt").is_file():
                add("reset_graphics", "Reset graphics settings",
                    "Also clears the saved shader selection.",
                    severity="warning", enabled=False)

        elif kind == "world":
            world = str(crash.get("world") or "")
            backups = []
            try:
                result = self.world_backups(slug)
                backups = result.get("backups") or [] if result.get("ok") \
                    else []
            except Exception:
                backups = []
            chosen = None
            for entry in backups:
                if world and world not in (entry.get("worlds") or []):
                    continue
                chosen = entry
                break
            if chosen is None and backups:
                chosen = backups[0]
            if chosen is not None:
                names = ", ".join(chosen.get("worlds") or []) or "the saved " \
                    "world"
                add("restore_world", "Restore the newest world backup",
                    f"{names} from {chosen.get('modified') or 'backup'}; the "
                    "damaged save stays on disk.",
                    severity="warning", archive=str(chosen.get("archive") or ""),
                    world=world)
            else:
                manual.append("No world backup was found — restore the save "
                              "from your own copy.")

        elif kind == "auth":
            manual.append("Sign in again from Settings → Accounts.")

        else:
            add("verify_files", "Check and repair game files",
                "Safe to run when the cause is unknown.", severity="warning")

        if not actions:
            message = "No automatic changes."
        else:
            message = ""
        return {"ok": True, "kind": kind, "actions": actions,
                "manual": manual, "message": message,
                "profile": str(instance.get("name") or slug), "error": ""}

    def crash_apply(self, actions, slug=""):
        """Apply the repairs the user ticked in the crash card."""
        instance = self._instance_for(str(slug or ""))
        if instance is None:
            return {"ok": False, "error": "That profile no longer exists."}
        slug = str(instance.get("_slug", ""))
        game_dir = instance_game_dir(instance["_root"])
        mods_changes, results = [], []
        for action in actions or []:
            if not isinstance(action, dict):
                continue
            kind = str(action.get("kind") or "")
            label = str(action.get("label") or kind)
            ok, message = False, "Unsupported change."
            try:
                if kind == "mod":
                    change = action.get("change")
                    if isinstance(change, dict) and change:
                        mods_changes.append(change)
                        continue
                    message = "That mod change is no longer valid."
                elif kind == "restore_world":
                    result = self.world_restore(
                        slug, str(action.get("archive") or ""),
                        str(action.get("world") or ""))
                    ok = bool(result.get("ok"))
                    message = str(result.get("message")
                                  or result.get("error") or "")
                elif kind == "disable_shaderpacks":
                    folder = game_dir / "shaderpacks"
                    if not folder.is_dir():
                        message = "This profile has no shaderpacks folder."
                    else:
                        target = folder.with_name(
                            folder.name + ".disabled-"
                            + time.strftime("%Y%m%d-%H%M%S"))
                        folder.rename(target)
                        ok = True
                        message = (f"Shader packs moved to {target.name}. "
                                   "Rename the folder back to restore them.")
                else:
                    result = self.crash_fix(kind, slug)
                    ok = bool(result.get("ok"))
                    message = str(result.get("message")
                                  or result.get("error") or "")
            except Exception as exc:
                message = str(exc)
            results.append({"kind": kind, "label": label, "ok": ok,
                            "message": message})
        if mods_changes:
            try:
                result = self.mods_fix_apply(mods_changes, slug)
                for item in result.get("results") or []:
                    results.append({"kind": "mod",
                                    "label": str(item.get("key") or "Mod"),
                                    "ok": bool(item.get("ok")),
                                    "message": str(item.get("message") or "")})
                if not result.get("results"):
                    results.append({
                        "kind": "mod", "label": "Mod changes",
                        "ok": bool(result.get("ok")),
                        "message": str(result.get("message")
                                       or result.get("error") or "")})
            except Exception as exc:
                results.append({"kind": "mod", "label": "Mod changes",
                                "ok": False, "message": str(exc)})
        done = sum(1 for item in results if item["ok"])
        failed = [item for item in results if not item["ok"]]
        message = f"Applied {done} of {len(results)} change(s)."
        if failed:
            message += " " + "; ".join(
                f"{item['label']}: {item['message']}" for item in failed[:3])
        return {"ok": not failed, "message": message, "results": results}

    def _watch_game(self, process, slug):
        """Announce the game's exit so the Play button comes back."""
        try:
            process.wait()
        except Exception:
            pass
        code = process.returncode
        with self._game_lock:
            if self._game_processes.get(slug) is not process:
                return
            self._game_processes.pop(slug, None)
            stopped = process.pid in self._game_stop_requested
            self._game_stop_requested.discard(process.pid)
        _forget_session(slug, process.pid)
        if stopped:
            self._event("gameproc", running=False, slug=slug,
                        message="Game stopped.")
        elif code:
            # A non-zero exit that we did not ask for is a crash: keep the
            # status bar quiet and put a notification in the lower-right.
            log.warning("game %r exited with code %s", slug, code)
            # The game can still be flushing latest.log right after exit.
            time.sleep(0.3)
            crash = self._explain_crash(slug, code, self._take_stderr(process))
            self._last_crash = {"slug": slug, "crash": crash}
            self._event("gameproc", running=False, slug=slug, crashed=True,
                        exit_code=code, crash=crash,
                        message=f"Minecraft closed unexpectedly "
                                f"(exit code {code}). Check the game log.")
        else:
            self._event("gameproc", running=False, slug=slug,
                        message="The game has closed.")

    def game_stop(self):
        instance = self.active_instance()
        slug = (str(instance.get("_slug", "")) if instance is not None
                else self.selected_slug)
        with self._game_lock:
            launch_cancel = self._launch_cancel.get(slug)
            if launch_cancel is not None:
                launch_cancel.set()
            process = self._game_processes.get(slug)
            launching = slug in self._launching
        if launching and (process is None or process.poll() is not None):
            # The game has not been spawned yet: the launcher thread sees the
            # cancel flag at its next checkpoint and reports the cancellation.
            self._event("play", ok=False, cancelled=True, slug=slug,
                        message="Launch cancelled.")
            return {"ok": True, "cancelled": True,
                    "message": "Launch cancelled."}
        if process is None or process.poll() is not None:
            with self._game_lock:
                if self._game_processes.get(slug) is process:
                    self._game_processes.pop(slug, None)
            if process is not None:
                _forget_session(slug, process.pid)
            self._event("gameproc", running=False, slug=slug,
                        message="Game stopped.")
            return {"ok": True, "message": "Game stopped."}
        with self._game_lock:
            # Mark the kill as intentional so the watcher does not report the
            # taskkill exit code as a crash.
            self._game_stop_requested.add(process.pid)
        self._kill_game(process)
        with self._game_lock:
            stopped = self._game_processes.get(slug) is process
            if stopped:
                self._game_processes.pop(slug, None)
        _forget_session(slug, process.pid)
        if stopped:
            self._event("gameproc", running=False, slug=slug,
                        message="Game stopped.")
        return {"ok": True, "message": "Game stopped."}

    def game_restart(self):
        instance = self.active_instance()
        if instance is None:
            return {"ok": False, "error": "Create or select a profile first."}
        slug = str(instance.get("_slug", ""))
        if slug in self._launching:
            return {"ok": False, "error": "The game is already starting."}
        self.game_stop()
        return self.play()

    def play(self, world="", server=""):
        instance = self.active_instance()
        slug = str(instance.get("_slug", "")) if instance is not None else ""
        if instance is None:
            return {"ok": False, "error": "Create or select a profile first."}
        if slug in self._launching:
            return {"ok": False, "error": "The game is already starting."}
        if self._instance_running(slug):
            return {"ok": False, "error": "This profile is already running."}
        cancel = threading.Event()
        with self._game_lock:
            self._launch_cancel[slug] = cancel

        def check_cancel():
            if cancel.is_set():
                raise InstallCancelled()

        def finish_cancel():
            with self._game_lock:
                if self._launch_cancel.get(slug) is cancel:
                    self._launch_cancel.pop(slug, None)
            self._launching.discard(slug)
            self._event("play", ok=False, cancelled=True, slug=slug,
                        message="Launch cancelled.")
            return {"ok": False, "cancelled": True,
                    "error": "Launch cancelled."}

        def fail_start(message):
            with self._game_lock:
                if self._launch_cancel.get(slug) is cancel:
                    self._launch_cancel.pop(slug, None)
            self._event("play", ok=False, slug=slug, message=message)
            return {"ok": False, "error": message}

        # A profile may pin its own account; otherwise the account active in
        # Settings is used. A pinned account that was removed falls back too.
        account = (self._account_by_id(instance.get("account", ""))
                   or self._active_account())
        # A Nexi site account carries the Minecraft identity linked to it, so
        # play with the matching local account. When the linked account is not
        # signed in here, the site's nickname is used offline, as before.
        offline_name = ""
        if account is not None and account["type"] == "nexi":
            mc = account.get("mc")
            mc = mc if isinstance(mc, dict) else {}
            mc_type = str(mc.get("type") or "offline").strip().lower()
            mc_name = (str(mc.get("name") or account.get("name") or "")
                       .strip()[:16] or "Player")
            linked = None
            if mc_type in ("microsoft", "ely") and mc.get("uuid"):
                linked = self._account_for_profile(mc_type,
                                                   str(mc.get("uuid")))
            if linked is not None:
                account = linked
            else:
                offline_name = mc_name
                if mc_type in ("microsoft", "ely"):
                    label = "Microsoft" if mc_type == "microsoft" else "Ely.by"
                    self._game_line(
                        f"Nexi account is linked to a {label} account that is "
                        f"not signed in to this launcher — starting offline "
                        f"as {mc_name}.")
        if offline_name:
            # A synthetic offline identity: it is not added to the store, and
            # the account plugin signs it in by nickname.
            account = {"type": "offline", "name": offline_name, "uuid": ""}
        if account is None or not account.get("type"):
            return fail_start("Sign in with a Microsoft account that owns "
                              "Minecraft: Java Edition to play.")
        if account["type"] == "microsoft":
            token = self._ms_refresh(account)
            if cancel.is_set():
                return finish_cancel()
            if not token:
                return fail_start(self._refresh_failed_message(
                    account, "Microsoft"))
            auth = {"name": account["name"],
                    "uuid": account["uuid"],
                    "token": token, "xuid": account.get("xuid", ""),
                    "kind": "microsoft"}
        else:
            # Offline and third-party sign-in are owned by plugins: each one
            # may supply the launch credentials for the account types it
            # handles. A disabled plugin means the account cannot launch.
            auth = self._plugins.auth_for(account, instance)
            if cancel.is_set():
                return finish_cancel()
            if isinstance(auth, dict) and auth.get("error"):
                return fail_start(str(auth["error"]))
            if not auth:
                return fail_start(
                    "This account needs a plugin that provides sign-in. "
                    "Enable it in Settings → Plugins, or use an account "
                    "that is signed in here.")
        player = auth["name"]
        self._launching.add(slug)
        self._event("play", ok=True, starting=True, slug=slug,
                    message="Starting…")
        try:
            check_cancel()
            version_id = str(instance.get("version", ""))
            meta = version_meta(version_id)
            if not Path(meta).is_file():
                raise RuntimeError(f'Version "{version_id}" is not installed')
            version = load_version(meta)
            progress_shown = [0]

            def java_progress(done, total):
                if not total:
                    return
                percent = int(done * 100 / total)
                if percent >= progress_shown[0] + 10 or done == total:
                    progress_shown[0] = percent
                    self._game_line(f"Java download: {percent}%")

            try:
                java = ensure_java(version, self._game_line, java_progress,
                                   cancel)
                self._game_line(f"Java: {java}")
            except InstallCancelled:
                raise
            except Exception as exc:
                raise RuntimeError(f"Java is not available: {exc}") from exc
            check_cancel()
            game_dir = instance_game_dir(instance["_root"])
            game_dir.mkdir(parents=True, exist_ok=True)
            if instance.get("auto_backup"):
                try:
                    self._game_line("Auto-backing up worlds…")
                    result = backup_instance_worlds(instance["_root"])
                    self._game_line(
                        f"Backup created: {result['path'].name}")
                except Exception as exc:
                    # A missing or empty saves folder is not worth blocking
                    # the launch over.
                    self._game_line(f"Backup skipped: {exc}")
            check_cancel()
            # Sync datapacks to all worlds before launch so new worlds get them.
            try:
                sync_datapacks_to_worlds(instance["_root"])
            except Exception:
                pass
            # Per-profile defaults are written before launch only when the
            # profile has automatic application enabled. Legacy profiles keep
            # the previous behaviour because the option defaults to True.
            defaults = instance.get("game_defaults")
            if (isinstance(defaults, dict)
                    and defaults.get("apply_on_launch") is not False):
                try:
                    write_game_options(game_dir, instance["game_defaults"])
                    self._game_line(
                        "Game defaults written to options.txt.")
                except OSError as exc:
                    log.warning("Could not write options.txt: %s", exc)
            # Home's recent worlds launch straight into a save when the
            # version supports Quick Play (1.20+); older versions just open
            # the main menu. Recent servers use Quick Play multiplayer, or
            # the classic --server/--port pair on older versions.
            extra_args = []
            target_server = str(server or "").strip()
            if target_server:
                host, port = _split_server_address(target_server)
                if not host:
                    self._game_line("Ignoring an invalid server address.")
                elif quick_play_supported(game_version_of(meta)):
                    extra_args = ["--quickPlayMultiplayer",
                                  host if port == 25565 else f"{host}:{port}"]
                else:
                    extra_args = ["--server", host, "--port", str(port)]
            else:
                target_world = world_for_quick_play(game_dir, world)
                if target_world:
                    if quick_play_supported(game_version_of(meta)):
                        extra_args = ["--quickPlaySingleplayer", target_world]
                    else:
                        self._game_line(
                            "This version cannot open a world directly — "
                            "starting the main menu.")
            try:
                java_args = parse_java_args(instance.get("java_args"))
            except ValueError:
                java_args = []
            if java_args:
                self._game_line("Java arguments: " + " ".join(java_args))
            profile_id = version.get("id") or Path(meta).stem
            check_cancel()
            if neoforge_runtime_missing(profile_id):
                # NeoForge's universal/client/srg jars are not in the version
                # JSON, so a profile installed elsewhere can lack them. Only
                # the installer can rebuild them (the client jar is not on
                # maven), so run it before the game starts.
                self._game_line(
                    "NeoForge runtime files are missing — running the "
                    "installer…")
                try:
                    if not repair_neoforge_runtime(
                            profile_id, console_java(version),
                            self._game_line):
                        raise RuntimeError("the jars are still missing")
                except Exception as exc:
                    log.warning("NeoForge repair failed: %s", exc)
                    raise RuntimeError(
                        f"Could not rebuild the NeoForge files: {exc}") from exc
            check_cancel()
            command, missing = build_command(
                version, meta, player, int(self.ram), game_dir, auth=auth,
                extra_args=extra_args, java_args=java_args)
            if missing:
                # Loader installs can leave a profile whose version JSON lists
                # libraries that never arrived (an interrupted installer, a
                # shared .minecraft, a modpack made elsewhere). Fetch those
                # jars on the spot instead of failing the launch.
                self._game_line(
                    f"{len(missing)} library file(s) are missing — "
                    "downloading them…")
                fetch_missing_libraries(version, meta, self._game_line, cancel)
                command, missing = build_command(
                    version, meta, player, int(self.ram), game_dir, auth=auth,
                    extra_args=extra_args, java_args=java_args)
            if missing:
                shown = ", ".join(missing[:3])
                extra = "" if len(missing) <= 3 \
                    else f" and {len(missing) - 3} more"
                self._game_line(
                    "ERROR: could not download the missing files. Use "
                    "Profile → Verify files, then Play again.")
                raise RuntimeError(f"Missing files: {shown}{extra}")
            mode = {"ely": "Ely.by account",
                    "offline": "offline mode"}.get(
                        str(auth.get("kind") or ""), "Microsoft account")
            self._game_line(
                f"--- launching {instance_label(instance)} as {player} "
                f"({int(self.ram)} GB, {mode}) ---")
            with self._game_lock:
                check_cancel()
                process = subprocess.Popen(
                    command, cwd=str(game_dir), close_fds=True,
                    stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                    creationflags=subprocess.CREATE_NO_WINDOW
                    if os.name == "nt" else 0,
                )
                self._game_processes[slug] = process
            # Home shows the most recently played build first.
            instance["last_played"] = time.time()
            write_instance(instance["_root"], instance)
            self.refresh_instances(select=slug)
        except InstallCancelled:
            self._game_line("Launch cancelled.")
            return finish_cancel()
        except Exception as exc:
            self._game_line(f"ERROR: {exc}")
            self._launching.discard(slug)
            self._event("play", ok=False, slug=slug, message=str(exc))
            return {"ok": False, "error": str(exc)}
        finally:
            with self._game_lock:
                if self._launch_cancel.get(slug) is cancel:
                    self._launch_cancel.pop(slug, None)
        threading.Thread(target=self._read_stderr, args=(process,),
                         daemon=True).start()
        _remember_session(slug, instance.get("name", "Minecraft"), process.pid)
        threading.Thread(target=self._watch_game, args=(process, slug),
                         daemon=True).start()
        threading.Thread(target=self._track_playtime, args=(process, slug),
                         daemon=True).start()
        threading.Thread(target=self._track_server_history,
                         args=(process, slug, self._current_site_account_id(slug)),
                         daemon=True).start()
        self._launching.discard(slug)
        message = f'{instance.get("name", "Minecraft")} is running.'
        self._event("play", ok=True, starting=False, running=True, slug=slug,
                    message=message)
        return {"ok": True, "message": message}

    def _remember_stderr(self, process, line):
        """Keep the JVM's last words: startup errors never reach latest.log."""
        with self._game_lock:
            store = getattr(self, "_game_stderr_tail", None)
            if store is None:
                store = self._game_stderr_tail = {}
            lines = store.setdefault(process.pid, [])
            lines.append(line)
            if len(lines) > 300:
                del lines[:len(lines) - 300]
            if len(store) > 8:
                store.pop(next(iter(store)))

    def _take_stderr(self, process):
        with self._game_lock:
            store = getattr(self, "_game_stderr_tail", None) or {}
            return "\n".join(store.get(process.pid, []))

    def _read_stderr(self, process):
        stream = process.stderr
        if stream is None:
            return
        try:
            for raw in stream:
                line = raw.decode("utf-8", "replace").rstrip()
                if line:
                    self._game_line(line)
                    self._remember_stderr(process, line)
        except (OSError, ValueError):
            pass
