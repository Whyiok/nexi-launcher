"""Minecraft block textures for the 3D world map.

The client jar ships every block texture inside ``assets/minecraft/textures/
block``. Instead of bundling a copy, the launcher reads the jar of the version
the profile runs, copies the handful of textures a save actually uses into one
256x256 atlas and hands that to the WebGL viewer.

Textures are 16x16, so a 16x16 grid of tiles fits exactly 256 blocks, which is
also a power of two and therefore safe for WebGL. Tile 0 stays empty: the
viewer uses it to mark "no data".
"""

from __future__ import annotations

import hashlib
import json
import re
import zipfile
from pathlib import Path

from PIL import Image

from . import config
from .logging_setup import log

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



TILE = 16
# Tiles are upscaled in the atlas so that WebGL mipmaps stay inside a single
# tile instead of bleeding the neighbouring texture in.
ATLAS_TILE = TILE * 2
COLS = 16
ROWS = 16
MAX_TILES = COLS * ROWS

ATLAS_DIR = config.DATA_DIR / "worldmaps"
ATLAS_VERSION = 4

# Grayscale textures Minecraft tints at runtime; bake a plains-ish tint so the
# map is not grey. Colours are the vanilla plains values.
GRASS_TINT = (0x91, 0xBD, 0x59)
FOLIAGE_TINT = (0x48, 0xB5, 0x18)
WATER_TINT = (0x3F, 0x76, 0xE4)
LAVA_TINT = (0xFF, 0x9A, 0x3C)

GRASSY = ("grass_block_top", "grass_block_side_overlay", "fern", "short_grass",
          "tall_grass", "sugar_cane", "grass")
LEAVES = ("leaves", "vine", "lily_pad", "moss_block", "azalea")

# Blocks whose texture is not a plain 16x16 tile of the same name.
TOP_ALIASES = {
    "grass_block": "grass_block_top",
    "dirt_path": "dirt_path_top",
    "farmland": "farmland",
    "water": "water_still",
    "bubble_column": "water_still",
    "flowing_water": "water_flow",
    "lava": "lava_still",
    "flowing_lava": "lava_flow",
    "snow": "snow",
    "podzol": "podzol_top",
    "mycelium": "mycelium_top",
    "crimson_nylium": "crimson_nylium",
    "warped_nylium": "warped_nylium",
    "red_sand": "red_sand",
    "soul_sand": "soul_sand",
    "soul_soil": "soul_soil",
    "cactus": "cactus_top",
    "sugar_cane": "sugar_cane",
    "bamboo": "bamboo_stalk",
    "scaffolding": "scaffolding_top",
}

SIDE_ALIASES = {
    "grass_block": "grass_block_side",
    "dirt_path": "dirt_path_side",
    "podzol": "podzol_side",
    "mycelium": "mycelium_side",
    "snow": "snow",
    "cactus": "cactus_side",
    "scaffolding": "scaffolding_side",
    "crimson_nylium": "netherrack",
    "warped_nylium": "netherrack",
}


def _short_name(name: str) -> str:
    result = _native_call("mctex_short_name", str(name or ""))
    if result is not None:
        return result
    return (name or "").split(":")[-1].strip().lower()


def find_version_jar(version: str) -> Path | None:
    """The client jar of ``version`` inside the shared Minecraft folder.

    The lookup is memoised per version string: the fallback below has to peek
    inside the newest jars, and a streamed map asks for the jar once per tile.
    """
    key = str(version or "")
    cached = _JAR_CACHE.get(key, _MISSING)
    if cached is not _MISSING:
        if cached is None or Path(cached).is_file():
            return cached
    jar = _find_version_jar(version)
    _JAR_CACHE[key] = jar
    return jar


_MISSING = object()
_JAR_CACHE: dict[str, Path | None] = {}


def _find_version_jar(version: str) -> Path | None:
    result = _native_call("mctex_find_version_jar", str(config.MC),
                          str(version or ""))
    if result is not None:
        return Path(result) if result else None
    versions = config.MC / "versions"
    if version:
        candidates = [versions / version / f"{version}.jar"]
        exact = versions / version
        try:
            if exact.is_dir():
                candidates.extend(sorted(exact.glob("*.jar"), reverse=True))
        except OSError:
            pass
        for candidate in candidates:
            try:
                if candidate.is_file() and candidate.stat().st_size > 1024:
                    return candidate
            except OSError:
                continue
    # Fall back to the newest jar that has block textures, so a profile that
    # points at a loader version still gets real textures.
    try:
        jars = sorted(versions.glob("*/*.jar"), key=lambda p: p.stat().st_mtime,
                      reverse=True)
    except OSError:
        return None
    for jar in jars[:6]:
        try:
            with zipfile.ZipFile(jar) as archive:
                names = archive.namelist()
        except (OSError, zipfile.BadZipFile):
            continue
        if any(n.startswith("assets/minecraft/textures/block/") for n in names):
            return jar
    return None


def _read_tile(archive: zipfile.ZipFile, names: set[str], texture: str):
    path = f"assets/minecraft/textures/block/{texture}.png"
    if path not in names:
        return None
    try:
        with archive.open(path) as handle:
            image = Image.open(handle)
            image.load()
    except Exception:
        return None
    image = image.convert("RGBA")
    # Animated textures stack square frames vertically; use the first frame.
    # The width decides the frame size: flowing water and lava frames are
    # 32x32 even though the still textures are 16x16.
    if image.height > image.width and image.height % image.width == 0:
        image = image.crop((0, 0, image.width, image.width))
    if image.width != TILE or image.height != TILE:
        image = image.resize((TILE, TILE), Image.NEAREST)
    return image


