"""Check GitHub for a newer release and replace the running launcher.

The updater deliberately downloads only the release executable published in
the official repository and verifies the SHA-256 digest GitHub returns for
that asset. The swap itself is done by the *downloaded* build: it is started
with ``--nexi-finish-update`` (or ``--nexi-apply-dir`` for the installed
folder build), waits for this process to exit and only then replaces the
files, so no batch file or shell is involved. User data in
``%APPDATA%\\nexi-launcher`` is never touched.
"""

from __future__ import annotations

import ctypes
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import zipfile
from pathlib import Path

from .logging_setup import log
from .net import open_url
from .util import InstallCancelled
from .version import VERSION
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



RELEASE_REPO = "Whyiok/nexi-launcher"
LATEST_RELEASE_API = (
    f"https://api.github.com/repos/{RELEASE_REPO}/releases/latest")
ASSET_NAME = "NEXI-Portable.exe"
ASSET_NAMES = ("NEXI-Portable.exe", "Nexi-Portable.exe")
# Installed folder builds update from the zipped folder asset instead of the
# single-file executable. The Tauri build ships ``NexiLauncher.zip`` while
# older pywebview releases used ``NEXILauncher.zip``; asset names are matched
# case-insensitively.
DIR_ASSET_NAME = "NexiLauncher.zip"
DIR_ASSET_NAMES = ("NexiLauncher.zip", "NEXILauncher.zip")
EXE_NAME = "NEXILauncher.exe"
TAURI_EXE_NAME = "nexi-launcher.exe"
# Top-level entries of the Tauri folder build (``NexiLauncher.zip``).
TAURI_ENTRIES = (
    TAURI_EXE_NAME, "WebView2Loader.dll", "backend", "nexi", "webui",
    "builtin_plugins", "assets", "LICENSE",
)
USER_AGENT = f"NexiLauncher/{VERSION}"

CREATE_NO_WINDOW = 0x08000000
DETACHED_PROCESS = 0x00000008

# Internal command line used when the downloaded build performs the swap.
HELPER_FLAG = "--nexi-finish-update"
DIR_HELPER_FLAG = "--nexi-apply-dir"
HELPER_FLAGS = (HELPER_FLAG, DIR_HELPER_FLAG)
# Internal command line used by the launcher to reopen itself.
RESTART_FLAG = "--nexi-restart"


def launcher_exe() -> Path:
    """The launcher executable being updated (the Tauri shell under Tauri)."""
    shell = os.environ.get("NEXI_TAURI_EXE", "").strip()
    if shell and Path(shell).is_file():
        return Path(shell).resolve()
    return Path(sys.executable).resolve()


def _install_kind() -> str:
    try:
        exe = launcher_exe()
    except OSError:
        return "portable"
    if exe.name.lower() == TAURI_EXE_NAME:
        return "tauri"
    if (exe.parent / "_internal").is_dir():
        return "folder"
    return "portable"


def is_onedir() -> bool:
    """True when this process runs from an installed folder build."""
    return _install_kind() != "portable"


def expected_asset_names() -> tuple:
    """Release assets this build can install, most preferred first."""
    names = ASSET_NAMES if _install_kind() == "portable" else ()
    # A portable build falls back to the folder archive when the release has
    # no portable executable.
    return tuple(names) + DIR_ASSET_NAMES


# PyInstaller one-file builds tell child processes where their extraction
# folder is. A launcher started from a frozen parent would therefore inherit
# the *old* ``%TEMP%\\_MEI...`` path, which is deleted when that parent exits,
# and fail with "Failed to load Python DLL ...\\_MEI...\\python314.dll". These
# variables are removed before starting another build so it unpacks itself.
_PYI_ENV_VARS = ("_PYI_APPLICATION_HOME_DIR", "_PYI_PARENT_PROCESS_LEVEL",
                 "_PYI_SPLASH_IPC", "_PYI_ARCHIVE_FILE", "_MEIPASS2")


