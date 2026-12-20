"""HTTP download helpers for the official Mojang CDN and loader mavens.

Game files are only fetched from Mojang's own hosts: the Minecraft EULA
requires the game to be downloaded from an approved source, so no third-party
mirror is used here.
"""

import collections
import ipaddress
import logging
import random
import re
import shutil
import socket
import struct
import threading
import time
import urllib.parse
import urllib.request
import zipfile
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime
from pathlib import Path

from .config import MODRINTH_API, USER_AGENT
from .util import InstallCancelled
try:  # Rust port lives in nexi_native.pyd; the Python code below is the fallback.
    from . import nexi_native as _native
except ImportError:  # pragma: no cover - extension not built
    _native = None


def _native_call(name, *args):
    """Call a Rust helper, returning None when it is unavailable or fails."""
    if _native is None:
        return None
    func = getattr(_native, name, None)
    if func is None:
        return None
    try:
        return func(*args)
    except Exception:  # noqa: BLE001 - fall back to the Python implementation
        return None




# --- proxy and DNS ----------------------------------------------------------
#
# Both settings affect only the launcher's own connections. Requests to
# localhost and LAN addresses skip the proxy, and the game itself keeps using
# the system network.

_network_lock = threading.Lock()

_proxy_url = ""

_proxy_opener = None


def normalize_proxy(value) -> str:
    """Return a proxy URL urllib understands, or "" for a direct connection.

    Raises ``ValueError`` for anything that is not an http(s) host:port.
    """
    result = _native_call("net_normalize_proxy", str(value or ""))
    if result is not None:
        return result
    text = str(value or "").strip()
    if not text:
        return ""
    if "://" not in text:
        text = "http://" + text
    try:
        parts = urllib.parse.urlsplit(text)
        port = parts.port
    except ValueError as exc:
        raise ValueError("invalid proxy") from exc
    if (parts.scheme not in ("http", "https") or not parts.hostname
            or port is None or parts.path not in ("", "/")
            or parts.query or parts.fragment
            or parts.username is not None or parts.password is not None):
        raise ValueError("invalid proxy")
    return text.rstrip("/")


def set_proxy(value) -> str:
    """Use ``value`` as the HTTP/HTTPS proxy; "" connects directly."""
    global _proxy_url, _proxy_opener
    value = str(value or "").strip()
    with _network_lock:
        _proxy_url = value
        _proxy_opener = None
    return _proxy_url


def proxy_url() -> str:
    with _network_lock:
        return _proxy_url


def _host_is_private(host: str) -> bool:
    """Localhost, LAN, link-local and bare hostnames never use the proxy."""
    result = _native_call("net_host_is_private", str(host or ""))
    if result is not None:
        return bool(result)
    host = (host or "").strip().strip("[]").rstrip(".").lower()
    if not host or host == "localhost" \
            or host.endswith((".local", ".lan", ".home", ".internal",
                              ".localhost")):
        return True
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        return "." not in host
    return (address.is_loopback or address.is_private
            or address.is_link_local or address.is_unspecified)


def _url_is_private(url: str) -> bool:
    result = _native_call("net_url_is_private", str(url or ""))
    if result is not None:
        return bool(result)
    try:
        host = urllib.parse.urlsplit(str(url)).hostname or ""
    except ValueError:
        return True
    return _host_is_private(host)


def url_is_private(url: str) -> bool:
    """Whether ``url`` points at localhost, a LAN address or a bare hostname.

    Public so plugins can refuse to fetch the player's own machine and network.
    """
    return _url_is_private(str(url or ""))


def _opener_for(url: str):
    with _network_lock:
        configured = _proxy_url
        if not configured or _url_is_private(url):
            return None
        if _proxy_opener is None:
            _proxy_opener = urllib.request.build_opener(
                urllib.request.ProxyHandler(
                    {"http": configured, "https": configured}))
        return _proxy_opener


def open_url(request, timeout=None):
    """``urlopen`` that honours the proxy and custom DNS settings."""
    url = getattr(request, "full_url", request)
    opener = _opener_for(str(url))
    if opener is None:
        if timeout is None:
            return urllib.request.urlopen(request)
        return urllib.request.urlopen(request, timeout=timeout)
    if timeout is None:
        return opener.open(request)
    return opener.open(request, timeout=timeout)


