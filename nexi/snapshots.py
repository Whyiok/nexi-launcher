"""Build version control: snapshots, comparison, restore and folder sync.

A snapshot is a manifest of everything that defines a build - mods, configs,
resource packs, shader packs, datapacks, the launcher's own bookkeeping and
``instance.json`` - while the file contents live in a content-addressed store
inside the profile. Two snapshots that share a mod therefore store that jar
only once, the way a small local ``git`` repository would.

Worlds, screenshots, logs and crash reports are deliberately not tracked: a
build version should stay quick to save and restore even when a world is
several gigabytes.
"""

import hashlib
import json
import os
import re
import shutil
import uuid
from datetime import datetime
from pathlib import Path

from .logging_setup import log
from .util import atomic_write_text, safe_filename
try:  # Rust port lives in nexi_native.pyd; the Python code below is the fallback.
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



VCS_DIR_NAME = ".nexigit"
OBJECTS_DIR = "objects"
MANIFESTS_DIR = "manifests"
INDEX_FILE = "index.json"
CACHE_FILE = "cache.json"
MANIFEST_VERSION = 1

# Folders inside the game directory that are runtime data, not build content.
EXCLUDED_DIRS = {
    "saves", "screenshots", "logs", "crash-reports", "backups", "debug",
    ".mixin.out", "downloads", VCS_DIR_NAME,
}

# Bookkeeping files next to the game folder that the launcher writes itself.
STATE_FILES = ("installed_mods.json", "installed_packs.json")

# Fields that describe the current session rather than the build itself. A
# restore keeps them so playtime and a shared-build link survive a rollback.
RUNTIME_KEYS = ("created", "last_played", "playtime", "shared")

SNAPSHOT_ID_RE = re.compile(r"^[A-Za-z0-9._-]{1,120}$")


def _root(root) -> Path:
    return Path(root)


def _vcs_dir(root) -> Path:
    return _root(root) / VCS_DIR_NAME


def _objects_dir(root) -> Path:
    return _vcs_dir(root) / OBJECTS_DIR


def _manifests_dir(root) -> Path:
    return _vcs_dir(root) / MANIFESTS_DIR


def _index_path(root) -> Path:
    return _vcs_dir(root) / INDEX_FILE


def _cache_path(root) -> Path:
    return _vcs_dir(root) / CACHE_FILE


def _object_path(root, digest: str) -> Path:
    digest = str(digest or "")
    return _objects_dir(root) / digest[:2] / digest


def _manifest_path(root, snapshot_id: str) -> Path:
    return _manifests_dir(root) / f"{snapshot_id}.json"


def _read_json(path: Path, default):
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return default
    return data if isinstance(data, type(default)) else default


def _empty_index() -> dict:
    return {"version": MANIFEST_VERSION, "snapshots": [], "head": ""}


def read_index(root) -> dict:
    result = _native_call("snapshots_read_index", str(root))
    if result is not None:
        return _json.loads(result)
    data = _read_json(_index_path(root), {})
    if not isinstance(data, dict):
        data = {}
    snapshots = data.get("snapshots")
    if not isinstance(snapshots, list):
        snapshots = []
    clean = []
    for item in snapshots:
        if not isinstance(item, dict) or not item.get("id"):
            continue
        clean.append({
            "id": str(item["id"]),
            "message": str(item.get("message") or "Snapshot"),
            "created": str(item.get("created") or ""),
            "files": int(item.get("files") or 0),
            "bytes": int(item.get("bytes") or 0),
            "added": int(item.get("added") or 0),
            "modified": int(item.get("modified") or 0),
            "removed": int(item.get("removed") or 0),
            "parent": str(item.get("parent") or ""),
        })
    clean.sort(key=lambda item: item["created"], reverse=True)
    head = str(data.get("head") or "")
    if head and head not in {item["id"] for item in clean}:
        head = clean[0]["id"] if clean else ""
    return {"version": MANIFEST_VERSION, "snapshots": clean, "head": head}


