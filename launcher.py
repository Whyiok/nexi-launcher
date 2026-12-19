"""Nexi Launcher entry point.

Opens the Tauri shell when a build of it is available (the shell then starts
this backend itself). Without a shell build, or with ``--pywebview`` /
``NEXI_SHELL=pywebview``, the original pywebview window is used.
"""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path


def _project_root() -> Path:
    if getattr(sys, "frozen", False):
        return Path(sys.executable).resolve().parent
    return Path(__file__).resolve().parent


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
    shell = os.environ.get("NEXI_SHELL", "").strip().lower()
    if "--pywebview" in args:
        args.remove("--pywebview")
        shell = "pywebview"
    if shell != "pywebview":
        target = find_tauri_shell()
        if target is not None:
            try:
                return subprocess.call([str(target), *args],
                                       cwd=str(target.parent))
            except OSError:
                pass
    from nexi.app import main as run_pywebview
    run_pywebview()
    return 0


if __name__ == "__main__":
    sys.exit(main())