_dns_servers = ()

_dns_lock = threading.Lock()

_dns_cache = {}

_dns_cache_lock = threading.Lock()

_dns_warned = [False]

_system_getaddrinfo = socket.getaddrinfo


def parse_dns_servers(value):
    """Normalize a comma/space separated list of resolver IP addresses."""
    result = _native_call("net_parse_dns_servers", str(value or ""))
    if result is not None:
        return tuple(result)
    servers = []
    for part in re.split(r"[,;\s]+", str(value or "").strip()):
        if not part:
            continue
        address = str(ipaddress.ip_address(part))
        if address not in servers:
            servers.append(address)
    return tuple(servers)


def set_dns(value) -> str:
    """Route the launcher's name lookups through ``value``; "" is the OS DNS."""
    global _dns_servers
    try:
        servers = parse_dns_servers(value)
    except ValueError:
        servers = ()
    with _dns_lock:
        _dns_servers = servers
        with _dns_cache_lock:
            _dns_cache.clear()
        _dns_warned[0] = False
        if servers:
            if socket.getaddrinfo is not _dns_getaddrinfo:
                socket.getaddrinfo = _dns_getaddrinfo
        elif socket.getaddrinfo is _dns_getaddrinfo:
            socket.getaddrinfo = _system_getaddrinfo
        return ", ".join(servers)


def dns_servers():
    with _dns_lock:
        return _dns_servers


def _dns_skip_name(data, offset):
    while offset < len(data):
        length = data[offset]
        if length == 0:
            return offset + 1
        if length & 0xC0 == 0xC0:
            return offset + 2
        offset += 1 + length
    return offset


def _dns_answers(data, query_id):
    result = _native_call("net_dns_answers", bytes(data), int(query_id))
    if result is not None:
        return [(str(addr), int(ttl)) for addr, ttl in result]
    if len(data) < 12 or struct.unpack(">H", data[:2])[0] != query_id:
        return []
    questions, answers = struct.unpack(">HH", data[4:8])
    offset = 12
    for _ in range(questions):
        offset = _dns_skip_name(data, offset) + 4
    found = []
    for _ in range(answers):
        offset = _dns_skip_name(data, offset)
        if offset + 10 > len(data):
            break
        rtype, _rclass, ttl, length = struct.unpack(
            ">HHIH", data[offset:offset + 10])
        offset += 10
        rdata = data[offset:offset + length]
        offset += length
        if rtype == 1 and length == 4:
            found.append((socket.inet_ntoa(rdata), ttl))
    return found


def _dns_query(server, host, timeout=2.0):
    """Ask one resolver for the A records of ``host`` (plain UDP)."""
    result = _native_call("net_dns_query", str(server), str(host),
                          int(timeout * 1000))
    if result is not None:
        return [(str(addr), int(ttl)) for addr, ttl in result]
    try:
        name = host.rstrip(".").encode("idna").decode("ascii")
    except UnicodeError:
        return []
    labels = [label for label in name.split(".") if label]
    if not labels:
        return []
    query_id = random.getrandbits(16)
    question = b"".join(
        bytes([len(label)]) + label.encode("ascii") for label in labels)
    packet = (struct.pack(">HHHHHH", query_id, 0x0100, 1, 0, 0, 0)
              + question + b"\x00" + struct.pack(">HH", 1, 1))
    family = socket.AF_INET6 if ":" in server else socket.AF_INET
    with socket.socket(family, socket.SOCK_DGRAM) as sock:
        sock.settimeout(timeout)
        sock.sendto(packet, (server, 53))
        deadline = time.monotonic() + timeout
        while True:
            if time.monotonic() > deadline:
                return []
            data, _addr = sock.recvfrom(4096)
            if len(data) >= 12 \
                    and struct.unpack(">H", data[:2])[0] == query_id:
                return _dns_answers(data, query_id)