def _write_index(root, index: dict) -> None:
    payload = {
        "version": MANIFEST_VERSION,
        "snapshots": index.get("snapshots") or [],
        "head": str(index.get("head") or ""),
    }
    if not atomic_write_text(_index_path(root),
                             json.dumps(payload, indent=2, ensure_ascii=False)):
        raise OSError("Could not write the version index.")


def read_manifest(root, snapshot_id: str):
    result = _native_call("snapshots_read_manifest", str(root),
                          str(snapshot_id or ""))
    if result is not None:
        return None if result == "None" else _json.loads(result)
    snapshot_id = str(snapshot_id or "")
    if not SNAPSHOT_ID_RE.match(snapshot_id):
        return None
    data = _read_json(_manifest_path(root, snapshot_id), {})
    if not isinstance(data, dict) or not isinstance(data.get("files"), dict):
        return None
    return data


def _hash_file(path: Path):
    digest = hashlib.sha256()
    size = 0
    with Path(path).open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
            size += len(chunk)
    return digest.hexdigest(), size


def _read_cache(root) -> dict:
    data = _read_json(_cache_path(root), {})
    if not isinstance(data, dict):
        return {}
    clean = {}
    for name, entry in data.items():
        if not isinstance(entry, dict):
            continue
        try:
            clean[str(name)] = {
                "s": int(entry.get("s") or 0),
                "m": int(entry.get("m") or 0),
                "h": str(entry.get("h") or ""),
            }
        except (TypeError, ValueError):
            continue
    return clean


def _write_cache(root, cache: dict) -> None:
    try:
        atomic_write_text(_cache_path(root),
                          json.dumps(cache, separators=(",", ":")))
    except OSError:
        pass


def iter_tracked(root):
    """Yield ``(relative path, absolute path)`` for every tracked file."""
    base = _root(root)
    game = base / "minecraft"
    if game.is_dir():
        for dirpath, dirnames, filenames in os.walk(game):
            dirnames[:] = sorted(
                (name for name in dirnames
                 if name.lower() not in EXCLUDED_DIRS
                 and not name.startswith(".nexi")), key=str.lower)
            for name in sorted(filenames, key=str.lower):
                # Temp files from a snapshot/restore in progress must never
                # look like build content.
                if name.endswith((".restore", ".part", ".tmp")):
                    continue
                path = Path(dirpath) / name
                try:
                    if path.is_symlink() or not path.is_file():
                        continue
                except OSError:
                    continue
                yield path.relative_to(base).as_posix(), path
    for name in STATE_FILES:
        path = base / name
        try:
            if path.is_file() and not path.is_symlink():
                yield name, path
        except OSError:
            continue


def collect_files(root, use_cache=True) -> dict:
    """relative path -> {"hash", "size"} for the current working tree."""
    result = _native_call("snapshots_collect_files", str(root),
                          bool(use_cache))
    if result is not None:
        return _json.loads(result)
    cache = _read_cache(root) if use_cache else {}
    files = {}
    changed_cache = not use_cache
    for relative, path in iter_tracked(root):
        try:
            stat = path.stat()
        except OSError:
            continue
        entry = cache.get(relative)
        if (isinstance(entry, dict) and entry.get("s") == stat.st_size
                and entry.get("m") == stat.st_mtime_ns and entry.get("h")):
            digest = entry["h"]
        else:
            try:
                digest, _size = _hash_file(path)
            except OSError as exc:
                log.warning("snapshot: cannot read %s: %s", path, exc)
                continue
            cache[relative] = {"s": stat.st_size, "m": stat.st_mtime_ns,
                               "h": digest}
            changed_cache = True
        files[relative] = {"hash": digest, "size": int(stat.st_size)}
    if changed_cache or not _cache_path(root).is_file():
        _write_cache(root, cache)
    return files