def child_environment() -> dict:
    env = dict(os.environ)
    for name in _PYI_ENV_VARS:
        env.pop(name, None)
    env["PYINSTALLER_RESET_ENVIRONMENT"] = "1"
    return env


class UpdateError(Exception):
    """A problem the update card can show to the user."""


def version_tuple(value: str) -> tuple:
    """``v1.5.0`` -> ``(1, 5, 0)``; non-numeric parts are ignored."""
    result = _native_call("extras_update_version_tuple", str(value or ""))
    if result is not None:
        return tuple(int(part) for part in result)
    match = re.match(r"^\s*[vV]?(\d+(?:\.\d+)*)", str(value or ""))
    if not match:
        return ()
    return tuple(int(part) for part in match.group(1).split("."))


def is_newer(candidate: str, current: str = VERSION) -> bool:
    result = _native_call("extras_update_is_newer", str(candidate or ""), str(current or ""))
    if result is not None:
        return bool(result)
    newer = version_tuple(candidate)
    if not newer:
        return False
    older = version_tuple(current)
    width = max(len(newer), len(older))
    newer += (0,) * (width - len(newer))
    older += (0,) * (width - len(older))
    return newer > older


def _request_json(url: str, timeout: float = 25) -> dict:
    request = urllib.request.Request(url, headers={
        "Accept": "application/vnd.github+json",
        "User-Agent": USER_AGENT,
    })
    try:
        with open_url(request, timeout=timeout) as response:
            body = response.read(4 * 1024 * 1024)
    except urllib.error.HTTPError as exc:
        if exc.code == 404:
            raise UpdateError(
                "No published release was found in the repository.") from exc
        raise UpdateError(f"GitHub answered with HTTP {exc.code}.") from exc
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        raise UpdateError(f"GitHub could not be reached: {exc}") from exc
    try:
        data = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, ValueError) as exc:
        raise UpdateError("GitHub returned an unreadable release list.") from exc
    if not isinstance(data, dict):
        raise UpdateError("GitHub returned an unexpected release list.")
    return data


def check_latest(current: str = VERSION) -> dict:
    """Describe the latest release and whether it is newer than *current*."""
    data = _request_json(LATEST_RELEASE_API)
    tag = str(data.get("tag_name") or data.get("name") or "").strip()
    version = tag.lstrip("vV").strip()
    if not version:
        raise UpdateError("The latest release has no version tag.")
    available = is_newer(version, current)
    names = expected_asset_names()
    assets = [item for item in data.get("assets") or []
              if isinstance(item, dict)]
    asset = None
    for name in names:
        for item in assets:
            if str(item.get("name") or "").lower() == name.lower():
                asset = item
                break
        if asset is not None:
            break
    if available and asset is None:
        raise UpdateError("The latest release does not include a launcher "
                          f"build ({', '.join(names)}).")
    asset_name = ""
    url = ""
    size = 0
    digest = ""
    if asset is not None:
        asset_name = str(asset.get("name") or "")
        url = str(asset.get("browser_download_url") or "")
        try:
            size = int(asset.get("size") or 0)
        except (TypeError, ValueError):
            size = 0
        digest = str(asset.get("digest") or "")
        if not url:
            raise UpdateError("The update asset has no download address.")
    notes = str(data.get("body") or "").strip()
    if len(notes) > 4000:
        notes = notes[:3997] + "…"
    return {
        "current": current,
        "latest": version,
        "available": available,
        "asset": asset_name,
        "url": url,
        "size": size,
        "digest": digest,
        "notes": notes,
        "published": str(data.get("published_at") or ""),
    }


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def verify_asset(path: Path, digest: str) -> None:
    """Refuse an update that has no usable SHA-256 from the release.

    GitHub publishes a ``sha256:`` digest for every release asset. Failing
    closed means a truncated, swapped or MITM'd download is never run, even if
    the release metadata was incomplete.
    """
    expected = str(digest or "").strip().lower()
    if expected.startswith("sha256:"):
        expected = expected[7:]
    if not re.fullmatch(r"[0-9a-f]{64}", expected):
        path.unlink(missing_ok=True)
        raise UpdateError(
            "The release does not publish a SHA-256 checksum for the "
            "download, so it was not installed.")
    actual = _sha256(path)
    if actual != expected:
        path.unlink(missing_ok=True)
        raise UpdateError("The downloaded update failed the integrity check.")


