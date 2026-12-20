"""Isolated game profiles: files, mods, packs, icons."""

import base64
import hashlib
import io
import json
import logging
import re
import shutil
import tomllib
import urllib.request
import zipfile
from datetime import datetime
from pathlib import Path

from .config import DATA_DIR, INSTANCES_DIR, USER_AGENT
from .media import url_for
from .net import open_url
from .util import atomic_write_text, safe_filename
from .versions import game_version_of, version_meta

try:  # Rust ports live in nexi_native.pyd; the Python code below is the fallback.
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


# A profile's own JVM arguments, stored as a list in instance.json. Anything
# that could break the command line or smuggle a shell metacharacter is
# rejected; the rest is passed to Java as separate arguments.
JAVA_ARG_MAX = 40
JAVA_ARG_LEN = 300


def parse_java_args(text) -> list:
    """Turn a free-form argument string (or a stored list) into JVM arguments.

    Validates against shell injection and dangerous JVM flags that could
    execute arbitrary commands (e.g., -XX:OnOutOfMemoryError).
    """
    if isinstance(text, (list, tuple)):
        raw = " ".join(str(item) for item in text)
    else:
        raw = str(text or "")
    raw = raw.replace("\r", " ").replace("\n", " ")
    result = _native_call("instances_parse_java_args", raw)
    if result is not None:
        return list(result)
    tokens = raw.split()
    if len(tokens) > JAVA_ARG_MAX:
        raise ValueError(
            f"Too many Java arguments — {JAVA_ARG_MAX} at most.")

    # Dangerous JVM arguments that can execute arbitrary commands
    DANGEROUS_JVM_PREFIXES = {
        "-XX:OnOutOfMemoryError=", "-XX:OnError=",
        "-XX:OnOutOfMemoryError:", "-XX:OnError:",
        "-javaagent:", "-agentpath:", "-agentlib:",
    }

    cleaned = []
    for token in tokens:
        if len(token) > JAVA_ARG_LEN:
            raise ValueError(
                f"A Java argument is longer than {JAVA_ARG_LEN} characters.")
        # Block shell metacharacters and variable expansion
        if any(char in token for char in '"\'|&;<>`$\\\n\r\t%'):
            raise ValueError(
                f"Java argument {token!r} contains a character that is not "
                "allowed.")
        # Block dangerous JVM flags that execute commands
        if any(token.startswith(prefix) for prefix in DANGEROUS_JVM_PREFIXES):
            raise ValueError(
                f"Java argument {token!r} is not allowed for security reasons.")
        cleaned.append(token)
    return cleaned


def _instance_slug(name: str, taken) -> str:
    result = _native_call("instances_instance_slug", str(name),
                          [str(item) for item in taken])
    if result is not None:
        return result
    base = re.sub(r"[^A-Za-z0-9._-]+", "-", name).strip("-._") or "instance"
    slug = base
    index = 2
    while slug.lower() in taken:
        slug = f"{base}-{index}"
        index += 1
    return slug


def instance_game_dir(root: Path) -> Path:
    """Per-profile game directory — mods, configs and worlds live here."""
    return Path(root) / "minecraft"


def instance_mods_dir(root: Path) -> Path:
    return instance_game_dir(root) / "mods"


def mods_folder_signature(root: Path):
    """A cheap snapshot of the mods folder, for spotting external changes.

    Only jar files (including disabled ``.jar.disabled`` ones) are tracked:
    their name, size and modification time change when a file is copied in,
    renamed or removed, which is exactly what the Mods pane has to notice.
    """
    result = _native_call("instances_mods_folder_signature", str(root))
    if result is not None:
        return tuple((str(name), int(size), int(mtime))
                     for name, size, mtime in result)
    folder = instance_mods_dir(Path(root))
    try:
        entries = list(folder.iterdir())
    except OSError:
        return ()
    items = []
    for path in entries:
        name = path.name
        lowered = name.lower()
        if not (lowered.endswith(".jar") or lowered.endswith(".jar.disabled")):
            continue
        try:
            stat = path.stat()
        except OSError:
            continue
        items.append((name, stat.st_size, stat.st_mtime_ns))
    return tuple(sorted(items))


def resolve_mod_file(mods_dir: Path, filename: str):
    """The real on-disk path of a mod, including a disabled copy.

    Disabled mods are stored as ``<name>.jar.disabled``; callers pass the
    filename they know from the pane or the install state.
    """
    result = _native_call("instances_resolve_mod_file", str(mods_dir),
                          str(filename or ""))
    if result is not None:
        return Path(result) if result else None
    name = safe_filename(str(filename or ""))
    if not name:
        return None
    folder = Path(mods_dir)
    candidates = [name]
    if name.lower().endswith(".jar.disabled"):
        candidates.append(name[:-len(".disabled")])
    elif name.lower().endswith(".jar"):
        candidates.append(name + ".disabled")
    for candidate in candidates:
        path = folder / candidate
        if path.is_file():
            return path
    return None


MODS_STATE_FILE = "installed_mods.json"

IGNORED_CONFLICTS_FILE = "ignored_conflicts.json"
CONFLICT_IGNORES_DIR = DATA_DIR / "conflict-ignores"


def _ignored_conflicts_path(root: Path) -> Path:
    return CONFLICT_IGNORES_DIR / f"{Path(root).name}.json"