def _store_object(root, path: Path, digest: str) -> None:
    target = _object_path(root, digest)
    if target.is_file():
        return
    target.parent.mkdir(parents=True, exist_ok=True)
    temp = target.with_name(target.name + ".part")
    try:
        shutil.copyfile(path, temp)
        os.replace(temp, target)
    except OSError:
        try:
            temp.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def _copy_object(source_root, target_root, digest: str) -> bool:
    source = _object_path(source_root, digest)
    if not source.is_file():
        return False
    target = _object_path(target_root, digest)
    if target.is_file():
        return True
    target.parent.mkdir(parents=True, exist_ok=True)
    temp = target.with_name(target.name + ".part")
    try:
        shutil.copyfile(source, temp)
        os.replace(temp, target)
        return True
    except OSError:
        try:
            temp.unlink(missing_ok=True)
        except OSError:
            pass
        return False


def _profile_payload(root) -> dict:
    data = _read_json(_root(root) / "instance.json", {})
    if not isinstance(data, dict):
        return {}
    return {key: value for key, value in data.items()
            if not str(key).startswith("_")}


def _compare(current: dict, previous: dict) -> dict:
    previous = previous if isinstance(previous, dict) else {}
    added = [name for name in current if name not in previous]
    removed = [name for name in previous if name not in current]
    modified = [name for name in current
                if name in previous
                and current[name].get("hash") != previous[name].get("hash")]
    return {"added": len(added), "modified": len(modified),
            "removed": len(removed),
            "total": len(added) + len(modified) + len(removed),
            "names": {"added": added, "modified": modified,
                      "removed": removed}}


def _new_id() -> str:
    return (datetime.now().strftime("%Y%m%d-%H%M%S")
            + "-" + uuid.uuid4().hex[:6])


def create_snapshot(root, message: str = "") -> dict:
    """Store the working tree as a new snapshot and make it the head."""
    result = _native_call("snapshots_create_snapshot", str(root),
                          str(message or ""))
    if result is not None:
        return _json.loads(result)
    root = _root(root)
    index = read_index(root)
    previous = read_manifest(root, index["head"]) if index["head"] else None
    files = collect_files(root)
    stored = 0
    for relative, entry in files.items():
        path = root / relative
        try:
            _store_object(root, path, entry["hash"])
            stored += 1
        except OSError as exc:
            # A manifest that points at a file we could not store would fail
            # on restore, and dropping the file from the manifest would make
            # the restore delete it. Abort the snapshot instead.
            log.warning("snapshot: cannot store %s: %s", relative, exc)
            raise OSError(f"Could not store {relative}: {exc}") from exc
    comparison = _compare(files, previous.get("files") if previous else {})
    snapshot_id = _new_id()
    manifest = {
        "version": MANIFEST_VERSION,
        "id": snapshot_id,
        "parent": str(index["head"] or ""),
        "message": str(message or "").strip()[:120] or "Snapshot",
        "created": datetime.now().isoformat(timespec="seconds"),
        "files": files,
        "profile": _profile_payload(root),
        "added": comparison["added"],
        "modified": comparison["modified"],
        "removed": comparison["removed"],
    }
    _manifests_dir(root).mkdir(parents=True, exist_ok=True)
    if not atomic_write_text(_manifest_path(root, snapshot_id),
                             json.dumps(manifest, indent=2,
                                        ensure_ascii=False)):
        raise OSError("Could not write the version manifest.")
    entry = {
        "id": snapshot_id,
        "message": manifest["message"],
        "created": manifest["created"],
        "files": len(files),
        "bytes": sum(int(item.get("size") or 0) for item in files.values()),
        "added": comparison["added"],
        "modified": comparison["modified"],
        "removed": comparison["removed"],
        "parent": manifest["parent"],
    }
    index["snapshots"].insert(0, entry)
    index["head"] = snapshot_id
    _write_index(root, index)
    log.info("snapshot created: profile=%r id=%s files=%d stored=%d",
             root.name, snapshot_id, len(files), stored)
    return entry