def _resolve_ipv4(host):
    host = host.strip("[]").rstrip(".").lower()
    now = time.monotonic()
    with _dns_cache_lock:
        cached = _dns_cache.get(host)
        if cached is not None and cached[0] > now:
            return cached[1]
    servers = dns_servers()
    for server in servers:
        try:
            answers = _dns_query(server, host)
        except OSError:
            continue
        addresses = []
        ttl = 300
        for address, answer_ttl in answers:
            if address not in addresses:
                addresses.append(address)
            ttl = min(ttl, max(30, int(answer_ttl)))
        if addresses:
            with _dns_cache_lock:
                _dns_cache[host] = (now + ttl, addresses)
            return addresses
    with _dns_cache_lock:
        _dns_cache[host] = (now + 30, [])
    if servers and not _dns_warned[0]:
        _dns_warned[0] = True
        network_event("warn", "Custom DNS did not answer; "
                              "using the system resolver")
    return []


def _dns_getaddrinfo(host, port, family=0, type=0, proto=0, flags=0):
    if (not isinstance(host, str) or not dns_servers()
            or family == socket.AF_INET6 or flags & socket.AI_NUMERICHOST
            or _host_is_private(host)):
        return _system_getaddrinfo(host, port, family, type, proto, flags)
    try:
        ipaddress.ip_address(host.strip("[]"))
        return _system_getaddrinfo(host, port, family, type, proto, flags)
    except ValueError:
        pass
    addresses = _resolve_ipv4(host)
    if not addresses:
        return _system_getaddrinfo(host, port, family, type, proto, flags)
    results = []
    for address in addresses:
        try:
            results.extend(_system_getaddrinfo(
                address, port, family, type, proto, flags))
        except OSError:
            continue
    if not results:
        return _system_getaddrinfo(host, port, family, type, proto, flags)
    return results


_unreachable_hosts = set()


_unreachable_lock = threading.Lock()


# Hosts that failed during this session, kept for diagnostics.
_failed_hosts = set()


_failed_lock = threading.Lock()


def note_failed_host(host: str) -> None:
    """Remember a host that could not be loaded, for diagnostics."""
    host = str(host or "").strip().lower()
    if not host or "." not in host:
        return
    try:
        with _failed_lock:
            _failed_hosts.add(host)
    except Exception:  # diagnostics must never break a download
        pass


def _note_failed_url(url: str) -> None:
    note_failed_host(_url_host(url))


def failed_hosts() -> list:
    """Hosts that failed to load in this session, most recent last."""
    with _failed_lock:
        return sorted(_failed_hosts)


def clear_failed_hosts() -> None:
    with _failed_lock:
        _failed_hosts.clear()


def reset_host_state() -> None:
    """Forget failed hosts after the network settings changed."""
    with _unreachable_lock:
        _unreachable_hosts.clear()
    clear_failed_hosts()


NETWORK_LOG = collections.deque(maxlen=400)


_network_log_lock = threading.Lock()


_network_seq = [0]


def _sanitize_url_for_log(url: str) -> str:
    """Remove query parameters and fragments from URL to prevent token leakage."""
    result = _native_call("net_sanitize_url_for_log", str(url or ""))
    if result is not None:
        return result
    try:
        parsed = urllib.parse.urlparse(url)
        if parsed.query or parsed.fragment:
            # Keep only scheme, netloc, and path
            return f"{parsed.scheme}://{parsed.netloc}{parsed.path}"
        return url
    except Exception:
        return "[invalid URL]"


def network_event(level: str, message: str) -> None:
    """Record one network event for the Settings → Network panel.

    URLs are sanitized to prevent leaking tokens/credentials in query strings.
    """
    try:
        # Sanitize message if it looks like it contains a URL
        sanitized = str(message)
        if "://" in sanitized:
            # Try to find and sanitize URLs in the message
            words = sanitized.split()
            sanitized = " ".join(
                _sanitize_url_for_log(word) if "://" in word else word
                for word in words
            )

        with _network_log_lock:
            _network_seq[0] += 1
            entry = {"seq": _network_seq[0],
                     "time": datetime.now().strftime("%H:%M:%S"),
                     "level": level, "message": sanitized}
            NETWORK_LOG.append(entry)
    except Exception:  # diagnostics must never break a download
        return
    logging.debug("network [%s] %s", level, message)


def _url_host(url: str) -> str:
    result = _native_call("net_url_host", str(url or ""))
    if result is not None:
        return result
    try:
        return (urllib.parse.urlsplit(str(url)).hostname or "").lower()
    except ValueError:
        return ""


def _host_unreachable(url: str) -> bool:
    with _unreachable_lock:
        return _url_host(url) in _unreachable_hosts


