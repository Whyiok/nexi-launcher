r"""Discord Rich Presence for Nexi Launcher.

Discord exposes a local named pipe (``\\.\pipe\discord-ipc-N``) and speaks a
tiny JSON frame protocol over it. This plugin talks to that pipe directly, so
it needs no third-party packages.

A Windows named-pipe handle is synchronous: a pending read blocks writes on the
same handle, and the other way round. That is why all pipe I/O happens on one
thread here: it peeks how many bytes Discord has sent, reads only those bytes,
handles pings and errors, and writes activity frames in between. The presence
is published under the Discord application whose ID is set in the panel.
"""

from __future__ import annotations

import ctypes
import json
import msvcrt
import os
import re
import struct
import threading
import time
import uuid

OP_HANDSHAKE = 0
OP_FRAME = 1
OP_CLOSE = 2
OP_PING = 3
OP_PONG = 4

DEFAULT_CLIENT_ID = "1581320592819224638"
CLIENT_ID_RE = re.compile(r"\d{16,24}\Z")
PIPE_PREFIXES = (r"\\?\pipe", r"\\.\pipe")
MAX_FRAME_BYTES = 1_000_000
MAX_TEXT = 128
TICK_SECONDS = 0.4
RETRY_SECONDS = 3.0
LOADERS = ("fabric", "forge", "neoforge", "quilt")

DEFAULT_SETTINGS = {
    "client_id": DEFAULT_CLIENT_ID,
    "enabled": True,
    "show_when_idle": True,
    "show_build": True,
    "show_version": True,
    "show_elapsed": True,
}
FLAGS = ("enabled", "show_when_idle", "show_build", "show_version",
         "show_elapsed")

TEXT = {
    "en": {
        "playing": "Playing Minecraft",
        "launching": "Launching Minecraft",
        "idle": "In the launcher",
    },
    "ru": {
        "playing": "Играет в Minecraft",
        "launching": "Запускает Minecraft",
        "idle": "В лаунчере",
    },
}

try:
    _kernel32 = ctypes.windll.kernel32
    _kernel32.PeekNamedPipe.argtypes = (
        ctypes.c_void_p, ctypes.c_void_p, ctypes.c_ulong, ctypes.c_void_p,
        ctypes.POINTER(ctypes.c_ulong), ctypes.c_void_p)
    _kernel32.PeekNamedPipe.restype = ctypes.c_int
except (AttributeError, OSError):  # pragma: no cover - Windows only
    _kernel32 = None


# --------------------------------------------------------------------- store

def _clean_settings(raw):
    data = dict(DEFAULT_SETTINGS)
    if not isinstance(raw, dict):
        return data
    client_id = str(raw.get("client_id") or "").strip()
    if not client_id or CLIENT_ID_RE.match(client_id):
        data["client_id"] = client_id
    for key in FLAGS:
        if key in raw:
            data[key] = bool(raw[key])
    return data


def _load_settings(path):
    try:
        return _clean_settings(json.loads(path.read_text(encoding="utf-8")))
    except (OSError, ValueError, json.JSONDecodeError):
        return dict(DEFAULT_SETTINGS)


def _save_settings(path, data):
    try:
        tmp = path.with_name(path.name + ".tmp")
        tmp.write_text(json.dumps(data, indent=2, ensure_ascii=False),
                       encoding="utf-8")
        os.replace(tmp, path)
        return True
    except OSError:
        return False


# --------------------------------------------------------------------- frames

def _write_all(pipe, data):
    view = memoryview(data)
    while view:
        written = pipe.write(view)
        if not written:
            raise OSError("discord pipe accepted no bytes")
        view = view[written:]


def _available_bytes(pipe):
    """Bytes Discord has queued for us, or -1 when the pipe is gone."""
    if _kernel32 is None:
        return -1
    try:
        handle = msvcrt.get_osfhandle(pipe.fileno())
    except (OSError, ValueError):
        return -1
    available = ctypes.c_ulong(0)
    if not _kernel32.PeekNamedPipe(
            ctypes.c_void_p(handle), None, 0, None,
            ctypes.byref(available), None):
        return -1
    return int(available.value)


def _clip(value):
    return " ".join(str(value or "").split())[:MAX_TEXT]