def _diff_entries(current: dict, base_files: dict, limit: int = 300) -> dict:
    """Compare two ``relative path -> entry`` maps like a small git diff."""
    current = current if isinstance(current, dict) else {}
    base_files = base_files if isinstance(base_files, dict) else {}
    added = [name for name in current if name not in base_files]
    removed = [name for name in base_files if name not in current]
    modified = [name for name in current
                if name in base_files
                and current[name].get("hash") != base_files[name].get("hash")]
    rows = []
    for kind, names in (("added", added), ("modified", modified),
                        ("removed", removed)):
        for name in names:
            entry = current.get(name) or base_files.get(name) or {}
            rows.append({"kind": kind, "path": name,
                         "size": int(entry.get("size") or 0)})
    rows.sort(key=lambda row: row["path"].lower())
    return {
        "total": len(rows),
        "counts": {"added": len(added), "modified": len(modified),
                   "removed": len(removed)},
        "files": rows[:limit],
        "truncated": len(rows) > limit,
    }


def _changed_entries(root, base_files: dict, limit: int = 300):
    return _diff_entries(collect_files(root), base_files, limit=limit)


def status(root, base_id: str = "") -> dict:
    result = _native_call("snapshots_status", str(root), str(base_id or ""))
    if result is not None:
        return _json.loads(result)
    if not base_id:
        return {"total": 0, "counts": {"added": 0, "modified": 0,
                                       "removed": 0}, "files": [],
                "truncated": False}
    manifest = read_manifest(root, base_id)
    if not manifest:
        return {"total": 0, "counts": {"added": 0, "modified": 0,
                                       "removed": 0}, "files": [],
                "truncated": False}
    return _changed_entries(root, manifest.get("files") or {})


def diff_snapshots(root, base_id: str, target_id: str,
                   limit: int = 300) -> dict:
    """What changed between two saved versions (base -> target).

    Comparing the same version with itself is a valid, empty diff, just like
    ``git diff HEAD HEAD``. Missing manifests raise ``ValueError`` so the API
    can report which side could not be read.
    """
    result = _native_call("snapshots_diff_snapshots", str(root),
                          str(base_id or ""), str(target_id or ""),
                          int(limit))
    if result is not None:
        return _json.loads(result)
    base = read_manifest(root, base_id)
    if base is None:
        raise ValueError("The base version was not found.")
    target = read_manifest(root, target_id)
    if target is None:
        raise ValueError("The compared version was not found.")
    return _diff_entries(target.get("files") or {},
                         base.get("files") or {}, limit=limit)


def state(root, include_status: bool = True) -> dict:
    result = _native_call("snapshots_state", str(root),
                          bool(include_status))
    if result is not None:
        return _json.loads(result)
    index = read_index(root)
    payload = {
        "head": index["head"],
        "snapshots": index["snapshots"],
        "changes": {"total": 0, "counts": {"added": 0, "modified": 0,
                                           "removed": 0}, "files": [],
                    "truncated": False},
    }
    if include_status and index["head"]:
        payload["changes"] = status(root, index["head"])
    payload["has_snapshots"] = bool(index["snapshots"])
    return payload


def _restore_profile(root, saved) -> None:
    if not isinstance(saved, dict) or not saved:
        return
    path = _root(root) / "instance.json"
    current = _read_json(path, {})
    if not isinstance(current, dict):
        current = {}
    merged = {key: value for key, value in saved.items()
              if not str(key).startswith("_")}
    for key in RUNTIME_KEYS:
        if key in current:
            merged[key] = current[key]
    if not merged.get("version"):
        merged["version"] = current.get("version", "")
    if not merged.get("name"):
        merged["name"] = current.get("name") or _root(root).name
    if not atomic_write_text(path, json.dumps(merged, indent=2,
                                              ensure_ascii=False)):
        raise OSError("Could not restore the profile settings.")


def _clear_untracked(root, tracked: dict) -> int:
    """Remove files that are tracked now but absent from the snapshot."""
    base = _root(root)
    removed = 0
    game = base / "minecraft"
    if not game.is_dir():
        return 0
    folders = set()
    for dirpath, dirnames, filenames in os.walk(game):
        dirnames[:] = sorted(
            (name for name in dirnames
             if name.lower() not in EXCLUDED_DIRS
             and not name.startswith(".nexi")), key=str.lower)
        for name in filenames:
            path = Path(dirpath) / name
            relative = path.relative_to(base).as_posix()
            if relative in tracked:
                continue
            try:
                if path.is_symlink() or not path.is_file():
                    continue
                path.unlink()
                removed += 1
                folders.add(path.parent)
            except OSError as exc:
                log.warning("restore: cannot remove %s: %s", path, exc)
    for name in STATE_FILES:
        if name in tracked:
            continue
        path = base / name
        if path.is_file():
            try:
                path.unlink()
                removed += 1
            except OSError:
                pass
    # Empty directories left behind by removed files are noise; drop them from
    # the deepest level so parents can become empty in turn.
    for folder in sorted(folders, key=lambda item: len(item.parts),
                         reverse=True):
        current = folder
        while current != game and current != base:
            try:
                current.rmdir()
            except OSError:
                break
            current = current.parent
    return removed


