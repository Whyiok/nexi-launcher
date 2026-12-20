"""Reading, writing and pinging Minecraft's ``servers.dat``.

The multiplayer screen keeps its bookmarks in a gzipped NBT file. The launcher
only ever wrote world data, so this module adds the missing side: a small NBT
writer that replaces the file atomically, plus a Server List Ping client that
reports the MOTD, player counts and latency of each saved server.
"""

import gzip
import io
import json
import re
import socket
import struct
import time
from pathlib import Path
try:  # Rust ports live in nexi_native.pyd; the Python code below is the fallback.
    import json as _json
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



SERVER_PING_TIMEOUT = 2.5
STATUS_PROTOCOL = 765
ICON_MAX_BYTES = 64 * 1024


# ------------------------------------------------------------------ NBT read

def _read_nbt_string(raw, offset):
    size = struct.unpack_from(">H", raw, offset)[0]
    offset += 2
    if size > 32767:
        raise ValueError("Invalid NBT string")
    return raw[offset:offset + size].decode("utf-8"), offset + size


def _read_payload(raw, offset, tag, depth=0):
    if depth > 64:
        raise ValueError("NBT nesting too deep")
    if tag == 1:
        return struct.unpack_from(">b", raw, offset)[0], offset + 1
    if tag == 2:
        return struct.unpack_from(">h", raw, offset)[0], offset + 2
    if tag in (3, 5):
        return struct.unpack_from(">i", raw, offset)[0], offset + 4
    if tag in (4, 6):
        return struct.unpack_from(">q", raw, offset)[0], offset + 8
    if tag == 7:
        count = struct.unpack_from(">i", raw, offset)[0]
        if count < 0 or count > 4 * 1024 * 1024:
            raise ValueError("Invalid NBT array")
        return raw[offset + 4:offset + 4 + count], offset + 4 + count
    if tag == 8:
        return _read_nbt_string(raw, offset)
    if tag == 9:
        child = struct.unpack_from(">b", raw, offset)[0]
        count = struct.unpack_from(">i", raw, offset + 1)[0]
        if count < 0 or count > 100000:
            raise ValueError("Invalid NBT list")
        offset += 5
        values = []
        for _ in range(count):
            value, offset = _read_payload(raw, offset, child, depth + 1)
            values.append(value)
        return values, offset
    if tag == 10:
        compound = {}
        while True:
            child = struct.unpack_from(">b", raw, offset)[0]
            offset += 1
            if child == 0:
                return compound, offset
            name, offset = _read_nbt_string(raw, offset)
            compound[name], offset = _read_payload(raw, offset, child,
                                                   depth + 1)
    if tag in (11, 12):
        count = struct.unpack_from(">i", raw, offset)[0]
        width = 4 if tag == 11 else 8
        if count < 0 or count > 4 * 1024 * 1024:
            raise ValueError("Invalid NBT array")
        offset += 4
        return raw[offset:offset + count * width], offset + count * width
    raise ValueError("Unknown NBT tag")


def _decompress(data):
    if data.startswith(b"\x1f\x8b"):
        decompressor = gzip.GzipFile(fileobj=io.BytesIO(data))
        raw = decompressor.read(8 * 1024 * 1024 + 1)
        if len(raw) > 8 * 1024 * 1024:
            raise ValueError("servers.dat is too large")
        return raw
    return data


def read_servers(path) -> list:
    """Return ``[{"name", "ip", "icon"}]`` from servers.dat, or ``[]``."""
    result = _native_call("serverlist_read_servers", str(path))
    if result is not None:
        return _json.loads(result)
    path = Path(path)
    try:
        data = path.read_bytes()
        if len(data) > 2 * 1024 * 1024:
            return []
        raw = _decompress(data)
        offset = 0
        root_tag = struct.unpack_from(">b", raw, offset)[0]
        offset += 1
        if root_tag != 10:
            return []
        _name, offset = _read_nbt_string(raw, offset)
        root, offset = _read_payload(raw, offset, root_tag)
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
                "icon": _normalize_icon(entry.get("icon", "")),
                "acceptTextures": bool(entry.get("acceptTextures", 0)),
            })
        return entries
    except (OSError, EOFError, ValueError, UnicodeError, struct.error,
            gzip.BadGzipFile):
        return []


def _normalize_icon(encoded):
    result = _native_call("serverlist_normalize_icon", str(encoded or ""))
    if result is not None:
        return result
    import base64
    import binascii
    value = str(encoded or "")
    prefix = "data:image/png;base64,"
    if value.startswith(prefix):
        value = value[len(prefix):]
    if not value or len(value) > ICON_MAX_BYTES * 2:
        return ""
    try:
        raw = base64.b64decode(value, validate=True)
    except (ValueError, binascii.Error):
        return ""
    if len(raw) > ICON_MAX_BYTES or not raw.startswith(b"\x89PNG\r\n\x1a\n"):
        return ""
    return prefix + base64.b64encode(raw).decode("ascii")


# ----------------------------------------------------------------- NBT write

def _tag_string(name, value):
    encoded = str(value).encode("utf-8")[:65535]
    return (b"\x08" + struct.pack(">H", len(name.encode("utf-8")))
            + name.encode("utf-8") + struct.pack(">H", len(encoded)) + encoded)


