"""Third-party modpack archives (.zip / .mrpack)."""

import hashlib
import re
import shutil
import stat
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

from . import curseforge
from .config import LOADER_LABELS
from .java_runtime import java_executable
from .net import _download_many
from .util import InstallCancelled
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




MODPACK_GAME_DIRS = {"mods", "config", "saves", "resourcepacks", "shaderpacks",
                     "scripts", "kubejs", "defaultconfigs", "datapacks"}

# Security limits for ZIP extraction (protection against zip bombs)
MAX_EXTRACT_FILE_SIZE = 500 * 1024 * 1024  # 500 MB per file
MAX_EXTRACT_TOTAL_SIZE = 2 * 1024 * 1024 * 1024  # 2 GB per modpack
MAX_ARCHIVE_ENTRIES = 25_000


def _zip_member_target(base: Path, name: str):
    """Resolve an archive member inside base, or None for unsafe paths.

    Hardened against path traversal attacks: validates that the resolved path
    stays within base directory even with malicious names like '../../../etc'.
    """
    result = _native_call("modpacks_zip_member_target", str(base), str(name or ""))
    if result is not None:
        return Path(result) if result else None
    name = str(name or "").strip()
    # Normalize slashes before any other checks
    name = name.replace("\\", "/")
    # Reject empty, directory-only, absolute, or home-relative paths
    if not name or name.endswith("/") or name.startswith(("/", "~")):
        return None
    if re.match(r"^[A-Za-z]:", name):
        return None
    # Reject traversal components rather than silently rewriting them.
    raw_parts = name.split("/")
    if any(part == ".." for part in raw_parts):
        return None
    parts = [part for part in raw_parts if part and part != "."]
    if not parts:
        return None
    # Build target path and verify containment within base
    base_resolved = Path(base).resolve()
    target = base_resolved / Path(*parts)
    try:
        target.resolve().relative_to(base_resolved)
        return target
    except (OSError, ValueError):
        return None


def _zip_entry_is_link(info) -> bool:
    """Check if ZIP entry is a symbolic or hard link (Unix external_attr)."""
    # Extract Unix file mode from external_attr (high 16 bits)
    mode = (info.external_attr >> 16) & 0o170000
    return stat.S_ISLNK(mode)


def _zip_plan(archive, prefix, strip_top=False, log=None):
    """Return ``[(info, relative)]`` for the members that get extracted.

    Shared by extraction and modpack scanning so the relative paths shown
    during import match the paths written to the profile.
    """
    prefix = str(prefix or "").strip("/")
    prefix = prefix + "/" if prefix else ""
    entries = []
    members = archive.infolist()
    if len(members) > MAX_ARCHIVE_ENTRIES:
        raise RuntimeError(
            f"Modpack archive has too many entries ({len(members)}); "
            f"maximum allowed: {MAX_ARCHIVE_ENTRIES}.")
    for info in members:
        if info.is_dir() or _zip_entry_is_link(info):
            continue
        name = info.filename.replace("\\", "/")
        if prefix and not name.startswith(prefix):
            continue
        # Check individual file size limit (compressed vs uncompressed ratio check)
        if info.file_size > MAX_EXTRACT_FILE_SIZE:
            if log is not None:
                log(f"SKIP oversized file: {info.filename} "
                    f"({info.file_size / (1024**2):.1f} MB)")
            continue
        entries.append((info, name[len(prefix):]))
    if not entries:
        return []

    declared_total = sum(info.file_size for info, _relative in entries)
    if declared_total > MAX_EXTRACT_TOTAL_SIZE:
        raise RuntimeError(
            "Modpack extraction stopped: declared unpacked size exceeds "
            f"{MAX_EXTRACT_TOTAL_SIZE / (1024**3):.1f} GB.")

    strip = ""
    if strip_top and not prefix:
        tops = {relative.split("/")[0] for _info, relative in entries}
        if len(tops) == 1:
            top = next(iter(tops))
            inside = [relative for _info, relative in entries
                      if "/" in relative]
            seconds = {relative.split("/", 1)[1].split("/")[0]
                       for relative in inside}
            if len(inside) == len(entries) and top.lower() not in MODPACK_GAME_DIRS \
                    and seconds & MODPACK_GAME_DIRS:
                strip = top + "/"

    if not strip:
        return entries
    return [(info, relative[len(strip):])
            for info, relative in entries if relative.startswith(strip)]