def host_unreachable(url: str) -> bool:
    """Whether this session already failed to reach the host of ``url``."""
    return _host_unreachable(url)


def _mark_host(url: str, unreachable: bool) -> None:
    """Remember which Mojang host timed out, so later files skip it."""
    host = _url_host(url)
    if not host:
        return
    with _unreachable_lock:
        if unreachable:
            was_known = host in _unreachable_hosts
            _unreachable_hosts.add(host)
        else:
            was_known = host not in _unreachable_hosts
            _unreachable_hosts.discard(host)
            with _failed_lock:
                _failed_hosts.discard(host)
    if unreachable:
        note_failed_host(host)
    if not was_known:
        if unreachable:
            network_event("warn", f"{host} is unreachable")
        else:
            network_event("ok", f"{host} is reachable again")


def http_get(url: str, timeout: float = 45, on_fallback=None) -> bytes:
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    try:
        with open_url(request, timeout=timeout) as response:
            data = response.read()
        _mark_host(url, False)
        return data
    except urllib.error.HTTPError as exc:
        network_event("error", f"{_url_host(url)}: HTTP {exc.code} for {url}")
        _note_failed_url(url)
        raise
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        network_event("error", f"{_url_host(url)}: {exc}")
        _note_failed_url(url)
        raise


NETWORK_GROUPS = [
    ("game", "Game files"),
    ("auth", "Accounts & skins"),
    ("mods", "Mods"),
    ("loaders", "Loaders"),
    ("updates", "Updates"),
]


NETWORK_TARGETS = [
    ("launchermeta", "Mojang launcher metadata", "game",
     "https://launchermeta.mojang.com/mc/game/version_manifest_v2.json"),
    ("piston-meta", "Mojang version metadata", "game",
     "https://piston-meta.mojang.com/mc/game/version_manifest_v2.json"),
    ("piston-data", "Mojang game files", "game",
     "https://piston-data.mojang.com/"),
    ("libraries", "Mojang libraries", "game",
     "https://libraries.minecraft.net/org/ow2/asm/asm/9.6/asm-9.6.jar"),
    ("resources", "Mojang assets", "game",
     "https://resources.download.minecraft.net/00/"
     "000b09dd0ac7ce50943baa154ca37fe22fadf602"),
    ("launcher-content", "Mojang launcher artwork", "game",
     "https://launchercontent.mojang.com/v2/javaPatchNotes.json"),
    ("minecraft-wiki", "Minecraft Wiki", "game",
     "https://minecraft.wiki/api.php?action=query&format=json"),
    ("mojang-auth", "Mojang auth", "auth",
     "https://authserver.mojang.com/"),
    ("mojang-session", "Mojang session server", "auth",
     "https://sessionserver.mojang.com/session/minecraft/profile/"
     "069a79f444e94726a5befca90e38aaf5"),
    ("mojang-services", "Mojang login services", "auth",
     "https://api.minecraftservices.com/minecraft/profile"),
    ("mojang-skins", "Mojang skin textures", "auth",
     "https://textures.minecraft.net/"),
    ("microsoft-login", "Microsoft sign-in", "auth",
     "https://login.microsoftonline.com/consumers/oauth2/v2.0/devicecode"),
    ("xbox-user", "Xbox Live auth", "auth",
     "https://user.auth.xboxlive.com/"),
    ("xbox-xsts", "Xbox security token", "auth",
     "https://xsts.auth.xboxlive.com/"),
    ("modrinth-api", "Modrinth API", "mods",
     f"{MODRINTH_API}/tag/game_version"),
    ("modrinth-cdn", "Modrinth files", "mods",
     "https://cdn.modrinth.com/data/AANobbMI/icon.png"),
    ("curseforge-api", "CurseForge API", "mods",
     "https://api.curseforge.com/v1/mods/search?gameId=432&classId=6"
     "&searchFilter=jei&pageSize=1"),
    ("curseforge-site", "CurseForge site", "mods",
     "https://www.curseforge.com/"),
    ("curseforge-files", "CurseForge files", "mods",
     "https://mediafilez.forgecdn.net/"),
    ("cfwidget", "CFWidget lookup", "mods",
     "https://api.cfwidget.com/"),
    ("fabric", "Fabric maven", "loaders",
     "https://maven.fabricmc.net/net/fabricmc/fabric-loader/"
     "maven-metadata.xml"),
    ("fabric-meta", "Fabric meta", "loaders",
     "https://meta.fabricmc.net/v2/versions/loader"),
    ("quilt-meta", "Quilt meta", "loaders",
     "https://meta.quiltmc.org/v3/versions/loader"),
    ("forge", "Forge maven", "loaders",
     "https://maven.minecraftforge.net/net/minecraftforge/forge/"
     "maven-metadata.xml"),
    ("forge-promotions", "Forge promotions", "loaders",
     "https://files.minecraftforge.net/net/minecraftforge/forge/"
     "promotions_slim.json"),
    ("neoforge", "NeoForge maven (official)", "loaders",
     "https://maven.neoforged.net/releases/net/neoforged/neoforge/"
     "maven-metadata.xml"),
    ("prism-meta", "Prism meta (NeoForge fallback)", "loaders",
     "https://meta.prismlauncher.org/v1/net.neoforged/index.json"),
    ("github-api", "GitHub API (updates)", "updates",
     "https://api.github.com/"),
    ("github-files", "GitHub release files", "updates",
     "https://objects.githubusercontent.com/"),
]