def _tag_byte(name, value):
    encoded = name.encode("utf-8")
    return (b"\x01" + struct.pack(">H", len(encoded)) + encoded
            + struct.pack(">b", 1 if value else 0))


def _compound_payload(entry) -> bytes:
    parts = [_tag_string("name", entry.get("name", "")),
             _tag_string("ip", entry.get("ip", ""))]
    icon = _normalize_icon(entry.get("icon", ""))
    if icon:
        parts.append(_tag_string("icon", icon))
    parts.append(_tag_byte("acceptTextures",
                           entry.get("acceptTextures", False)))
    return b"".join(parts) + b"\x00"


def dumps(entries) -> bytes:
    """Serialize a server list into gzipped NBT."""
    result = _native_call("serverlist_dumps",
                          _json.dumps(list(entries or [])))
    if result is not None:
        return bytes(result)
    servers = [entry for entry in entries if entry.get("ip")]
    body = b"".join(_compound_payload(entry) for entry in servers)
    list_payload = (struct.pack(">b", 10) + struct.pack(">i", len(servers))
                    + body)
    name = b"servers"
    root = (b"\x0a" + struct.pack(">H", 0)          # root compound, empty name
            + b"\x09" + struct.pack(">H", len(name)) + name
            + list_payload + b"\x00")
    return gzip.compress(root)


def write_servers(path, entries) -> None:
    """Replace servers.dat atomically; raises ``OSError`` on failure."""
    result = _native_call("serverlist_write_servers", str(path),
                          _json.dumps(list(entries or [])))
    if result is not None:
        return None
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    part = path.with_name(path.name + ".tmp")
    part.write_bytes(dumps(entries))
    part.replace(path)


# --------------------------------------------------------------- server ping

def _write_varint(value: int) -> bytes:
    value &= 0xFFFFFFFF
    out = bytearray()
    while True:
        byte = value & 0x7F
        value >>= 7
        if value:
            out.append(byte | 0x80)
        else:
            out.append(byte)
            return bytes(out)


def _read_varint(buffer, offset=0):
    result = 0
    shift = 0
    while shift < 35:
        if offset >= len(buffer):
            raise ValueError("Truncated varint")
        byte = buffer[offset]
        offset += 1
        result |= (byte & 0x7F) << shift
        if not byte & 0x80:
            return result, offset
        shift += 7
    raise ValueError("Invalid varint")


def split_address(address):
    """Split ``host[:port]`` (IPv6 in brackets allowed) into host and port."""
    result = _native_call("extras_serverlist_split_address", str(address or ""))
    if result is not None:
        return str(result[0]), int(result[1])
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
        host = text
    if not host or not 1 <= port <= 65535:
        return "", 25565
    if not re.fullmatch(r"[A-Za-z0-9._\-\[\]:]+", host):
        return "", 25565
    return host, port


def _motd_text(description):
    if isinstance(description, dict):
        parts = [description.get("text", "")]
        parts.extend(child.get("text", "") for child in
                     description.get("extra", []) if isinstance(child, dict))
        return "".join(str(part) for part in parts)
    if isinstance(description, list):
        return "".join(str(part.get("text", ""))
                       if isinstance(part, dict) else str(part)
                       for part in description)
    return str(description or "")


def ping(host, port=25565, timeout=SERVER_PING_TIMEOUT):
    """Query one Java server; returns a status dict or ``None``."""
    result = _native_call("serverlist_ping", str(host or ""), int(port or 0),
                          int(float(timeout) * 1000))
    if result is not None:
        return _json.loads(result)
    host = str(host or "").strip().strip("[]")
    try:
        port = int(port or 25565)
        if not host or not 1 <= port <= 65535:
            return None
        started = time.monotonic()
        with socket.create_connection((host, port), timeout=timeout) as conn:
            conn.settimeout(timeout)
            host_bytes = host.encode("utf-8")
            handshake = (b"\x00" + _write_varint(STATUS_PROTOCOL)
                         + _write_varint(len(host_bytes)) + host_bytes
                         + struct.pack(">H", port) + b"\x01")
            conn.sendall(_write_varint(len(handshake)) + handshake
                         + b"\x01\x00")
            length = 0
            shift = 0
            while shift < 35:
                byte = conn.recv(1)
                if not byte:
                    raise OSError("Server closed status connection")
                value = byte[0]
                length |= (value & 0x7F) << shift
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
        latency = int((time.monotonic() - started) * 1000)
        packet_id, offset = _read_varint(payload)
        if packet_id != 0:
            return None
        json_length, offset = _read_varint(payload, offset)
        if json_length > len(payload) - offset:
            return None
        status = json.loads(bytes(payload[offset:offset + json_length])
                            .decode("utf-8"))
        if not isinstance(status, dict):
            return None
        players = status.get("players") or {}
        version = status.get("version") or {}
        motd = re.sub(r"\u00a7.", "", _motd_text(status.get("description", "")))
        return {
            "online": True,
            "latency": latency,
            "motd": " ".join(motd.split())[:200],
            "players_online": int(players.get("online") or 0),
            "players_max": int(players.get("max") or 0),
            "version": str(version.get("name") or "")[:80],
            "icon": _normalize_icon(status.get("favicon", "")),
        }
    except (OSError, EOFError, ValueError, UnicodeError, struct.error,
            socket.timeout):
        return {"online": False, "motd": "", "latency": 0,
                "players_online": 0, "players_max": 0, "version": ""}