def _extract_zip(archive, base: Path, prefix: str, log,
                 cancel=None, strip_top=False, selected=None) -> int:
    """Extract members under prefix into base; returns the file count.

    Protected against zip bombs: checks file sizes and enforces total size limit.
    ``selected`` optionally limits extraction to those relative paths.
    """
    entries = _zip_plan(archive, prefix, strip_top, log)
    if selected is not None:
        entries = [(info, relative) for info, relative in entries
                   if relative in selected]
    if not entries:
        return 0

    count = 0
    total_extracted = 0
    for info, relative in entries:
        if cancel is not None and cancel.is_set():
            raise InstallCancelled()
        target = _zip_member_target(base, relative)
        if target is None:
            log(f"SKIP unsafe archive path: {info.filename}")
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        file_extracted = 0
        try:
            with archive.open(info) as source, target.open("wb") as handle:
                while True:
                    chunk = source.read(256 * 1024)
                    if not chunk:
                        break
                    next_file_size = file_extracted + len(chunk)
                    next_total_size = total_extracted + len(chunk)
                    if next_file_size > MAX_EXTRACT_FILE_SIZE:
                        raise RuntimeError(
                            "Archive entry exceeded the "
                            f"{MAX_EXTRACT_FILE_SIZE / (1024**2):.0f} MB "
                            "extraction limit: "
                            f"{info.filename}")
                    if next_total_size > MAX_EXTRACT_TOTAL_SIZE:
                        raise RuntimeError(
                            "Modpack extraction stopped: total unpacked size "
                            f"exceeds {MAX_EXTRACT_TOTAL_SIZE / (1024**3):.1f} GB.")
                    handle.write(chunk)
                    file_extracted = next_file_size
                    total_extracted = next_total_size
            if file_extracted != info.file_size:
                raise RuntimeError(
                    f"Archive entry size mismatch: {info.filename}")
        except BaseException:
            target.unlink(missing_ok=True)
            raise
        count += 1
    return count


def _modpack_loader(dependencies: dict):
    """(loader_key, loader_version) named in a modpack index, if any."""
    result = _native_call("modpacks_modpack_loader", json.dumps(dependencies or {}))
    if result is not None:
        return str(result[0]), str(result[1])
    dependencies = dependencies or {}
    for key, loader in (("fabric-loader", "fabric"), ("quilt-loader", "quilt"),
                        ("forge", "forge"), ("neoforge", "neoforge")):
        value = dependencies.get(key)
        if value:
            return loader, str(value)
    return "", ""


def _curseforge_loader(manifest: dict):
    result = _native_call("modpacks_curseforge_loader", json.dumps(manifest or {}))
    if result is not None:
        return str(result[0]), str(result[1])
    minecraft = (manifest or {}).get("minecraft") or {}
    loaders = minecraft.get("modLoaders") or []
    ordered = sorted(loaders, key=lambda item: not item.get("primary"))
    for item in ordered:
        loader_id = str(item.get("id") or "")
        key, _, value = loader_id.partition("-")
        key = key.lower()
        if key in LOADER_LABELS and value:
            return key, value
    return "", ""