def download_update(info: dict, on_progress=None, cancel=None) -> Path:
    """Download the release asset into a private temporary folder."""
    if cancel is not None and cancel.is_set():
        raise InstallCancelled()
    version = str(info.get("latest") or "").strip() or "latest"
    url = str(info.get("url") or "").strip()
    if not url:
        raise UpdateError("The update has no download address.")
    asset = str(info.get("asset") or "").lower()
    url_path = url.split("?", 1)[0].split("#", 1)[0].lower()
    suffix = ".zip" if asset.endswith(".zip") or url_path.endswith(".zip") else ".exe"
    folder = Path(tempfile.gettempdir()) / "NexiLauncherUpdate"
    folder.mkdir(parents=True, exist_ok=True)
    target = folder / f"nexi-{version}{suffix}"
    try:
        size = int(info.get("size") or 0)
    except (TypeError, ValueError):
        size = 0
    if not (target.is_file() and size and target.stat().st_size == size):
        from .net import download_file

        download_file(url, target, size=size or None, cancel=cancel,
                      timeout=180, on_progress=on_progress)
    verify_asset(target, str(info.get("digest") or ""))
    if target.stat().st_size < 1024 * 1024:
        target.unlink(missing_ok=True)
        raise UpdateError("The downloaded update is too small.")
    log.info("update: downloaded %s (%d bytes)", target.name,
             target.stat().st_size)
    return target


def _writable(folder: Path) -> bool:
    probe = folder / f".nexi-update-probe-{os.getpid()}"
    try:
        probe.write_bytes(b"probe")
        probe.unlink()
        return True
    except OSError:
        return False


def can_replace_running_exe() -> tuple:
    if not getattr(sys, "frozen", False):
        return False, "Updates are only available in the built launcher."
    target = Path(sys.executable).resolve()
    if not target.is_file():
        return False, f"The launcher executable was not found at {target}."
    if not _writable(target.parent):
        return False, (f"The launcher folder is not writable: {target.parent}. "
                       "Run the installer to update instead.")
    return True, ""


def _extract_update(archive: Path) -> Path:
    """Unpack the folder build into a fresh temp directory."""
    folder = archive.parent / f"app-{archive.stem}"
    if folder.exists():
        shutil.rmtree(folder, ignore_errors=True)
    folder.mkdir(parents=True, exist_ok=True)
    root = folder.resolve()
    try:
        with zipfile.ZipFile(archive) as bundle:
            for info in bundle.infolist():
                name = info.filename.replace("\\", "/")
                if not name or name.endswith("/"):
                    continue
                parts = Path(name).parts
                if name.startswith("/") or ".." in parts:
                    raise UpdateError(
                        "The downloaded update contains unsafe paths.")
                destination = (root / name).resolve()
                if os.path.commonpath([str(destination), str(root)]) != str(root):
                    raise UpdateError(
                        "The downloaded update contains unsafe paths.")
                destination.parent.mkdir(parents=True, exist_ok=True)
                with bundle.open(info) as source, open(destination, "wb") as out:
                    shutil.copyfileobj(source, out)
    except (zipfile.BadZipFile, OSError) as exc:
        shutil.rmtree(folder, ignore_errors=True)
        raise UpdateError(f"The downloaded update is not a valid archive: "
                          f"{exc}") from exc
    if not (root / TAURI_EXE_NAME).is_file() and not (
            (root / EXE_NAME).is_file() and (root / "_internal").is_dir()):
        shutil.rmtree(folder, ignore_errors=True)
        raise UpdateError("The downloaded archive does not contain the "
                          "launcher.")
    return root