def probe_url(url: str, timeout: float = 15.0) -> dict:
    """Reach a host and report how long it took.

    Any HTTP answer counts as reachable: a 404 for a root path still means DNS
    and TLS worked and the CDN replied.
    """
    started = time.perf_counter()
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    try:
        with open_url(request, timeout=timeout) as response:
            response.read(2048)
            status = int(getattr(response, "status", 200) or 200)
        note = ""
    except urllib.error.HTTPError as exc:
        status = int(exc.code)
        note = f"HTTP {status}"
    except (urllib.error.URLError, TimeoutError, OSError, ValueError) as exc:
        elapsed = int((time.perf_counter() - started) * 1000)
        reason = getattr(exc, "reason", exc)
        return {"ok": False, "status": 0, "ms": elapsed,
                "error": str(reason) or exc.__class__.__name__}
    return {"ok": True, "status": status, "note": note,
            "ms": int((time.perf_counter() - started) * 1000)}


def network_check() -> dict:
    """Probe every host in parallel; results stay in NETWORK_TARGETS order."""
    started = time.strftime("%H:%M:%S")
    results = []
    with ThreadPoolExecutor(max_workers=min(24, len(NETWORK_TARGETS))) as pool:
        futures = {key: pool.submit(probe_url, url)
                   for key, _label, _group, url in NETWORK_TARGETS}
        for key, label, group, url in NETWORK_TARGETS:
            outcome = futures[key].result()
            outcome.update({"key": key, "label": label, "url": url,
                            "group": group})
            results.append(outcome)
    with _unreachable_lock:
        blocked = sorted(_unreachable_hosts)
    for item in results:
        if not item["ok"]:
            note_failed_host(_url_host(item.get("url", "")))
            network_event("error",
                          f"check: {item['label']} is unreachable "
                          f"({item.get('error', '')})")
        else:
            network_event("ok", f"check: {item['label']} is reachable "
                              f"({item['ms']} ms)")
    used = {group for _key, _label, group, _url in NETWORK_TARGETS}
    groups = [{"id": gid, "title": title}
              for gid, title in NETWORK_GROUPS if gid in used]
    return {"results": results, "blocked": blocked, "time": started,
            "groups": groups}