def _tint(image: Image.Image, colour) -> Image.Image:
    red, green, blue = colour
    tinted = Image.new("RGBA", image.size)
    pixels = []
    for pr, pg, pb, alpha in image.getdata():
        pixels.append((pr * red // 255, pg * green // 255,
                       pb * blue // 255, alpha))
    tinted.putdata(pixels)
    return tinted


def _tint_for(texture: str):
    if "water" in texture:
        return WATER_TINT
    if "lava" in texture:
        return LAVA_TINT
    if texture.startswith("grass") or texture in GRASSY:
        return GRASS_TINT
    if any(word in texture for word in LEAVES):
        return FOLIAGE_TINT
    return None


def _fallback_tile(name: str) -> Image.Image:
    digest = hashlib.sha1(name.encode()).digest()
    base = (90 + digest[0] % 110, 90 + digest[1] % 110, 90 + digest[2] % 110)
    image = Image.new("RGBA", (TILE, TILE), base + (255,))
    pixels = []
    for index in range(TILE * TILE):
        shade = 0.86 + ((index * 37 + digest[0]) % 13) / 100.0
        pixels.append((min(255, int(base[0] * shade)),
                       min(255, int(base[1] * shade)),
                       min(255, int(base[2] * shade)), 255))
    image.putdata(pixels)
    return image


def _place(atlas: Image.Image, image: Image.Image, index: int) -> None:
    """Copy one tile into the atlas, upscaled for clean mipmapping."""
    atlas.paste(image.resize((ATLAS_TILE, ATLAS_TILE), Image.NEAREST),
                ((index % COLS) * ATLAS_TILE, (index // COLS) * ATLAS_TILE))


def _palette_key(version: str, names) -> str:
    digest = hashlib.sha1()
    digest.update(f"{ATLAS_VERSION}|{version}".encode())
    for name in sorted(names):
        digest.update(name.encode())
    return digest.hexdigest()[:16]


def build_atlas(version: str, block_names) -> dict:
    """Create (or reuse) an atlas for ``block_names``.

    Returns ``{"url": path, "tiles": {name: {"top": i, "side": j}}}``. Every
    name gets an entry; blocks without a texture get a generated placeholder.
    """
    result = _native_call("mctex_build_atlas", str(config.MC),
                          str(ATLAS_DIR), str(version or ""),
                          _json.dumps(list(block_names or [])))
    if result is not None:
        data = _json.loads(result)
        data["path"] = Path(data["path"])
        return data
    names = sorted({_short_name(n) for n in block_names if n})
    ATLAS_DIR.mkdir(parents=True, exist_ok=True)
    key = _palette_key(version, names)
    png = ATLAS_DIR / f"atlas-{key}.png"
    meta = ATLAS_DIR / f"atlas-{key}.json"
    if png.is_file() and meta.is_file():
        try:
            data = json.loads(meta.read_text(encoding="utf-8"))
            if data.get("tiles"):
                return {"path": png, "tiles": data["tiles"],
                        "cached": True}
        except (OSError, ValueError):
            pass

    jar = find_version_jar(version)
    tiles: dict[str, dict] = {}
    atlas = Image.new("RGBA", (COLS * ATLAS_TILE, ROWS * ATLAS_TILE),
                      (0, 0, 0, 0))
    used = 0
    if jar is not None:
        try:
            with zipfile.ZipFile(jar) as archive:
                available = set(archive.namelist())
                for name in names:
                    top_name = TOP_ALIASES.get(name, name)
                    side_name = SIDE_ALIASES.get(name, top_name)
                    if used >= MAX_TILES - 1:
                        break
                    top = _read_tile(archive, available, top_name)
                    if top is None:
                        top = _read_tile(archive, available, name)
                    if top is None:
                        continue
                    used += 1
                    top_index = used
                    tint = _tint_for(top_name) or _tint_for(name)
                    if tint:
                        top = _tint(top, tint)
                    _place(atlas, top, top_index)
                    if side_name == top_name:
                        side_index = top_index
                    else:
                        side = _read_tile(archive, available, side_name)
                        if side is not None and used < MAX_TILES - 1:
                            used += 1
                            side_index = used
                            side_tint = _tint_for(side_name)
                            if side_tint:
                                side = _tint(side, side_tint)
                            _place(atlas, side, side_index)
                        else:
                            side_index = top_index
                    tiles[name] = {"top": top_index, "side": side_index}
        except (OSError, zipfile.BadZipFile):
            log.exception("mctex: could not read %s", jar)

    for name in names:
        if name in tiles or used >= MAX_TILES - 1:
            continue
        used += 1
        tiles[name] = {"top": used, "side": used}
        _place(atlas, _fallback_tile(name), used)

    atlas.save(png, "PNG", optimize=True)
    try:
        meta.write_text(json.dumps({"tiles": tiles}, ensure_ascii=False),
                        encoding="utf-8")
    except OSError:
        log.exception("mctex: could not cache atlas metadata")
    log.info("mctex: atlas %s for %s (%s blocks, jar=%s)",
             png.name, version, len(tiles), jar.name if jar else "none")
    return {"path": png, "tiles": tiles, "cached": False}


def is_rendered_block(name: str) -> bool:
    result = _native_call("mctex_is_rendered_block", str(name or ""))
    if result is not None:
        return bool(result)
    short = _short_name(name)
    return bool(short) and short not in (
        "air", "cave_air", "void_air", "structure_void", "barrier",
        "light", "moving_piston")


def short_name(name: str) -> str:
    """Block name without its namespace, lower-cased."""
    return _short_name(name)