def _read_ignored_list(path: Path) -> list:
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return []
    items = data.get("ignored") if isinstance(data, dict) else None
    if not isinstance(items, list):
        return []
    return sorted({str(item).strip() for item in items
                   if str(item).strip()})


def read_ignored_conflicts(root: Path) -> list:
    """Conflict ids the user chose to hide for this profile.

    The list belongs to the launcher, not to the build: it lives in the
    launcher data directory so sharing or moving a profile never carries
    personal "ignore" choices along. Older versions wrote the same file next
    to the profile folder; it is migrated on first read.
    """
    root = Path(root)
    path = _ignored_conflicts_path(root)
    legacy = root / IGNORED_CONFLICTS_FILE
    if legacy.is_file():
        try:
            if not path.is_file():
                write_ignored_conflicts(root, _read_ignored_list(legacy))
            legacy.unlink()
        except OSError:
            pass
    return _read_ignored_list(path)


def write_ignored_conflicts(root: Path, ids):
    payload = {"ignored": sorted({str(item).strip() for item in ids
                                  if str(item).strip()})}
    path = _ignored_conflicts_path(Path(root))
    path.parent.mkdir(parents=True, exist_ok=True)
    atomic_write_text(path, json.dumps(payload, indent=2, ensure_ascii=False))
    try:
        (Path(root) / IGNORED_CONFLICTS_FILE).unlink()
    except OSError:
        pass