def _zip_launcher(root: Path) -> Path:
    if (root / TAURI_EXE_NAME).is_file():
        return root / TAURI_EXE_NAME
    if (root / EXE_NAME).is_file():
        return root / EXE_NAME
    raise UpdateError("The downloaded update is incomplete.")


def apply_update(downloaded: Path) -> None:
    """Start the downloaded build, which swaps the files once we exit."""
    ok, reason = can_replace_running_exe()
    if not ok:
        raise UpdateError(reason)
    target = launcher_exe()
    downloaded = Path(downloaded).resolve()
    if not downloaded.is_file():
        raise UpdateError("The downloaded update is missing.")
    if downloaded.suffix.lower() == ".zip":
        # The new folder build lives in a temp directory of its own; it copies
        # itself over the installation after the old process is gone.
        exe = _zip_launcher(_extract_update(downloaded))
        argv = [str(exe), DIR_HELPER_FLAG, str(target.parent),
                str(os.getpid())]
    else:
        argv = [str(downloaded), HELPER_FLAG, str(target), str(os.getpid())]
    try:
        subprocess.Popen(argv, creationflags=CREATE_NO_WINDOW
                         | DETACHED_PROCESS, close_fds=True,
                         env=child_environment())
    except OSError as exc:
        raise UpdateError(f"Could not start the updater: {exc}") from exc
    log.info("update: replacement of %s scheduled", target)


# ------------------------------------------------------------ update helper
#
# These functions run inside the newly downloaded build. They wait for the old
# launcher to exit, replace the files and start the result. Keeping the work in
# the new executable avoids the self-replacing batch file that antivirus
# sandboxes read as dropper behaviour.

def parse_helper_args(argv) -> tuple | None:
    """``[flag, target, pid]`` -> ``(flag, target, pid)`` or None."""
    if len(argv) != 3 or argv[0] not in HELPER_FLAGS:
        return None
    try:
        pid = int(argv[2])
    except (TypeError, ValueError):
        return None
    if pid <= 0:
        return None
    target = str(argv[1] or "").strip()
    if not target or not os.path.isabs(target):
        return None
    return argv[0], target, pid


_KERNEL32 = None


def _kernel32():
    """kernel32 with 64-bit-safe prototypes for the process helpers."""
    global _KERNEL32
    if _KERNEL32 is not None:
        return _KERNEL32
    from ctypes import wintypes

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL,
                                     wintypes.DWORD]
    kernel32.WaitForSingleObject.restype = wintypes.DWORD
    kernel32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    _KERNEL32 = kernel32
    return kernel32


def _pid_alive(pid: int) -> bool:
    kernel32 = _kernel32()
    synchronize = 0x00100000
    handle = kernel32.OpenProcess(synchronize, False, pid)
    if not handle:
        return False
    try:
        return kernel32.WaitForSingleObject(handle, 0) == 0x102
    finally:
        kernel32.CloseHandle(handle)


def _wait_for_exit(pid: int, timeout: float = 180.0) -> bool:
    deadline = time.monotonic() + timeout
    while _pid_alive(pid):
        if time.monotonic() >= deadline:
            return False
        time.sleep(0.25)
    return True


def _replace_exe(target: Path) -> None:
    source = Path(sys.executable).resolve()
    if target.suffix.lower() != ".exe":
        raise UpdateError("The update target is not an executable.")
    target.parent.mkdir(parents=True, exist_ok=True)
    staged = target.with_name(target.name + ".new")
    deadline = time.monotonic() + 120
    while True:
        try:
            shutil.copyfile(source, staged)
        except OSError:
            if time.monotonic() >= deadline:
                raise
            time.sleep(0.5)
            continue
        break
    while True:
        try:
            os.replace(staged, target)
            return
        except OSError as exc:
            if time.monotonic() >= deadline:
                staged.unlink(missing_ok=True)
                raise UpdateError(f"Could not replace {target}: {exc}") from exc
            time.sleep(0.5)


UPDATE_BACKUP_NAME = ".update-backup"
UPDATE_MARKER = ".update-incomplete"


