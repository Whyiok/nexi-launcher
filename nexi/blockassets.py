"""Asset sources for the block map: mods and enabled resource packs.

A profile's blocks are not all in the client jar. Mods ship their own
blockstates, models and textures inside their jars, and enabled resource packs
override both, so the 3D map has to read the same stack of files the game does.
This module finds that stack:

* enabled resource packs first (the last entry of ``resourcePacks`` in
  ``options.txt`` has the highest priority and therefore comes first here),
* then every ``*.jar`` in the profile's ``mods`` folder,
* the client jar itself is appended by :class:`nexi.blockmodels.ModelLibrary`
  as the final fallback.

The result is cached by the timestamps of ``options.txt``, ``mods`` and
``resourcepacks``; changing a pack or a mod file changes the signature, which
both rebuilds the library and invalidates the cached map tiles.
"""

from __future__ import annotations

import hashlib
import json
import threading
from pathlib import Path

_LOCK = threading.RLock()
_DISCOVERED: dict[str, tuple[tuple, list[Path]]] = {}


def profile_assets(game_dir) -> tuple[list[Path], str]:
    """Asset files for one profile and a signature that changes with them."""
    paths = _discover(Path(game_dir))
    return list(paths), _signature(paths)


def _discover(game: Path) -> list[Path]:
    stamp = _folder_stamp(game)
    key = str(game)
    with _LOCK:
        cached = _DISCOVERED.get(key)
        if cached and cached[0] == stamp:
            return cached[1]
    paths: list[Path] = []
    for name in reversed(_enabled_packs(game / "options.txt")):
        pack = game / "resourcepacks" / name
        if pack.is_file() or pack.is_dir():
            paths.append(pack)
    try:
        jars = sorted(
            (path for path in (game / "mods").iterdir()
             if path.is_file() and path.suffix.lower() == ".jar"),
            key=lambda path: path.name.lower())
    except OSError:
        jars = []
    paths.extend(jars)
    with _LOCK:
        _DISCOVERED[key] = (stamp, paths)
    return paths


def _folder_stamp(game: Path):
    return tuple(_mtime(game / name)
                 for name in ("options.txt", "mods", "resourcepacks"))


def _mtime(path: Path) -> int:
    try:
        return path.stat().st_mtime_ns
    except OSError:
        return 0


def _enabled_packs(path: Path) -> list[str]:
    """Names of enabled file packs, lowest priority first."""
    try:
        lines = path.read_text(encoding="utf-8-sig",
                               errors="replace").splitlines()
    except OSError:
        return []
    for line in lines:
        if not line.startswith("resourcePacks:"):
            continue
        raw = line.split(":", 1)[1].strip()
        try:
            value = json.loads(raw)
        except ValueError:
            value = None
        if not isinstance(value, list):
            return []
        names = []
        for entry in value:
            text = str(entry)
            # "vanilla" and "mod_resources" are built in; only files on disk
            # can be opened here.
            if text.startswith("file/"):
                names.append(text[len("file/"):])
        return names
    return []


def _signature(paths: list[Path]) -> str:
    digest = hashlib.sha1()
    for path in paths:
        try:
            stat = path.stat()
            size = 0 if path.is_dir() else stat.st_size
        except OSError:
            stat = None
            size = 0
        stamp = stat.st_mtime_ns if stat is not None else 0
        digest.update(f"{path.name}:{size}:{stamp}|".encode("utf-8"))
    return digest.hexdigest()[:16]