def restore_snapshot(root, snapshot_id: str) -> dict:
    """Put the tracked files and profile settings back to a snapshot."""
    result = _native_call("snapshots_restore_snapshot", str(root),
                          str(snapshot_id or ""))
    if result is not None:
        return _json.loads(result)
    root = _root(root)
    manifest = read_manifest(root, snapshot_id)
    if manifest is None:
        raise ValueError("That version was not found.")
    files = manifest.get("files") or {}
    missing = [name for name, entry in files.items()
               if not _object_path(root, entry.get("hash", "")).is_file()]
    if missing:
        raise RuntimeError(
            "This version is incomplete: "
            f"{len(missing)} stored file(s) are missing.")

    removed = _clear_untracked(root, files)
    written = 0
    for relative, entry in files.items():
        target = root / relative
        digest = str(entry.get("hash") or "")
        try:
            if target.is_file():
                same, _size = _hash_file(target)
                if same == digest:
                    continue
        except OSError:
            pass
        source = _object_path(root, digest)
        if not source.is_file():
            raise RuntimeError(f"Stored file is missing: {relative}")
        target.parent.mkdir(parents=True, exist_ok=True)
        temp = target.with_name(target.name + ".restore")
        try:
            shutil.copyfile(source, temp)
            os.replace(temp, target)
            written += 1
        except OSError as exc:
            try:
                temp.unlink(missing_ok=True)
            except OSError:
                pass
            raise RuntimeError(f"Could not restore {relative}: {exc}") from exc

    _restore_profile(root, manifest.get("profile") or {})
    # Every file now matches the snapshot, so the stat cache is valid again;
    # mtimes changed for the restored files, so drop the cache to be safe.
    try:
        _cache_path(root).unlink(missing_ok=True)
    except OSError:
        pass

    index = read_index(root)
    index["head"] = str(snapshot_id)
    _write_index(root, index)
    log.info("snapshot restored: profile=%r id=%s written=%d removed=%d",
             root.name, snapshot_id, written, removed)
    return {"written": written, "removed": removed}


def _gc(root) -> int:
    referenced = set()
    folder = _manifests_dir(root)
    if folder.is_dir():
        for path in folder.glob("*.json"):
            manifest = _read_json(path, {})
            files = manifest.get("files") if isinstance(manifest, dict) else None
            if isinstance(files, dict):
                for entry in files.values():
                    if isinstance(entry, dict) and entry.get("hash"):
                        referenced.add(str(entry["hash"]))
    removed = 0
    objects = _objects_dir(root)
    if objects.is_dir():
        for path in objects.rglob("*"):
            if path.is_file() and path.name not in referenced:
                try:
                    path.unlink()
                    removed += 1
                except OSError:
                    pass
    # Drop empty object buckets.
    if objects.is_dir():
        for path in sorted(objects.rglob("*"), key=lambda item: len(item.parts),
                           reverse=True):
            if path.is_dir():
                try:
                    path.rmdir()
                except OSError:
                    pass
    return removed