def _copy_tree_retry(source: Path, destination: Path,
                     timeout: float) -> None:
    deadline = time.monotonic() + timeout
    while True:
        try:
            shutil.copytree(source, destination, dirs_exist_ok=True)
            return
        except OSError as exc:
            if time.monotonic() >= deadline:
                raise UpdateError(
                    f"Could not replace {destination}: {exc}") from exc
            time.sleep(0.5)


def _copy_file_retry(source: Path, destination: Path,
                     timeout: float) -> None:
    deadline = time.monotonic() + timeout
    while True:
        try:
            shutil.copyfile(source, destination)
            return
        except OSError as exc:
            if time.monotonic() >= deadline:
                raise UpdateError(
                    f"Could not replace {destination}: {exc}") from exc
            time.sleep(0.5)


def _rollback_dir(target: Path, backup: Path) -> bool:
    """Put the program files saved in ``backup`` back into the install.

    Only ``NEXILauncher.exe`` and ``_internal`` are touched, so portable data
    (``target/data``) is never lost when an update fails halfway.
    """
    ok = True
    saved_internal = backup / "_internal"
    if saved_internal.is_dir():
        internal = target / "_internal"
        try:
            shutil.rmtree(internal, ignore_errors=True)
            os.replace(saved_internal, internal)
        except OSError:
            try:
                _copy_tree_retry(saved_internal, internal, 120)
            except Exception:
                ok = False
                log.exception("update helper: could not restore _internal")
    saved_exe = backup / EXE_NAME
    if saved_exe.is_file():
        try:
            shutil.copyfile(saved_exe, target / EXE_NAME)
        except OSError:
            ok = False
            log.exception("update helper: could not restore the executable")
    if ok:
        log.info("update helper: rolled back to the previous build")
    return ok


def _restore_saved_entry(saved: Path, destination: Path) -> None:
    try:
        if destination.is_dir():
            shutil.rmtree(destination, ignore_errors=True)
        else:
            destination.unlink(missing_ok=True)
        destination.parent.mkdir(parents=True, exist_ok=True)
        os.replace(saved, destination)
    except OSError:
        if saved.is_dir():
            _copy_tree_retry(saved, destination, 120)
        else:
            shutil.copyfile(saved, destination)


def _restore_backup_entries(target: Path, backup: Path) -> bool:
    ok = True
    for name in TAURI_ENTRIES:
        saved = backup / name
        if not saved.exists():
            continue
        try:
            _restore_saved_entry(saved, target / name)
        except Exception:
            ok = False
            log.exception("update helper: could not restore %s", name)
    return ok


def _rollback_tauri_dir(target: Path, backup: Path, source: Path) -> bool:
    ok = True
    for name in TAURI_ENTRIES:
        saved = backup / name
        destination = target / name
        if saved.exists():
            try:
                _restore_saved_entry(saved, destination)
            except Exception:
                ok = False
                log.exception("update helper: could not restore %s", name)
        elif (source / name).exists():
            if destination.is_dir():
                shutil.rmtree(destination, ignore_errors=True)
            else:
                destination.unlink(missing_ok=True)
    if ok:
        log.info("update helper: rolled back to the previous build")
    return ok