def _file_digest(path: Path, algorithm: str) -> str:
    digest = hashlib.new(algorithm)
    with Path(path).open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _hash_verifier(hashes, label=""):
    """Build a checksum check for a Modrinth file entry, or None.

    ``hashes`` maps algorithms to hex digests; the strongest one that looks
    valid is used, so packs published with either sha1 or sha512 both work.
    """
    if not isinstance(hashes, dict):
        return None
    for algorithm, length in (("sha512", 128), ("sha256", 64),
                              ("sha1", 40), ("md5", 32)):
        expected = str(hashes.get(algorithm) or "").strip().lower()
        if len(expected) != length:
            continue

        def verify(path, expected=expected, algorithm=algorithm,
                   label=label):
            actual = _file_digest(Path(path), algorithm)
            if actual != expected:
                raise ValueError(
                    "The downloaded file does not match the modpack "
                    f"checksum: {label or Path(path).name}")

        return verify
    return None


def _download_modpack_files(files, game_dir: Path, log, progress,
                            cancel, selected=None) -> int:
    jobs = []
    for item in files or []:
        env = item.get("env") or {}
        if str(env.get("client", "")).lower() == "unsupported":
            continue
        urls = item.get("downloads") or []
        if not urls:
            continue
        path_value = str(item.get("path") or "").replace("\\", "/")
        if selected is not None and path_value not in selected:
            continue
        target = _zip_member_target(game_dir, str(item.get("path") or ""))
        if target is None:
            log(f"SKIP unsafe modpack path: {item.get('path')}")
            continue
        verify = _hash_verifier(item.get("hashes"), str(item.get("path")))
        jobs.append((urls[0], target, item.get("fileSize"), verify))
    _download_many(jobs, log, progress, cancel)
    return len(jobs)


def _download_curseforge_manifest(files, game_dir: Path, log, progress,
                                  cancel, selected=None) -> int:
    """Resolve manifest projectID/fileID pairs and download the files."""
    entries = []
    seen = set()
    for item in files or []:
        if not isinstance(item, dict) or item.get("required") is False:
            continue
        project = str(item.get("projectID") or "").strip()
        file_id = str(item.get("fileID") or "").strip()
        if not project or not file_id or (project, file_id) in seen:
            continue
        if selected is not None and f"cf:{project}:{file_id}" not in selected:
            continue
        seen.add((project, file_id))
        entries.append((project, file_id))
    if not entries:
        return 0
    log(f"Resolving {len(entries)} CurseForge files…")
    mods_dir = Path(game_dir) / "mods"
    workers = 8 if curseforge.has_api_key() else 3
    jobs = []
    with ThreadPoolExecutor(
            max_workers=min(workers, len(entries))) as pool:
        futures = {
            pool.submit(curseforge.resolve_manifest_file, project, file_id):
            (project, file_id)
            for project, file_id in entries
        }
        for done, future in enumerate(as_completed(futures), 1):
            if cancel is not None and cancel.is_set():
                raise InstallCancelled()
            project, file_id = futures[future]
            try:
                info = future.result()
            except Exception as exc:
                info = None
                log(f"SKIP CurseForge file {project}/{file_id}: {exc}")
            if not info:
                log(f"WARNING: CurseForge file {project}/{file_id} "
                    "could not be resolved.")
            else:
                target = _zip_member_target(
                    mods_dir, str(info.get("filename") or ""))
                if target is None:
                    log(f"SKIP unsafe CurseForge file name: "
                        f"{info.get('filename')}")
                else:
                    jobs.append((info["url"], target, info.get("filesize")))
            if progress and (done == len(entries) or done % 10 == 0):
                progress(done, len(entries))
    _download_many(jobs, log, progress, cancel)
    return len(jobs)


def java_available(version_data: dict) -> bool:
    exe = java_executable(version_data)
    if exe in ("java", "javaw"):
        which_ok = shutil.which("java") is not None or shutil.which("javaw") is not None
        result = _native_call("modpacks_java_available", str(exe), False, which_ok)
        if result is not None:
            return bool(result)
        return which_ok
    return Path(exe).is_file()
