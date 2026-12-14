"""Optional Rust accelerators for the CPU-heavy parts of the launcher.

The launcher is pure Python and stays that way: everything here is a shortcut
that falls back to Pillow (or to hashlib) when ``nexi_native.pyd`` is missing
or misbehaves. The extension lives in ``native/`` and is built with
``native/build.ps1``; ``build.ps1`` copies the result into the package and into
both PyInstaller bundles.
"""

from __future__ import annotations

from pathlib import Path

from PIL import Image

from . import mctex
from .logging_setup import log

_native = None
_tried = False
_broken = False


def _extension():
    """The extension module, or None when it is missing or broken."""
    global _native, _tried
    if _broken:
        return None
    if not _tried:
        _tried = True
        try:
            from . import nexi_native as module
        except ImportError:
            log.debug("native: extension not built, using Python fallbacks")
            return None
        _native = module
        log.debug("native: accelerators enabled")
    return _native


def _fail(what: str, error: Exception) -> None:
    """Stop using the extension after an unexpected failure."""
    global _native, _broken
    log.warning("native: %s failed (%s); using the Python fallback", what, error)
    _native = None
    _broken = True


def available() -> bool:
    """True when the compiled helpers are importable."""
    return _extension() is not None


def sha1_files(paths) -> list[str]:
    """SHA-1 of every file, computed in parallel.

    Falls back to hashlib when the extension is missing. Unreadable files come
    back as an empty string, which callers treat as "not intact".
    """
    names = [str(path) for path in paths]
    module = _extension()
    if module is not None:
        try:
            return list(module.sha1_files(names))
        except Exception as error:  # noqa: BLE001 - a broken add-on must not win
            _fail("sha1_files", error)
    import hashlib

    digests = []
    for name in names:
        digest = hashlib.sha1()
        try:
            with open(name, "rb") as handle:
                while chunk := handle.read(1 << 20):
                    digest.update(chunk)
        except OSError:
            digests.append("")
            continue
        digests.append(digest.hexdigest())
    return digests


def tile_table(atlas_path: Path | None) -> bytes:
    """Averaged colour of all 256 atlas tiles as RGBA bytes.

    The isometric renderer draws one tile per map column, so the average is
    computed once here instead of once per column.
    """
    tile_px = mctex.ATLAS_TILE
    size = mctex.COLS * tile_px
    if atlas_path is not None and Path(atlas_path).is_file():
        with Image.open(atlas_path) as image:
            atlas = image.convert("RGBA")
    else:
        atlas = Image.new("RGBA", (size, size), (80, 80, 80, 255))
    table = bytearray(256 * 4)
    for index in range(1, 256):
        left = (index % mctex.COLS) * tile_px
        top = (index // mctex.COLS) * tile_px
        tile = atlas.crop((left, top, left + tile_px, top + tile_px))
        averaged = tile.resize((1, 1), Image.Resampling.LANCZOS)
        table[index * 4:index * 4 + 4] = averaged.tobytes()
    return bytes(table)


def render_isometric(height_path: Path, block_path: Path, tile_rgba: bytes,
                     cols: int, rows: int, sea_level: int,
                     max_height: int, out_path: Path) -> bool:
    """Render the static isometric preview; False when the extension can't."""
    module = _extension()
    if module is None:
        return False
    try:
        module.render_isometric(str(height_path), str(block_path), tile_rgba,
                                int(cols), int(rows), int(sea_level),
                                int(max_height), str(out_path))
    except Exception as error:  # noqa: BLE001 - fall back to the Pillow renderer
        _fail("render_isometric", error)
        return False
    return True