def _replace_tauri_dir(source: Path, target: Path) -> None:
    if not (source / TAURI_EXE_NAME).is_file():
        raise UpdateError("The downloaded update is incomplete.")
    resolved = target.resolve()
    if source == resolved:
        raise UpdateError("The update source and target are the same folder.")
    if (resolved / ".git").exists() or (resolved / "Cargo.toml").is_file():
        raise UpdateError("This launcher runs from a source checkout; "
                          "run the built copy to update.")
    target.mkdir(parents=True, exist_ok=True)
    backup = target / UPDATE_BACKUP_NAME
    if backup.is_dir():
        if (backup / UPDATE_MARKER).is_file():
            _rollback_tauri_dir(target, backup, source)
        shutil.rmtree(backup, ignore_errors=True)
    backup.mkdir(parents=True, exist_ok=True)
    (backup / UPDATE_MARKER).write_text("update in progress", encoding="utf-8")
    for name in TAURI_ENTRIES:
        existing = target / name
        if not existing.exists():
            continue
        try:
            try:
                os.replace(existing, backup / name)
            except OSError:
                if existing.is_dir():
                    _copy_tree_retry(existing, backup / name, 120)
                    shutil.rmtree(existing)
                else:
                    shutil.copyfile(existing, backup / name)
        except Exception as exc:
            _restore_backup_entries(target, backup)
            shutil.rmtree(backup, ignore_errors=True)
            raise UpdateError(
                f"Could not back up the current build: {exc}") from exc
    staged_exe = target / (TAURI_EXE_NAME + ".new")
    try:
        for name in TAURI_ENTRIES:
            origin = source / name
            if not origin.exists():
                continue
            if name == TAURI_EXE_NAME:
                shutil.copyfile(origin, staged_exe)
                deadline = time.monotonic() + 120
                while True:
                    try:
                        os.replace(staged_exe, target / TAURI_EXE_NAME)
                        break
                    except OSError as exc:
                        if time.monotonic() >= deadline:
                            raise UpdateError(
                                f"Could not replace "
                                f"{target / TAURI_EXE_NAME}: {exc}") from exc
                        time.sleep(0.5)
            elif origin.is_dir():
                _copy_tree_retry(origin, target / name, 180)
            else:
                _copy_file_retry(origin, target / name, 120)
    except Exception:
        staged_exe.unlink(missing_ok=True)
        if _rollback_tauri_dir(target, backup, source):
            shutil.rmtree(backup, ignore_errors=True)
        raise
    shutil.rmtree(backup, ignore_errors=True)


def _replace_dir(target: Path) -> None:
    source = Path(sys.executable).resolve().parent
    if not ((source / TAURI_EXE_NAME).is_file() or (
            (source / "_internal").is_dir()
            and (source / EXE_NAME).is_file())):
        raise UpdateError("The downloaded update is incomplete.")
    if (source / TAURI_EXE_NAME).is_file():
        _replace_tauri_dir(source, target)
        return
    if source == target.resolve():
        raise UpdateError("The update source and target are the same folder.")
    target.mkdir(parents=True, exist_ok=True)

    backup = target / UPDATE_BACKUP_NAME
    if backup.is_dir():
        # A marker means the previous run stopped between "old build saved"
        # and "new build installed"; put the old build back before retrying.
        if (backup / UPDATE_MARKER).is_file():
            _rollback_dir(target, backup)
        shutil.rmtree(backup, ignore_errors=True)

    staged_exe = target / (EXE_NAME + ".new")
    try:
        shutil.copyfile(source / EXE_NAME, staged_exe)
    except OSError as exc:
        staged_exe.unlink(missing_ok=True)
        raise UpdateError(f"Could not stage the new launcher: {exc}") from exc

    saved = False
    if (target / "_internal").is_dir():
        backup.mkdir(parents=True, exist_ok=True)
        (backup / UPDATE_MARKER).write_text("update in progress",
                                            encoding="utf-8")
        try:
            os.replace(target / "_internal", backup / "_internal")
            saved = True
        except OSError:
            try:
                _copy_tree_retry(target / "_internal",
                                 backup / "_internal", 60)
                shutil.rmtree(target / "_internal", ignore_errors=True)
                saved = True
            except Exception:
                staged_exe.unlink(missing_ok=True)
                shutil.rmtree(backup, ignore_errors=True)
                raise UpdateError("Could not back up the current build.")
        try:
            os.replace(target / EXE_NAME,
                       backup / EXE_NAME)
        except OSError:
            pass

    try:
        _copy_tree_retry(source / "_internal", target / "_internal", 180)
        os.replace(staged_exe, target / EXE_NAME)
    except Exception:
        staged_exe.unlink(missing_ok=True)
        if saved and _rollback_dir(target, backup):
            shutil.rmtree(backup, ignore_errors=True)
        raise
    if saved:
        shutil.rmtree(backup, ignore_errors=True)