def download_file(url: str, target: Path, size=None, cancel=None, timeout=180,
                  on_progress=None):
    """Download a file from URL to target path with security validation.

    Protected against SSRF: only allows http/https to public hosts.
    Validates zip/jar integrity to prevent HTML error pages being saved as mods.
    """
    # SECURITY: Validate URL scheme and host before downloading
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme not in ("http", "https"):
        raise ValueError(f"Download URL scheme not allowed: {parsed.scheme}")
    if _host_is_private(parsed.hostname or ""):
        raise ValueError(f"Download from private/local host not allowed: {parsed.hostname}")
    # AWS metadata endpoint and common internal services
    BLOCKED_HOSTS = {"169.254.169.254", "metadata.google.internal"}
    if (parsed.hostname or "").lower() in BLOCKED_HOSTS:
        raise ValueError(f"Download from blocked host: {parsed.hostname}")

    if cancel is not None and cancel.is_set():
        raise InstallCancelled()
    if size:
        try:
            if target.is_file() and target.stat().st_size == int(size):
                return
        except OSError:
            pass
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    target = Path(target)
    # On a clean PC the libraries/assets folders do not exist yet.
    target.parent.mkdir(parents=True, exist_ok=True)
    part = target.with_name(target.name + ".part")
    try:
        with open_url(request, timeout=timeout) as response, \
                part.open("wb") as handle:
            if on_progress is None:
                shutil.copyfileobj(response, handle)
            else:
                total = 0
                try:
                    total = int(response.headers.get("Content-Length") or 0)
                except (TypeError, ValueError):
                    total = 0
                total = total or int(size or 0)
                done = 0
                last_report = 0.0
                while True:
                    if cancel is not None and cancel.is_set():
                        raise InstallCancelled()
                    chunk = response.read(262144)
                    if not chunk:
                        break
                    handle.write(chunk)
                    done += len(chunk)
                    now = time.monotonic()
                    # Unknown sizes keep the caller's indeterminate feedback.
                    if total and now - last_report >= 0.2:
                        last_report = now
                        on_progress(done, total)
                if total:
                    on_progress(done, total)
        # A blocked CDN can answer 200 with an HTML error page. Saving that
        # as a jar makes the game and the installers fail with a cryptic
        # "not a zip file", so reject it here and let the retry move on.
        if target.suffix.lower() in (".jar", ".zip"):
            try:
                with zipfile.ZipFile(part) as archive:
                    archive.infolist()
            except zipfile.BadZipFile as exc:
                raise OSError(
                    f"{target.name} is not a valid archive") from exc
        part.replace(target)
    except BaseException:
        part.unlink(missing_ok=True)
        raise


def _download_with_retry(url, target, size, cancel, on_progress=None,
                         on_fallback=None):
    """Download from the official host, retrying transient failures.

    A real 404 is reported at once. The official Minecraft CDN is the only
    source: no third-party mirror is used, because the EULA requires the game
    to come from an approved host.
    """
    last_error = None
    for attempt in range(3):
        try:
            download_file(url, target, size, cancel,
                          timeout=45, on_progress=on_progress)
            _mark_host(url, False)
            return False
        except InstallCancelled:
            raise
        except urllib.error.HTTPError as exc:
            last_error = exc
            if exc.code == 404:
                _note_failed_url(url)
                network_event("error", f"{Path(target).name}: not found "
                                      f"(404) at {_url_host(url)}")
                break
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            last_error = exc
            _mark_host(url, True)
        if attempt < 2:
            time.sleep(0.5 * (attempt + 1))
    if last_error is not None:
        _note_failed_url(url)
        network_event("error", f"Could not download {Path(target).name} "
                              f"from {_url_host(url)}: {last_error}")
        raise last_error
    raise RuntimeError(f"Could not download {url}")


def download_with_retry(url, target, size=None, cancel=None, on_progress=None,
                        on_fallback=None):
    """Download one file from its (official) URL with retries.

    ``on_progress(done, total)`` is called while the body arrives when the
    server reports a size. The return value is always False: the download
    never switches to a third-party mirror.
    """
    return _download_with_retry(url, Path(target), size, cancel, on_progress,
                                on_fallback)


def _download_one(url, target, size, cancel, verify=None):
    """Download one job and check its checksum before the file is accepted."""
    _download_with_retry(url, target, size, cancel)
    if verify is None:
        return
    try:
        verify(Path(target))
    except Exception:
        Path(target).unlink(missing_ok=True)
        raise


def _download_many(jobs, log, progress, cancel):
    total = len(jobs)
    if not total:
        return
    log(f"Downloading {total} files…")
    done = 0
    pool = ThreadPoolExecutor(max_workers=min(8, max(1, total)))
    try:
        futures = []
        for job in jobs:
            url, target, size = job[0], job[1], job[2]
            verify = job[3] if len(job) > 3 else None
            if cancel is not None and cancel.is_set():
                raise InstallCancelled()
            futures.append(pool.submit(_download_one, url, target,
                                       size, cancel, verify))
        for future in as_completed(futures):
            future.result()
            done += 1
            if progress and (done == total or done % 10 == 0):
                progress(done, total)
    finally:
        pool.shutdown(wait=False, cancel_futures=True)