def read_mods_state(root: Path) -> dict:
    """project_id -> {filename, version_id, …} of mods installed by us."""
    try:
        data = json.loads((Path(root) / MODS_STATE_FILE)
                          .read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    return data if isinstance(data, dict) else {}


def write_mods_state(root: Path, data: dict):
    atomic_write_text(Path(root) / MODS_STATE_FILE,
                      json.dumps(data, indent=2, ensure_ascii=False))


MODRINTH_CACHE_FILE = "modrinth_cache.json"


def read_modrinth_cache(root: Path) -> dict:
    """Cached Modrinth names/icons and jar metadata for one profile."""
    try:
        data = json.loads((Path(root) / MODRINTH_CACHE_FILE)
                          .read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        data = {}
    if not isinstance(data, dict):
        data = {}
    for key in ("projects", "files", "jars"):
        if not isinstance(data.get(key), dict):
            data[key] = {}
    return data


def write_modrinth_cache(root: Path, data: dict):
    atomic_write_text(Path(root) / MODRINTH_CACHE_FILE,
                      json.dumps(data, separators=(",", ":"),
                                 ensure_ascii=False))


_ICON_MIMES = {"png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg",
               "gif": "image/gif", "webp": "image/webp", "bmp": "image/bmp"}


def _icon_data_url(data: bytes, name: str) -> str:
    if not data:
        return ""
    mime = _ICON_MIMES.get(Path(name).suffix.lower().lstrip("."))
    if not mime:
        return ""
    return f"data:{mime};base64," + base64.b64encode(data).decode("ascii")


# Dependency ids that every profile already satisfies, so they never count as
# a missing mod dependency.
JAR_IMPLICIT_DEPENDS = {
    "minecraft", "java", "fabricloader", "fabric-loader", "fabric",
    "forge", "neoforge", "quilt_loader", "quiltloader", "quilt_base",
    "mixinextras",
}


def jar_mod_meta(path: Path) -> dict:
    """Name, id, version, dependencies and icon embedded in a mod jar.

    Everything is read from the archive itself, so the conflict check works
    offline.
    """
    result = _native_call("instances_jar_mod_meta", str(path))
    if result is not None:
        return json.loads(result)
    info = {"id": "", "name": "", "version": "", "icon": "",
            "loader": "", "minecraft": [], "depends": [], "provides": [],
            "depends_versions": {}, "loader_range": [], "library": False,
            "broken": False}
    try:
        with zipfile.ZipFile(path) as archive:
            names = set(archive.namelist())

            def read_bytes(member):
                try:
                    return archive.read(member)
                except (KeyError, OSError, zipfile.BadZipFile):
                    return b""

            manifest = read_bytes("META-INF/MANIFEST.MF").decode(
                "utf-8", "replace")
            # Forge/NeoForge library jars (Kotlin for Forge and friends) ship
            # no mods.toml at all; FMLModType in the manifest marks them, so
            # they must not be reported as unreadable.
            for line in manifest.splitlines():
                if line.lower().startswith("fmlmodtype:"):
                    info["library"] = True
                    break

            if "fabric.mod.json" in names:
                try:
                    data = json.loads(
                        read_bytes("fabric.mod.json").decode("utf-8"))
                except (ValueError, UnicodeDecodeError):
                    data = {}
                if isinstance(data, dict):
                    info["loader"] = "fabric"
                    info["id"] = str(data.get("id") or "")
                    info["name"] = str(data.get("name") or "")
                    info["version"] = str(data.get("version") or "")
                    depends = data.get("depends")
                    if isinstance(depends, dict):
                        ranges = depends.get("minecraft")
                        if isinstance(ranges, str):
                            info["minecraft"] = [ranges]
                        elif isinstance(ranges, list):
                            info["minecraft"] = [str(item) for item in ranges
                                                 if item]
                        info["depends"] = [
                            str(key).lower() for key in depends
                            if str(key).lower() not in JAR_IMPLICIT_DEPENDS]
                        for key, value in depends.items():
                            dep_id = str(key).strip().lower()
                            wanted = value if isinstance(value, list) else [value]
                            ranges = [str(item).strip() for item in wanted
                                      if str(item).strip()]
                            if dep_id in ("fabricloader", "fabric-loader",
                                          "fabric") and ranges:
                                info["loader_range"] = ranges
                            if not dep_id or dep_id in JAR_IMPLICIT_DEPENDS:
                                continue
                            if ranges:
                                info["depends_versions"][dep_id] = ranges
                        provided = data.get("provides")
                        if isinstance(provided, str):
                            provided = [provided]
                        if isinstance(provided, list):
                            info["provides"] = [
                                str(item).strip().lower() for item in provided
                                if str(item).strip()]
                        # Fabric API and many mods bundle their modules as
                        # nested jars (JiJ). Those jars satisfy dependencies
                        # too, so collect their ids and provides.
                        nested_ids = set()
                        for item in data.get("jars") or []:
                            if not isinstance(item, dict):
                                continue
                            member = str(item.get("file") or "").lstrip("/")
                            if not member or member not in names:
                                continue
                            try:
                                with zipfile.ZipFile(io.BytesIO(
                                        read_bytes(member))) as nested:
                                    nested_data = json.loads(
                                        nested.read("fabric.mod.json").decode(
                                            "utf-8"))
                            except (KeyError, OSError, ValueError,
                                    UnicodeDecodeError,
                                    zipfile.BadZipFile):
                                continue
                            if not isinstance(nested_data, dict):
                                continue
                            for key in ("id",):
                                value = str(nested_data.get(key)
                                            or "").strip().lower()
                                if value:
                                    nested_ids.add(value)
                            inner = nested_data.get("provides")
                            if isinstance(inner, str):
                                inner = [inner]
                            if isinstance(inner, list):
                                nested_ids.update(
                                    str(entry).strip().lower()
                                    for entry in inner
                                    if str(entry).strip())
                        info["provides"] = sorted(
                            set(info["provides"]) | nested_ids)
                    icon = data.get("icon")
                    if isinstance(icon, dict):
                        # {"128": "icon_128.png"}: take the largest entry.
                        icon = icon[max(icon, key=lambda k: str(k))] if icon else ""
                    icon = str(icon or "").lstrip("/")
                    if icon in names:
                        info["icon"] = _icon_data_url(read_bytes(icon), icon)

            member = ""
            for candidate in ("META-INF/neoforge.mods.toml",
                              "META-INF/mods.toml"):
                if candidate in names:
                    member = candidate
                    break
            if member:
                try:
                    data = tomllib.loads(
                        read_bytes(member).decode("utf-8"))
                except (ValueError, UnicodeDecodeError):
                    data = {}
                blocks = data.get("mods") if isinstance(data, dict) else None
                block = blocks[0] if isinstance(blocks, list) and blocks else {}
                if isinstance(blocks, list):
                    toml_ids = {
                        str(item.get("modId")).strip().lower()
                        for item in blocks
                        if isinstance(item, dict)
                        and str(item.get("modId") or "").strip()}
                    info["provides"] = sorted(set(info["provides"]) | toml_ids)
                if isinstance(block, dict):
                    info["id"] = info["id"] or str(block.get("modId") or "")
                    info["name"] = info["name"] or str(
                        block.get("displayName") or "")
                    info["version"] = info["version"] or str(
                        block.get("version") or "")
                    toml_loader = ("neoforge" if "neoforge" in member
                                   else "forge")
                    # A jar carrying both fabric.mod.json and a Forge manifest
                    # is multi-loader: leave the loader blank so it is never
                    # reported as the wrong loader for either profile.
                    info["loader"] = "" if info["loader"] else toml_loader
                    logo = str(block.get("logoFile") or "").lstrip("/")
                    if logo and logo in names:
                        info["icon"] = info["icon"] or _icon_data_url(
                            read_bytes(logo), logo)
                ranges = list(info["minecraft"])
                required = list(info["depends"])
                loader_range = str(data.get("loaderVersion") or "").strip()
                if loader_range:
                    info["loader_range"].append(loader_range)
                deps = data.get("dependencies") if isinstance(data, dict) else None
                for group in (deps.values() if isinstance(deps, dict) else []):
                    for dep in (group if isinstance(group, list) else []):
                        if not isinstance(dep, dict):
                            continue
                        mod_id = str(dep.get("modId") or "").strip().lower()
                        value = str(dep.get("versionRange") or "").strip()
                        if mod_id == "minecraft":
                            if value:
                                ranges.append(value)
                            continue
                        if mod_id in ("forge", "neoforge") and value:
                            info["loader_range"].append(value)
                        mandatory = dep.get("mandatory")
                        if isinstance(mandatory, str):
                            mandatory = mandatory.strip().lower() == "true"
                        if (mandatory and mod_id
                                and mod_id not in JAR_IMPLICIT_DEPENDS):
                            required.append(mod_id)
                            if value:
                                info["depends_versions"].setdefault(
                                    mod_id, []).append(value)
                info["minecraft"] = list(dict.fromkeys(ranges))
                info["depends"] = sorted(set(required))

            if not info["name"]:
                manifest = read_bytes("META-INF/MANIFEST.MF").decode(
                    "utf-8", "replace")
                for line in manifest.splitlines():
                    if line.lower().startswith("implementation-title:"):
                        info["name"] = line.split(":", 1)[1].strip()
                        break
    except (OSError, zipfile.BadZipFile):
        pass
    info["broken"] = (not info["id"] and not info["provides"]
                      and not info["loader"] and not info["library"])
    return info


def _jar_meta_cached(path: Path, jars: dict) -> dict:
    """jar_mod_meta() memoised by file size and mtime."""
    try:
        stat = path.stat()
    except OSError:
        return {}
    signature = f"meta9:{stat.st_size}:{stat.st_mtime_ns}"
    entry = jars.get(path.name)
    if isinstance(entry, dict) and entry.get("signature") == signature:
        return entry
    meta = jar_mod_meta(path)
    meta["signature"] = signature
    jars[path.name] = meta
    return meta


def _file_sha1(path: Path) -> str:
    try:
        digest = hashlib.sha1()
        with Path(path).open("rb") as handle:
            for chunk in iter(lambda: handle.read(1 << 20), b""):
                digest.update(chunk)
        return digest.hexdigest()
    except OSError:
        return ""


ICON_SUFFIXES = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"}


ICON_MAX_BYTES = 4 * 1024 * 1024


BANNER_SUFFIXES = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".mp4", ".webm"}


BANNER_VIDEO_SUFFIXES = {".mp4", ".webm"}


def set_profile_icon_file(root, source_path):
    """Copy an image file to the profile's icon."""
    source = Path(source_path)
    suffix = source.suffix.lower()
    if suffix not in ICON_SUFFIXES:
        raise ValueError("Invalid icon format")
    if not source.is_file():
        raise FileNotFoundError("Source file not found")
    target = Path(root) / f"icon{suffix}"
    for old in Path(root).glob("icon.*"):
        if old.is_file() and old.suffix.lower() in ICON_SUFFIXES and old != target:
            old.unlink(missing_ok=True)
    if source.resolve() != target.resolve():
        shutil.copyfile(source, target)
    data = read_instance(root)
    if data is not None:
        data["icon"] = target.name
        write_instance(root, data)


def set_profile_banner_file(root, source_path):
    """Copy an image/video file to the profile's banner."""
    source = Path(source_path)
    suffix = source.suffix.lower()
    if suffix not in BANNER_SUFFIXES:
        raise ValueError("Invalid banner format")
    if not source.is_file():
        raise FileNotFoundError("Source file not found")
    target = Path(root) / f"banner{suffix}"
    for old in Path(root).glob("banner.*"):
        if old.is_file() and old.suffix.lower() in BANNER_SUFFIXES and old != target:
            old.unlink(missing_ok=True)
    if source.resolve() != target.resolve():
        shutil.copyfile(source, target)
    data = read_instance(root)
    if data is not None:
        data["banner"] = target.name
        write_instance(root, data)


def profile_banner_path(root, name):
    """The profile's banner file, or None when the record is stale."""
    filename = safe_filename(str(name or ""))
    if not filename:
        return None
    path = Path(root) / filename
    if path.suffix.lower() not in BANNER_SUFFIXES or not path.is_file():
        return None
    return path


def profile_needs_banner(root, record):
    """True for a profile created before default banners existed.

    An explicit ``banner`` entry (including an empty one written when the
    user removed the banner) and any banner file already on disk both win:
    the backfill must never replace a choice the user made.
    """
    if not isinstance(record, dict) or "banner" in record:
        return False
    try:
        for path in Path(root).glob("banner.*"):
            if path.is_file() and path.suffix.lower() in BANNER_SUFFIXES:
                return False
    except OSError:
        return False
    return True


IMAGE_SUFFIXES = ICON_SUFFIXES | {".tga"}


def profile_icon_data_url(root, name) -> str:
    """Inline data URL for a profile icon; icons are small enough for state."""
    filename = safe_filename(str(name or ""))
    if not filename:
        return ""
    path = Path(root) / filename
    suffix = path.suffix.lower()
    if suffix not in ICON_SUFFIXES:
        return ""
    try:
        if not path.is_file() or path.stat().st_size > ICON_MAX_BYTES:
            return ""
        raw = path.read_bytes()
    except OSError:
        return ""
    mime = "image/jpeg" if suffix in (".jpg", ".jpeg") else f"image/{suffix[1:]}"
    return f"data:{mime};base64," + base64.b64encode(raw).decode("ascii")


def download_profile_icon(root, url: str) -> str:
    """Save a remote image (a Modrinth project icon) as icon.<ext>.

    Returns the stored filename, or "" when the image cannot be used. Never
    raises: a missing icon must not break a modpack install.
    """
    url = str(url or "").strip()
    if not url.lower().startswith(("http://", "https://")):
        return ""
    suffix = Path(urllib.parse.urlparse(url).path).suffix.lower()
    if suffix not in ICON_SUFFIXES:
        suffix = ".png"
    target = Path(root) / f"icon{suffix}"
    part = target.with_name(target.name + ".part")
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    try:
        with open_url(request, timeout=60) as response, \
                part.open("wb") as handle:
            shutil.copyfileobj(response, handle)
        if part.stat().st_size > ICON_MAX_BYTES:
            part.unlink(missing_ok=True)
            return ""
        for old in Path(root).glob("icon.*"):
            if old.is_file() and old != target and old.suffix.lower() in ICON_SUFFIXES:
                old.unlink(missing_ok=True)
        part.replace(target)
    except Exception as exc:  # best effort: the profile works without art
        logging.debug("Could not download a profile icon: %s", exc)
        part.unlink(missing_ok=True)
        return ""
    return target.name


def _file_size(path: Path) -> int:
    try:
        return path.stat().st_size
    except OSError:
        return 0


def _dir_size(path: Path, limit: int = 5000) -> int:
    total = 0
    count = 0
    try:
        for item in path.rglob("*"):
            if count >= limit or not item.is_file():
                continue
            count += 1
            try:
                total += item.stat().st_size
            except OSError:
                pass
    except OSError:
        pass
    return total


def _mtime_label(path: Path) -> str:
    try:
        return datetime.fromtimestamp(path.stat().st_mtime).strftime(
            "%Y-%m-%d %H:%M")
    except OSError:
        return ""


def _mtime_value(path: Path) -> int:
    try:
        return int(path.stat().st_mtime)
    except OSError:
        return 0


def _pack_entries(folder: Path, tracked=None) -> list:
    items = []
    if not folder.is_dir():
        return items
    tracked = tracked if isinstance(tracked, dict) else {}
    by_filename = {}
    for entry in tracked.values():
        if isinstance(entry, dict) and entry.get("filename"):
            by_filename[safe_filename(str(entry["filename"]))] = entry
    try:
        children = sorted(folder.iterdir(), key=lambda item: item.name.lower())
    except OSError:
        return items
    for path in children:
        entry = by_filename.get(path.name, {})
        if path.is_dir():
            items.append({"name": path.name, "title": path.name,
                          "kind": "folder", "filename": path.name,
                          "size": _dir_size(path),
                          "modified": _mtime_label(path), "icon_url": "",
                          "project_id": "", "slug": "", "source": ""})
        elif path.is_file() and path.suffix.lower() in (".zip", ".jar"):
            items.append({
                "name": str(entry.get("title") or path.stem),
                "title": str(entry.get("title") or path.stem),
                "kind": "file", "filename": path.name,
                "size": _file_size(path),
                "modified": _mtime_label(path),
                "icon_url": str(entry.get("icon_url") or ""),
                "project_id": str(entry.get("project_id") or ""),
                "slug": str(entry.get("slug") or ""),
                "source": str(entry.get("source") or "modrinth"),
            })
    return items


def screenshot_entries(game: Path) -> list:
    """Screenshots of a profile, newest first (the file system path included)."""
    result = _native_call("instances_screenshot_entries", str(game))
    if result is not None:
        return [json.loads(item) for item in result]
    entries = []
    shots = Path(game) / "screenshots"
    if not shots.is_dir():
        return entries
    try:
        files = [item for item in shots.iterdir()
                 if item.is_file() and item.suffix.lower() in IMAGE_SUFFIXES]
    except OSError:
        return entries

    def _mtime(item):
        try:
            return item.stat().st_mtime
        except OSError:
            return 0.0

    files.sort(key=_mtime, reverse=True)
    for path in files:
        entries.append({"name": path.name, "path": str(path),
                        "size": _file_size(path),
                        "modified": _mtime_label(path)})
    return entries


def instance_contents(root: Path) -> dict:
    """Mods, packs, worlds and screenshots of one isolated profile."""
    result = _native_call("instances_instance_contents", str(Path(root)))
    if result is not None:
        data = json.loads(result)
        for world in data.get("worlds", []):
            marker = world.pop("_world_icon", None)
            if marker is not None:
                world["icon"] = url_for(marker)
        return data
    root = Path(root)
    game = instance_game_dir(root)
    state = read_mods_state(root)
    tracked = {}
    for pid, entry in state.items():
        if isinstance(entry, dict) and entry.get("filename"):
            name = safe_filename(str(entry["filename"]))
            tracked[name] = (str(pid), entry)
            # A disabled mod is the same jar with ".disabled" appended.
            tracked[name + ".disabled"] = (str(pid), entry)

    cache = read_modrinth_cache(root)
    projects = cache["projects"]
    file_projects = cache["files"]
    jar_cache = cache["jars"]
    cache_before = (len(projects), len(file_projects), dict(jar_cache))

    mods = []
    mods_dir = instance_mods_dir(root)
    if mods_dir.is_dir():
        try:
            jars = sorted(mods_dir.iterdir(), key=lambda item: item.name.lower())
        except OSError:
            jars = []
        for path in jars:
            lowered = path.name.lower()
            if not path.is_file() or not (
                    lowered.endswith(".jar")
                    or lowered.endswith(".jar.disabled")):
                continue
            enabled = lowered.endswith(".jar")
            pid, entry = tracked.get(path.name, ("", {}))
            meta = _jar_meta_cached(path, jar_cache)
            if not pid:
                pid = str(file_projects.get(path.name) or "")
            project = projects.get(pid) if pid else None
            project = project if isinstance(project, dict) else {}
            title = (str(project.get("title") or "")
                     or str(entry.get("title") or "")
                     or str(meta.get("name") or "") or path.stem)
            mods.append({
                "filename": path.name,
                "project_id": pid,
                "slug": str(entry.get("slug") or project.get("slug") or ""),
                "title": title,
                "version": str(entry.get("version_number", "")),
                # Version declared by the jar itself. The catalogue number is
                # often written differently (mc26.3-0.9.4-fabric vs
                # 0.9.4+mc26.3), so dependency ranges are checked against this.
                "jar_version": str(meta.get("version") or ""),
                "version_id": str(entry.get("version_id", "")),
                "source": str(entry.get("source") or "modrinth"),
                "tracked": bool(entry),
                "enabled": enabled,
                "mod_id": str(meta.get("id") or ""),
                "loader": str(meta.get("loader") or ""),
                "minecraft": list(meta.get("minecraft") or []),
                "depends": list(meta.get("depends") or []),
                "depends_versions": dict(meta.get("depends_versions") or {}),
                "loader_range": list(meta.get("loader_range") or []),
                "provides": list(meta.get("provides") or []),
                "library": bool(meta.get("library")),
                "broken": bool(meta.get("broken")),
                "size": _file_size(path),
                "mtime": _mtime_value(path),
                "modified": _mtime_label(path),
                "icon": str(meta.get("icon") or ""),
                "icon_url": str(project.get("icon_url") or ""),
            })
    present = {str(item.get("filename") or "") for item in mods}
    for name in list(jar_cache):
        # Forget metadata (and base64 icons) of jars that are gone.
        if name not in present:
            jar_cache.pop(name, None)
    if (len(projects), len(file_projects), jar_cache) != cache_before:
        write_modrinth_cache(root, cache)

    pack_state = read_packs_state(root)
    worlds = []
    saves = game / "saves"
    if saves.is_dir():
        try:
            children = sorted(saves.iterdir(), key=lambda item: item.name.lower())
        except OSError:
            children = []
        for path in children:
            if not path.is_dir():
                continue
            level = path / "level.dat"
            icon = path / "icon.png"
            worlds.append({
                "name": path.name,
                "size": _dir_size(path),
                "modified": _mtime_label(level if level.is_file() else path),
                # Minecraft writes a 64x64 preview into every played world.
                "icon": url_for(icon) if icon.is_file() else "",
            })

    screenshots = screenshot_entries(game)

    datapacks = _pack_entries(
        game / "datapacks", pack_state.get("datapack", {}))
    disabled_datapacks = set(pack_state.get(DISABLED_DATAPACKS_KEY) or [])
    for entry in datapacks:
        # A switched-off datapack stays in the folder but is not synced into
        # worlds, so the profile pane can still list and re-enable it.
        entry["enabled"] = entry.get("filename") not in disabled_datapacks

    data = {
        "mods": mods,
        "resourcepacks": _pack_entries(
            game / "resourcepacks",
            pack_state.get("resourcepack", {})),
        "shaderpacks": _pack_entries(
            game / "shaderpacks", pack_state.get("shader", {})),
        "datapacks": datapacks,
        "worlds": worlds,
        "screenshots": screenshots,
    }
    data["counts"] = {key: len(value) for key, value in data.items()}
    return data


def installed_mod_entry(root: Path, project_id: str, slug: str = "") -> dict:
    """Recorded install for a project, or a best guess from the file name."""
    result = _native_call("instances_installed_mod_entry", str(Path(root)),
                          str(project_id), str(slug or ""))
    if result is not None:
        return json.loads(result)
    root = Path(root)
    mods_dir = instance_mods_dir(root)
    entry = read_mods_state(root).get(str(project_id))
    if isinstance(entry, dict) and entry.get("filename"):
        if resolve_mod_file(mods_dir, str(entry["filename"])) is not None:
            return entry
    slug = str(slug or "").strip().lower()
    if slug and mods_dir.is_dir():
        # "sodium-fabric-0.6.jar" -> Sodium, but not "sodium-extra-…".
        pattern = re.compile(
            r"^" + re.escape(slug)
            + r"(?:-(?:fabric|forge|neoforge|quilt|common)|[-_]\d)")
        for path in sorted(mods_dir.glob("*.jar")):
            if pattern.match(path.name.lower()):
                return {"filename": path.name, "version_id": "",
                        "version_number": "", "slug": slug}
    return {}


def mod_state_entry(version: dict, file: dict, project: str, slug="",
                    title="", source="modrinth", icon_url="") -> dict:
    return {
        "filename": safe_filename(file.get("filename", "mod.jar")),
        "version_id": str(version.get("id") or ""),
        "version_number": str(version.get("version_number") or ""),
        "date_published": str(version.get("date_published") or ""),
        "project_id": str(project),
        "slug": str(slug or ""),
        "title": str(title or version.get("name") or ""),
        "source": str(source or "modrinth"),
        "icon_url": str(icon_url or ""),
    }


PACK_STATE_FILE = "installed_packs.json"
WORLD_DATAPACKS_STATE_FILE = ".nexi-datapacks.json"


PACK_DIRS = {"resourcepack": "resourcepacks", "shader": "shaderpacks",
             "datapack": "datapacks"}


PACK_LABELS = {"resourcepack": "resource pack", "shader": "shader pack",
               "datapack": "datapack"}


def read_packs_state(root: Path) -> dict:
    """kind -> {project_id: {filename, version_id, …}} for packs we installed."""
    try:
        data = json.loads((Path(root) / PACK_STATE_FILE)
                          .read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    return data if isinstance(data, dict) else {}


def write_packs_state(root: Path, data: dict):
    try:
        (Path(root) / PACK_STATE_FILE).write_text(
            json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")
    except OSError:
        pass


DISABLED_DATAPACKS_KEY = "disabled_datapacks"


def read_disabled_datapacks(root: Path) -> set:
    """Profile datapacks that the launcher must not push into worlds."""
    state = read_packs_state(root)
    names = state.get(DISABLED_DATAPACKS_KEY)
    if not isinstance(names, list):
        return set()
    return {safe_filename(str(name)) for name in names
            if safe_filename(str(name))}


def write_disabled_datapacks(root: Path, names):
    state = read_packs_state(root)
    state[DISABLED_DATAPACKS_KEY] = sorted(
        {safe_filename(str(name)) for name in names
         if safe_filename(str(name))})
    write_packs_state(root, state)


def sync_datapacks_to_worlds(root: Path):
    """Sync profile datapacks to every world without deleting user files.

    A per-world manifest tracks only files copied by the launcher. Removed
    profile packs are removed from worlds only while their filenames are still
    launcher-managed; unrelated datapacks are left untouched.
    """
    root = Path(root)
    game = instance_game_dir(root)
    source = game / "datapacks"
    saves = game / "saves"
    if not saves.is_dir():
        return
    source_packs = {}
    disabled = read_disabled_datapacks(root)
    if source.is_dir():
        try:
            source_packs = {
                path.name: path for path in source.iterdir()
                if path.is_file() and not path.is_symlink()
                and path.suffix.lower() in (".zip", ".jar")
                and safe_filename(path.name) == path.name
                and path.name not in disabled
            }
        except OSError:
            return
    try:
        worlds = [p for p in saves.iterdir() if p.is_dir()]
    except OSError:
        return
    for world in worlds:
        try:
            world.resolve().relative_to(saves.resolve())
        except (OSError, ValueError):
            continue
        dest = world / "datapacks"
        try:
            dest.mkdir(parents=True, exist_ok=True)
        except OSError:
            continue
        manifest = dest / WORLD_DATAPACKS_STATE_FILE
        previous = set()
        try:
            old_data = json.loads(manifest.read_text(encoding="utf-8"))
            old_files = old_data.get("files", []) if isinstance(old_data, dict) else []
            if isinstance(old_files, list):
                previous = {safe_filename(str(name)) for name in old_files
                            if safe_filename(str(name))}
        except (OSError, ValueError):
            pass

        current = set(source_packs)
        for filename in previous - current:
            target = dest / filename
            try:
                if target.is_file() and not target.is_symlink():
                    target.unlink()
            except OSError:
                pass

        managed = set()
        for filename, pack in source_packs.items():
            target = dest / filename
            try:
                # Never overwrite a datapack that wasn't copied by this
                # launcher; a world may have its own pack with this name.
                if target.exists() and filename not in previous:
                    continue
                if target.is_symlink():
                    continue
                shutil.copy2(pack, target)
                managed.add(filename)
            except OSError:
                continue
        try:
            temp = manifest.with_name(manifest.name + ".tmp")
            temp.write_text(json.dumps({"files": sorted(managed)}, indent=2),
                            encoding="utf-8")
            temp.replace(manifest)
        except OSError:
            try:
                manifest.with_name(manifest.name + ".tmp").unlink(missing_ok=True)
            except OSError:
                pass


def instance_pack_dir(root: Path, kind: str) -> Path:
    return instance_game_dir(root) / PACK_DIRS.get(kind, "resourcepacks")


def installed_pack_entry(root: Path, kind: str, project_id: str,
                         slug: str = "") -> dict:
    """Recorded install for a resource/shader pack, or a file-name guess."""
    result = _native_call("instances_installed_pack_entry", str(Path(root)),
                          str(kind), str(project_id), str(slug or ""))
    if result is not None:
        return json.loads(result)
    root = Path(root)
    folder = instance_pack_dir(root, kind)
    state = read_packs_state(root)
    bucket = state.get(kind)
    entry = (bucket.get(str(project_id))
             if isinstance(bucket, dict) else None)
    if isinstance(entry, dict) and entry.get("filename"):
        if (folder / safe_filename(entry["filename"])).is_file():
            return entry
    slug = str(slug or "").strip().lower()
    if slug and folder.is_dir():
        pattern = re.compile(
            r"^" + re.escape(slug) + r"(?:[-_]\d|\.(?:zip|jar)$)")
        try:
            children = sorted(folder.iterdir())
        except OSError:
            children = []
        for path in children:
            if (path.is_file()
                    and path.suffix.lower() in (".zip", ".jar")
                    and pattern.match(path.name.lower())):
                return {"filename": path.name, "version_id": "",
                        "version_number": "", "slug": slug}
    return {}


def instance_log_file(root: Path) -> Path:
    return instance_game_dir(root) / "logs" / "latest.log"


def read_instance(root: Path):
    try:
        data = json.loads((Path(root) / "instance.json").read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    if not isinstance(data, dict) or not data.get("version"):
        return None
    data["name"] = str(data.get("name") or Path(root).name)
    data["_root"] = Path(root)
    data["_slug"] = Path(root).name
    return data


def list_instances():
    found = []
    if not INSTANCES_DIR.is_dir():
        return found
    for entry in INSTANCES_DIR.iterdir():
        if not entry.is_dir():
            continue
        data = read_instance(entry)
        if data is not None:
            found.append(data)
    found.sort(key=lambda item: item["name"].lower())
    return found


def write_instance(root: Path, data: dict):
    payload = {key: value for key, value in data.items() if not key.startswith("_")}
    atomic_write_text(Path(root) / "instance.json",
                      json.dumps(payload, indent=2, ensure_ascii=False))


def create_instance(name: str, version_id: str, ram=None):
    """Make a new isolated profile folder; nothing is copied from .minecraft."""
    INSTANCES_DIR.mkdir(parents=True, exist_ok=True)
    taken = {entry.name.lower() for entry in INSTANCES_DIR.iterdir() if entry.is_dir()}
    slug = _instance_slug(name, taken)
    root = INSTANCES_DIR / slug
    root.mkdir(parents=True, exist_ok=True)
    instance_game_dir(root).mkdir(parents=True, exist_ok=True)
    data = {
        "name": name.strip() or slug,
        "version": version_id,
        "created": datetime.now().isoformat(timespec="seconds"),
    }
    if ram is not None:
        data["ram"] = int(ram)
    write_instance(root, data)
    data["_root"] = root
    data["_slug"] = slug
    return data


def delete_instance(root: Path):
    shutil.rmtree(Path(root), ignore_errors=True)


def instance_base_version(data: dict) -> str:
    return game_version_of(version_meta(str(data.get("version", ""))))


def instance_label(data: dict) -> str:
    name = data.get("name") or data.get("_slug", "")
    version = str(data.get("version", ""))
    return name if name == version else f"{name}  ·  {version}"


def profile_loader_version(version_id: str, loader_key: str,
                           base: str = "") -> str:
    """The loader build encoded in a profile id ("fabric-loader-0.16-1.21")."""
    vid = str(version_id or "")
    result = _native_call("instances_profile_loader_version", vid,
                          str(loader_key or ""), str(base or ""))
    if result is not None:
        return result
    if not vid:
        return ""
    if loader_key in ("fabric", "quilt"):
        match = re.match(
            r"(?:fabric|quilt)-loader-(.+?)(?:-" + re.escape(base) + r")?$",
            vid, re.IGNORECASE)
        return match.group(1) if match else ""
    if loader_key == "forge":
        match = re.search(r"-forge-(.+)$", vid, re.IGNORECASE)
        return match.group(1) if match else ""
    if loader_key == "neoforge":
        match = re.match(r"neoforge-(.+)$", vid, re.IGNORECASE)
        return match.group(1) if match else ""
    return ""


DUPLICATE_SKIP = {"saves", "backups", "logs", "crash-reports", "screenshots",
                  ".nexigit"}


def duplicate_instance(root: Path) -> dict:
    """Copy a profile's mods and configs into a new folder (no worlds/logs)."""
    source = Path(root)
    data = read_instance(source) or {}
    name = f'{data.get("name") or source.name} (copy)'
    INSTANCES_DIR.mkdir(parents=True, exist_ok=True)
    taken = {entry.name.lower() for entry in INSTANCES_DIR.iterdir()
             if entry.is_dir()}
    slug = _instance_slug(name, taken)
    target = INSTANCES_DIR / slug

    def ignore(directory, names):
        if Path(directory) == instance_game_dir(source):
            return {name for name in names if name.lower() in DUPLICATE_SKIP}
        return set()

    shutil.copytree(instance_game_dir(source), instance_game_dir(target),
                    ignore=ignore)
    for item in source.iterdir():
        if item.name in ("instance.json", "minecraft"):
            continue
        if item.name.lower() in DUPLICATE_SKIP:
            continue
        destination = target / item.name
        try:
            if item.is_dir():
                shutil.copytree(item, destination)
            else:
                shutil.copy2(item, destination)
        except OSError:
            pass
    payload = {key: value for key, value in data.items()
               if not key.startswith("_")}
    payload["name"] = name
    payload["created"] = datetime.now().isoformat(timespec="seconds")
    write_instance(target, payload)
    payload["_root"] = target
    payload["_slug"] = slug
    return payload


def backup_instance_worlds(root: Path) -> dict:
    """Zip the profile's saves folder into <instance>/backups/."""
    saves = instance_game_dir(root) / "saves"
    if not saves.is_dir():
        raise RuntimeError("This profile has no worlds to back up yet.")
    worlds = list(saves.iterdir())
    if not worlds:
        raise RuntimeError("This profile has no worlds to back up yet.")
    backups = Path(root) / "backups"
    backups.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    target = backups / f"worlds-{stamp}.zip"
    files = 0
    try:
        with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as archive:
            for path in saves.rglob("*"):
                if path.is_file():
                    archive.write(path, Path("saves") / path.relative_to(saves))
                    files += 1
    except BaseException:
        try:
            target.unlink()
        except OSError:
            pass
        raise
    return {"path": target, "worlds": len(worlds), "files": files}