def _launch_command(*extra: str) -> tuple[list[str], str]:
    """Command and working directory that start this same launcher."""
    # Under the Tauri shell Python is only the backend sidecar: restarting it
    # would leave the window behind, so the shell executable is relaunched.
    shell = os.environ.get("NEXI_TAURI_EXE", "").strip()
    if shell:
        exe = Path(shell).resolve()
        return [str(exe), *extra], str(exe.parent)
    if getattr(sys, "frozen", False):
        exe = Path(sys.executable).resolve()
        return [str(exe), *extra], str(exe.parent)
    script = Path(sys.argv[0]).resolve()
    return [sys.executable, str(script), *extra], str(script.parent)


def schedule_restart() -> None:
    """Start a detached copy of the launcher once this process exits.

    The copy runs ``--nexi-restart <pid>`` first, so it waits for the current
    window to close and only then starts a normal launcher. That avoids racing
    the single-instance mutex and keeps the restart free of batch files.
    """
    argv, cwd = _launch_command(RESTART_FLAG, str(os.getpid()))
    try:
        subprocess.Popen(argv, cwd=cwd,
                         creationflags=CREATE_NO_WINDOW | DETACHED_PROCESS,
                         close_fds=True, env=child_environment())
    except OSError as exc:
        raise UpdateError(f"Could not restart the launcher: {exc}") from exc
    log.info("restart: helper scheduled")


def parse_restart_args(argv) -> int | None:
    """``[flag, pid]`` -> pid or None."""
    if len(argv) != 2 or argv[0] != RESTART_FLAG:
        return None
    try:
        pid = int(argv[1])
    except (TypeError, ValueError):
        return None
    return pid if pid > 0 else None


def _restart_helper(pid: int) -> None:
    if not _wait_for_exit(pid):
        log.warning("restart helper: the old launcher is still running")
        return
    argv, cwd = _launch_command()
    for attempt in range(3):
        try:
            subprocess.Popen(argv, cwd=cwd,
                             creationflags=DETACHED_PROCESS,
                             close_fds=True, env=child_environment())
            log.info("restart helper: launcher started")
            return
        except OSError:
            if attempt == 2:
                log.exception("restart helper: could not start the launcher")
                return
            time.sleep(1.0)


def _start_installed(mode: str, target: Path) -> None:
    if mode == HELPER_FLAG:
        exe = target
    elif (target / TAURI_EXE_NAME).is_file():
        exe = target / TAURI_EXE_NAME
    else:
        exe = target / EXE_NAME
    for attempt in range(3):
        try:
            subprocess.Popen([str(exe)], cwd=str(exe.parent),
                             creationflags=DETACHED_PROCESS,
                             close_fds=True, env=child_environment())
            return
        except OSError:
            if attempt == 2:
                log.exception("update helper: could not restart %s", exe)
                return
            time.sleep(1.0)


def finish_update(argv) -> bool:
    """Handle a helper invocation; returns True when nothing else should run."""
    restart_pid = parse_restart_args(argv)
    if restart_pid is not None:
        try:
            from .logging_setup import setup_logging
            setup_logging()
        except Exception:
            pass
        log.info("restart helper: waiting for the old launcher to exit")
        _restart_helper(restart_pid)
        return True
    parsed = parse_helper_args(argv)
    if parsed is None:
        return False
    try:
        from .logging_setup import setup_logging
        setup_logging()
    except Exception:
        pass
    mode, target, pid = parsed
    log.info("update helper: waiting for the old launcher to exit")
    if not _wait_for_exit(pid):
        log.warning("update helper: the old launcher is still running")
        return True
    destination = Path(target)
    try:
        if mode == HELPER_FLAG:
            _replace_exe(destination)
        else:
            _replace_dir(destination)
        log.info("update helper: installed %s", destination)
    except Exception:
        log.exception("update helper: could not install the update")
    _start_installed(mode, destination)
    return True
