"""Nexi Launcher entry point.

Opens the Tauri shell when a build of it is available (the shell then starts
this backend itself). Without a shell build, or with ``--pywebview`` /
``NEXI_SHELL=pywebview``, the original pywebview window is used.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
from pathlib import Path


def _project_root() -> Path:
    if getattr(sys, "frozen", False):
        return Path(sys.executable).resolve().parent
    return Path(__file__).resolve().parent


def _live_source_root() -> Path | None:
    """Repository checkout beside a frozen exe, or None.

    When the built launcher sits in the project folder, running the current
    ``launcher.py`` / ``nexi`` sources means code edits apply after a restart
    without rebuilding the exe. A distributed exe has no checkout next to it
    and keeps using its bundled code.
    """
    if not getattr(sys, "frozen", False):
        return None
    root = _project_root()
    if (root / "launcher.py").is_file() and (root / "nexi" / "app.py").is_file():
        return root
    return None


def _find_python() -> str | None:
    override = os.environ.get("NEXI_PYTHON", "").strip()
    if override and Path(override).is_file():
        return override
    names = ("pythonw.exe", "python.exe", "pythonw", "python") if os.name == "nt" \
        else ("python3", "python")
    for name in names:
        found = shutil.which(name)
        if found:
            return found
    return None


def _run_live_source(root: Path, args: list[str]) -> int | None:
    python = _find_python()
    if not python:
        return None
    env = dict(os.environ)
    for key in list(env):
        if key.startswith("_PYI_") or key == "_MEIPASS2":
            env.pop(key, None)
    env["PYINSTALLER_RESET_ENVIRONMENT"] = "1"
    try:
        return subprocess.call([python, str(root / "launcher.py"), *args],
                               cwd=str(root), env=env)
    except OSError:
        return None


def find_tauri_shell() -> Path | None:
    """Locate a built ``nexi-launcher`` shell, or None."""
    name = "nexi-launcher.exe" if os.name == "nt" else "nexi-launcher"
    root = _project_root()
    candidates = []
    override = os.environ.get("NEXI_TAURI_SHELL", "").strip()
    if override:
        candidates.append(Path(override))
    candidates += [
        root / "_dist" / "tauri" / "NexiLauncher" / name,
        root / "tauri" / "target" / "release" / name,
        root / "tauri" / "target" / "debug" / name,
    ]
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    return None


def main() -> int:
    args = list(sys.argv[1:])
    live_root = _live_source_root()
    if live_root is not None:
        code = _run_live_source(live_root, args)
        if code is not None:
            return code
    shell = os.environ.get("NEXI_SHELL", "").strip().lower()
    if "--pywebview" in args:
        args.remove("--pywebview")
        shell = "pywebview"
    if shell != "pywebview":
        target = find_tauri_shell()
        if target is not None:
            try:
                # A debug shell may be a console-subsystem binary; never let
                # it pop up a console window over the launcher.
                flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
                return subprocess.call([str(target), *args],
                                       cwd=str(target.parent),
                                       creationflags=flags)
            except OSError:
                pass
    from nexi.app import main as run_pywebview
    run_pywebview()
    return 0


if __name__ == "__main__":
    sys.exit(main())