class Presence:
    """One Discord IPC connection plus the activity watcher."""

    def __init__(self, api):
        self.api = api
        self._lock = threading.RLock()
        self._settings_path = api.data_dir / "settings.json"
        self._settings = _load_settings(self._settings_path)
        self._stop = threading.Event()
        self._wake = threading.Event()
        self._pipe = None
        self._buffer = bytearray()
        self._ready = False
        self._client_id = ""
        self._next_connect = 0.0
        self._last_error = ""
        self._sent_key = ""
        self._last_published = ""
        self._mode = ""
        self._slug = ""
        self._summary = None
        self._playing_since = 0.0
        self._activity = None
        self._thread = None

    # ------------------------------------------------------------- lifecycle

    def start(self):
        self._thread = threading.Thread(
            target=self._run, name="discord-presence", daemon=True)
        self._thread.start()

    def stop(self):
        self._stop.set()
        self._wake.set()
        self._close("plugin stopped")
        thread = self._thread
        if thread is not None and thread is not threading.current_thread():
            thread.join(timeout=2.0)

    # -------------------------------------------------------------- settings

    def save(self, patch):
        if not isinstance(patch, dict):
            return {"ok": False, "error": "The settings are not valid."}
        with self._lock:
            merged = dict(self._settings)
        if "client_id" in patch:
            client_id = str(patch.get("client_id") or "").strip()
            if client_id and not CLIENT_ID_RE.match(client_id):
                return {"ok": False,
                        "error": "The application ID must be 16–24 digits."}
            merged["client_id"] = client_id
        for key in FLAGS:
            if key in patch:
                merged[key] = bool(patch[key])
        merged = _clean_settings(merged)
        if not _save_settings(self._settings_path, merged):
            return {"ok": False,
                    "error": "Could not save the plugin settings."}
        with self._lock:
            changed_id = merged["client_id"] != self._settings["client_id"]
            self._settings = merged
        if changed_id:
            self._last_error = ""
            self._close("application id changed")
        self._wake.set()
        return self.status()

    def reconnect(self):
        with self._lock:
            self._last_error = ""
        self._close("reconnect requested")
        with self._lock:
            self._next_connect = 0.0
        self._wake.set()
        return self.status()

    # ---------------------------------------------------------------- status

    def status(self):
        with self._lock:
            settings = dict(self._settings)
            error = self._last_error
            ready = self._ready
            pipe = self._pipe is not None
            activity = dict(self._activity) if self._activity else None
        if not settings["enabled"]:
            code = "disabled"
        elif not settings["client_id"]:
            code = "no_id"
        elif error:
            code = "error"
        elif ready:
            code = "connected"
        elif pipe:
            code = "connecting"
        else:
            code = "waiting"
        preview = {"details": "", "state": ""}
        if activity:
            preview = {"details": activity.get("details") or "",
                       "state": activity.get("state") or ""}
        return {"ok": True, "state": code, "error": error,
                "settings": settings, "preview": preview}

    def _publish(self):
        payload = self.status()
        payload.pop("ok", None)
        key = json.dumps(payload, sort_keys=True)
        with self._lock:
            if key == self._last_published:
                return
            self._last_published = key
        try:
            self.api.event("presence", payload)
        except Exception:
            pass

    # ------------------------------------------------------------------ loop

    def _run(self):
        while not self._stop.is_set():
            try:
                self._tick()
            except Exception as exc:
                try:
                    self.api.log(f"presence tick failed: {exc}")
                except Exception:
                    pass
            self._wake.wait(TICK_SECONDS)
            self._wake.clear()

    def _tick(self):
        with self._lock:
            settings = dict(self._settings)
            pipe = self._pipe
        if pipe is not None:
            try:
                self._drain(pipe)
            except (OSError, ValueError):
                self._close("discord pipe closed")
                pipe = None
        client_id = settings["client_id"]
        if not settings["enabled"] or not client_id:
            if self._pipe is not None:
                self._close("presence disabled")
            with self._lock:
                self._activity = None
                self._mode = ""
                self._slug = ""
                self._summary = None
                self._playing_since = 0.0
            self._publish()
            return
        if self._pipe is not None and self._client_id != client_id:
            self._close("application id changed")
        if self._pipe is None and time.monotonic() >= self._next_connect:
            self._next_connect = time.monotonic() + RETRY_SECONDS
            self._connect(client_id)
        if self._pipe is not None:
            try:
                self._update_activity(settings)
            except (OSError, ValueError):
                self._close("discord pipe closed")
        self._publish()

    # ------------------------------------------------------------- connection

    def _connect(self, client_id):
        handshake = json.dumps(
            {"v": 1, "client_id": client_id}).encode("utf-8")
        frame = struct.pack("<II", OP_HANDSHAKE, len(handshake)) + handshake
        for prefix in PIPE_PREFIXES:
            for index in range(10):
                if self._stop.is_set():
                    return False
                path = prefix + "\\discord-ipc-" + str(index)
                try:
                    pipe = open(path, "r+b", buffering=0)
                except OSError:
                    continue
                try:
                    _write_all(pipe, frame)
                except OSError:
                    try:
                        pipe.close()
                    except OSError:
                        pass
                    continue
                with self._lock:
                    self._pipe = pipe
                    self._client_id = client_id
                    self._buffer.clear()
                    self._ready = False
                    self._sent_key = ""
                return True
        return False

    def _close(self, reason=""):
        with self._lock:
            pipe = self._pipe
            self._pipe = None
            self._buffer.clear()
            self._ready = False
            self._client_id = ""
            self._sent_key = ""
            self._next_connect = time.monotonic() + RETRY_SECONDS
        if pipe is not None:
            try:
                pipe.close()
            except (OSError, ValueError):
                pass

    # ------------------------------------------------------------------- read

    def _drain(self, pipe):
        while True:
            available = _available_bytes(pipe)
            if available < 0:
                raise OSError("discord pipe is closed")
            if available == 0:
                break
            chunk = pipe.read(available)
            if not chunk:
                raise OSError("discord pipe is closed")
            self._buffer.extend(chunk)
            self._consume()

    def _consume(self):
        while len(self._buffer) >= 8:
            opcode, size = struct.unpack("<II", bytes(self._buffer[:8]))
            if size > MAX_FRAME_BYTES:
                self._buffer.clear()
                raise OSError("discord frame is too large")
            if len(self._buffer) < 8 + size:
                return
            body = bytes(self._buffer[8:8 + size])
            del self._buffer[:8 + size]
            if not self._dispatch(opcode, body):
                raise OSError("discord closed the pipe")

    def _dispatch(self, opcode, body):
        if opcode == OP_PING:
            self._write_bytes(OP_PONG, body)
            return True
        if opcode == OP_CLOSE:
            error = self._frame_error(body)
            if error:
                with self._lock:
                    self._last_error = error
            return False
        if opcode != OP_FRAME:
            return True
        try:
            data = json.loads(body.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            return True
        if not isinstance(data, dict):
            return True
        event = str(data.get("evt") or "")
        if event == "READY":
            with self._lock:
                self._ready = True
                self._last_error = ""
                self._sent_key = ""
        elif event == "ERROR":
            info = data.get("data") if isinstance(data.get("data"), dict) else {}
            with self._lock:
                self._last_error = str(
                    info.get("message") or "Discord rejected the activity.")
        return True

    @staticmethod
    def _frame_error(body):
        try:
            data = json.loads(body.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            return ""
        if isinstance(data, dict):
            info = data.get("data")
            if isinstance(info, dict):
                return str(info.get("message") or "")
        return ""

    # ---------------------------------------------------------------- activity

    def _snapshot(self):
        host = self.api.launcher
        try:
            running = [str(slug) for slug in host._running_slugs()]
        except Exception:
            running = []
        try:
            launching = bool(getattr(host, "_launching", None))
        except Exception:
            launching = False
        slug = running[0] if running else str(
            getattr(host, "selected_slug", "") or "")
        mode = "playing" if running else ("launching" if launching else "idle")
        return mode, slug

    def _language(self):
        language = str(getattr(self.api.launcher, "language", "en")).lower()
        return language if language in TEXT else "en"

    def _summary_for(self, slug):
        if not slug:
            return None
        try:
            state = self.api.state()
        except Exception:
            return None
        for item in state.get("instances") or []:
            if str(item.get("slug") or "") == slug:
                return item
        return None

    def _update_activity(self, settings):
        mode, slug = self._snapshot()
        if (mode, slug) != (self._mode, self._slug):
            self._mode = mode
            self._slug = slug
            self._summary = self._summary_for(slug)
            self._playing_since = time.time() if mode == "playing" else 0.0
        activity = self._build_activity(settings, mode, self._summary,
                                        self._language())
        with self._lock:
            self._activity = activity
            ready = self._ready
        if not ready:
            return
        key = json.dumps(activity, sort_keys=True, ensure_ascii=False)
        if key == self._sent_key:
            return
        payload = {"cmd": "SET_ACTIVITY",
                   "args": {"pid": os.getpid(), "activity": activity},
                   "nonce": str(uuid.uuid4())}
        self._write(OP_FRAME, payload)
        self._sent_key = key

    def _build_activity(self, settings, mode, summary, language):
        if mode == "idle" and not settings["show_when_idle"]:
            return None
        text = TEXT.get(language, TEXT["en"])
        details = text.get(mode, text["idle"])
        summary = summary if isinstance(summary, dict) else {}
        name = _clip(summary.get("name"))
        base = _clip(summary.get("base"))
        loader = _clip(summary.get("loader"))
        label = _clip(summary.get("loader_label"))
        bits = []
        if settings["show_build"] and name:
            bits.append(name)
        if settings["show_version"]:
            version = base
            if loader in LOADERS and label:
                version = f"{base} · {label}" if base else label
            if version:
                bits.append(version)
        activity = {"details": _clip(details)}
        state_line = _clip(" · ".join(bits))
        if state_line:
            activity["state"] = state_line
        if mode == "playing" and settings["show_elapsed"] \
                and self._playing_since:
            activity["timestamps"] = {"start": int(self._playing_since * 1000)}
        return activity

    def _write(self, opcode, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self._write_bytes(opcode, body)

    def _write_bytes(self, opcode, body):
        with self._lock:
            pipe = self._pipe
        if pipe is None:
            raise OSError("discord pipe is closed")
        _write_all(pipe, struct.pack("<II", opcode, len(body)) + body)


_presence = None


def setup(api):
    global _presence
    presence = Presence(api)
    _presence = presence

    def get_action(_payload):
        return presence.status()

    def save_action(payload):
        return presence.save(payload)

    def reconnect_action(_payload):
        return presence.reconnect()

    api.register_action("get", get_action,
                        "Current presence state and settings")
    api.register_action("save", save_action,
                        "Store the presence settings and reconnect if needed")
    api.register_action("reconnect", reconnect_action,
                        "Drop the Discord pipe and connect again")
    presence.start()
    api.log("discord presence started")


def teardown():
    global _presence
    presence, _presence = _presence, None
    if presence is not None:
        presence.stop()