def delete_snapshot(root, snapshot_id: str) -> dict:
    result = _native_call("snapshots_delete_snapshot", str(root),
                          str(snapshot_id or ""))
    if result is not None:
        return _json.loads(result)
    snapshot_id = str(snapshot_id or "")
    if not SNAPSHOT_ID_RE.match(snapshot_id):
        raise ValueError("Invalid version id.")
    index = read_index(root)
    remaining = [item for item in index["snapshots"]
                 if item["id"] != snapshot_id]
    if len(remaining) == len(index["snapshots"]):
        raise ValueError("That version was not found.")
    path = _manifest_path(root, snapshot_id)
    try:
        path.unlink(missing_ok=True)
    except OSError as exc:
        raise RuntimeError(f"Could not delete the version: {exc}") from exc
    index["snapshots"] = remaining
    if index["head"] == snapshot_id:
        index["head"] = remaining[0]["id"] if remaining else ""
    _write_index(root, index)
    _gc(root)
    log.info("snapshot deleted: profile=%r id=%s", _root(root).name, snapshot_id)
    return index


# ------------------------------------------------------------ folder sync

def _sync_folder(folder, slug: str) -> Path:
    return Path(folder) / "Nexi Builds" / safe_filename(str(slug or "build"))


def _copy_manifest(root, target_root, manifest: dict) -> bool:
    for entry in (manifest.get("files") or {}).values():
        if isinstance(entry, dict) and entry.get("hash"):
            if not _copy_object(root, target_root, str(entry["hash"])):
                return False
    return True


def push_to_folder(root, folder, slug: str = "") -> dict:
    result = _native_call("snapshots_push_to_folder", str(root),
                          str(folder), str(slug or ""))
    if result is not None:
        return _json.loads(result)
    source = _root(root)
    if not Path(folder).is_dir():
        raise ValueError("The sync folder is not available.")
    dest = _sync_folder(folder, slug or source.name)
    dest.mkdir(parents=True, exist_ok=True)
    local = read_index(source)
    remote = read_index(dest)
    merged = {item["id"]: item for item in remote["snapshots"]}
    uploaded = 0
    missing = 0
    for entry in local["snapshots"]:
        manifest = read_manifest(source, entry["id"])
        if not manifest:
            continue
        if not _copy_manifest(source, dest, manifest):
            missing += 1
            continue
        manifest_path = _manifest_path(dest, entry["id"])
        if not manifest_path.is_file():
            if not atomic_write_text(manifest_path,
                                     json.dumps(manifest, indent=2,
                                                ensure_ascii=False)):
                missing += 1
                continue
            uploaded += 1
        merged[entry["id"]] = entry
    snapshots = sorted(merged.values(), key=lambda item: item.get("created", ""),
                       reverse=True)
    head = local["head"] if local["head"] in merged else (
        snapshots[0]["id"] if snapshots else "")
    _write_index(dest, {"snapshots": snapshots, "head": head})
    return {"uploaded": uploaded, "snapshots": len(snapshots),
            "missing": missing, "path": str(dest)}


def pull_from_folder(root, folder, slug: str = "") -> dict:
    result = _native_call("snapshots_pull_from_folder", str(root),
                          str(folder), str(slug or ""))
    if result is not None:
        return _json.loads(result)
    target = _root(root)
    if not Path(folder).is_dir():
        raise ValueError("The sync folder is not available.")
    source = _sync_folder(folder, slug or target.name)
    if not source.is_dir():
        raise ValueError("No synced versions were found for this build.")
    remote = read_index(source)
    local = read_index(target)
    merged = {item["id"]: item for item in local["snapshots"]}
    imported = 0
    missing = 0
    for entry in remote["snapshots"]:
        manifest = read_manifest(source, entry["id"])
        if not manifest:
            continue
        if not _copy_manifest(source, target, manifest):
            missing += 1
            continue
        manifest_path = _manifest_path(target, entry["id"])
        if not manifest_path.is_file():
            if not atomic_write_text(manifest_path,
                                     json.dumps(manifest, indent=2,
                                                ensure_ascii=False)):
                missing += 1
                continue
            imported += 1
        merged[entry["id"]] = entry
    snapshots = sorted(merged.values(), key=lambda item: item.get("created", ""),
                       reverse=True)
    head = local["head"] if local["head"] in merged else (
        snapshots[0]["id"] if snapshots else "")
    _write_index(target, {"snapshots": snapshots, "head": head})
    return {"imported": imported, "snapshots": len(snapshots),
            "missing": missing, "path": str(source)}
