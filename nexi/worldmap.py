"""Maps of a Minecraft world, built from its region files.

The launcher shows a small preview of a save (``icon.png``), which says little
about what the world actually looks like. This module reads the chunk height
maps of ``region/*.mca`` and renders a shaded top-down map the UI can pan and
zoom.

For the 3D view it also reads the block palette of each sampled column, so the
viewer can draw the surface with the real Minecraft textures instead of flat
colours. Only the surface block of a column is decoded (one palette word per
column), which keeps the extra cost small. Both results are cached on disk and
keyed by the region files' timestamps, so opening a map a second time is
instant.
"""

from __future__ import annotations

import hashlib
import json
import math
import struct
import time
import zlib
from pathlib import Path

from PIL import Image, ImageDraw

from . import config, mctex, media, native
from .logging_setup import log

SEA_LEVEL = 63
LOWRES_CELL = 8             # Blocks per coarse distance cell (BlueMap-style).
MAX_PIXELS = 2048           # Longest side of the rendered PNG.
MAX_BLOCKS = 1800           # Crop huge worlds to keep the render bounded.
MAX_CHUNKS = 6500           # Hard cap on parsed chunks.
TIME_BUDGET = 9.0           # Seconds before rendering what was collected.
MAX_CHUNK_BYTES = 24 * 1024 * 1024
CACHE_VERSION = 7
ISO_VERSION = 2             # Bumped when the isometric preview changes.

CACHE_DIR = config.DATA_DIR / "worldmaps"


# --------------------------------------------------------------- NBT reader

class _Reader:
    """Minimal big-endian NBT reader.

    Block-state arrays are kept as raw bytes instead of unpacked lists, which
    is what makes a whole region cheap to walk.
    """

    __slots__ = ("data", "pos")

    def __init__(self, data: bytes):
        self.data = data
        self.pos = 0

    def _take(self, size: int) -> bytes:
        end = self.pos + size
        if size < 0 or end > len(self.data):
            raise ValueError("truncated NBT")
        chunk = self.data[self.pos:end]
        self.pos = end
        return chunk

    def _string(self) -> str:
        length = struct.unpack(">H", self._take(2))[0]
        return self._take(length).decode("utf-8", "replace")

    def payload(self, tag: int, depth: int = 0):
        if depth > 48:
            raise ValueError("NBT nested too deep")
        if tag == 1:
            return struct.unpack(">b", self._take(1))[0]
        if tag == 2:
            return struct.unpack(">h", self._take(2))[0]
        if tag == 3:
            return struct.unpack(">i", self._take(4))[0]
        if tag == 4:
            return struct.unpack(">q", self._take(8))[0]
        if tag == 5:
            return struct.unpack(">f", self._take(4))[0]
        if tag == 6:
            return struct.unpack(">d", self._take(8))[0]
        if tag == 7:
            count = struct.unpack(">i", self._take(4))[0]
            return self._take(max(0, count))
        if tag == 8:
            return self._string()
        if tag == 9:
            child = struct.unpack(">b", self._take(1))[0]
            count = struct.unpack(">i", self._take(4))[0]
            if count < 0 or count > 200000:
                raise ValueError("invalid NBT list")
            return [self.payload(child, depth + 1) for _ in range(count)]
        if tag == 10:
            compound = {}
            while True:
                child = struct.unpack(">b", self._take(1))[0]
                if child == 0:
                    return compound
                name = self._string()
                compound[name] = self.payload(child, depth + 1)
        if tag == 11:
            count = struct.unpack(">i", self._take(4))[0]
            if count < 0 or count > 100000:
                raise ValueError("invalid NBT int array")
            return self._take(count * 4)
        if tag == 12:
            count = struct.unpack(">i", self._take(4))[0]
            if count < 0 or count > 400000:
                raise ValueError("invalid NBT long array")
            return self._take(count * 8)
        raise ValueError(f"unknown NBT tag {tag}")


def _read_root(raw: bytes) -> dict:
    reader = _Reader(raw)
    tag = struct.unpack(">b", reader._take(1))[0]
    if tag != 10:  # the file must start with a compound tag
        raise ValueError("not an NBT compound")
    reader._string()  # root name, conventionally empty
    return reader.payload(10)


# ------------------------------------------------------------- region files

def _decompress(payload: bytes, compression: int) -> bytes | None:
    if compression == 1:
        wbits = 16 + zlib.MAX_WBITS  # gzip
    elif compression == 2:
        wbits = zlib.MAX_WBITS      # zlib
    elif compression == 3:
        return payload
    else:
        return None                 # LZ4 and friends are not supported
    try:
        return zlib.decompress(payload, wbits, MAX_CHUNK_BYTES)
    except zlib.error:
        return None


def _chunk_heights(data: bytes):
    """Return ``(chunk_x, chunk_z, [256 heights], level, min_y)`` or ``None``.
    
    Heights are relative to the world's minimum Y (``yPos`` of the bottom
    section); in 1.18+ that is -64, so heightmap 136 means absolute Y = 72.
    """
    root = _read_root(data)
    level = root.get("Level") if isinstance(root.get("Level"), dict) else root
    maps = level.get("Heightmaps")
    if not isinstance(maps, dict):
        return None
    try:
        chunk_x = int(level.get("xPos", 0))
        chunk_z = int(level.get("zPos", 0))
    except (TypeError, ValueError):
        return None
    
    # yPos is the Y coordinate of the lowest section, added in 1.18
    sections = level.get("sections")
    if isinstance(sections, list) and sections:
        try:
            min_y = min(int(s.get("Y", 0)) for s in sections if isinstance(s, dict)) * 16
        except (TypeError, ValueError):
            min_y = 0
    else:
        min_y = 0

    for key in ("MOTION_BLOCKING", "WORLD_SURFACE", "OCEAN_FLOOR"):
        raw = maps.get(key)
        if isinstance(raw, bytes) and raw:
            heights = _unpack_heights(raw)
            if heights:
                return chunk_x, chunk_z, heights, level, min_y
    return None


def _surface_block(level: dict, block_x: int, block_z: int, block_y: int):
    """Name of the block at a world position, decoded from one palette word."""
    sections = level.get("sections")
    if not isinstance(sections, list):
        return None
    section_y = block_y >> 4
    for section in sections:
        if not isinstance(section, dict):
            continue
        try:
            if int(section.get("Y", 0)) != section_y:
                continue
        except (TypeError, ValueError):
            continue
        states = section.get("block_states")
        if not isinstance(states, dict):
            return None
        palette = states.get("palette")
        if not isinstance(palette, list) or not palette:
            return None
        if len(palette) == 1:
            entry = palette[0]
            return entry.get("Name") if isinstance(entry, dict) else None
        data = states.get("data")
        if not isinstance(data, bytes) or not data:
            return None
        bits = max(4, (len(palette) - 1).bit_length())
        per_long = 64 // bits
        # block coordinates are world-absolute; section holds one 16x16x16 cube
        local_y = block_y & 15
        local_z = block_z & 15
        local_x = block_x & 15
        index = local_y * 256 + local_z * 16 + local_x
        long_index = index // per_long
        start = long_index * 8
        if start + 8 > len(data):
            return None
        word = int.from_bytes(data[start:start + 8], "big", signed=True)
        slot = (word >> ((index % per_long) * bits)) & ((1 << bits) - 1)
        if slot >= len(palette):
            return None
        entry = palette[slot]
        return entry.get("Name") if isinstance(entry, dict) else None
    return None


def _chunk_blocks(level: dict, chunk_x: int, chunk_z: int, min_y: int, max_y: int):
    """Read all solid blocks in a chunk between min_y and max_y.
    
    Returns dict[(x, y, z)] = block_name for non-air blocks.
    """
    sections = level.get("sections")
    if not isinstance(sections, list):
        return {}
    
    blocks = {}
    base_x = chunk_x * 16
    base_z = chunk_z * 16
    
    for section in sections:
        if not isinstance(section, dict):
            continue
        try:
            section_y = int(section.get("Y", 0))
        except (TypeError, ValueError):
            continue
        
        section_min = section_y * 16
        section_max = section_min + 16
        
        # Skip sections outside Y range
        if section_max <= min_y or section_min >= max_y:
            continue
        
        states = section.get("block_states")
        if not isinstance(states, dict):
            continue
        
        palette = states.get("palette")
        if not isinstance(palette, list) or not palette:
            continue
        
        # Check if section is all air
        if len(palette) == 1:
            entry = palette[0]
            name = entry.get("Name") if isinstance(entry, dict) else None
            if not name or "air" in name:
                continue
        
        data = states.get("data")
        if len(palette) == 1:
            # Single block type - fill entire section
            entry = palette[0]
            name = entry.get("Name") if isinstance(entry, dict) else None
            if name and "air" not in name:
                for local_y in range(16):
                    abs_y = section_min + local_y
                    if min_y <= abs_y < max_y:
                        for local_z in range(16):
                            for local_x in range(16):
                                blocks[(base_x + local_x, abs_y, base_z + local_z)] = name
            continue
        
        if not isinstance(data, bytes) or not data:
            continue
        
        bits = max(4, (len(palette) - 1).bit_length())
        per_long = 64 // bits
        
        for local_y in range(16):
            abs_y = section_min + local_y
            if not (min_y <= abs_y < max_y):
                continue
            
            for local_z in range(16):
                for local_x in range(16):
                    index = local_y * 256 + local_z * 16 + local_x
                    long_index = index // per_long
                    start = long_index * 8
                    if start + 8 > len(data):
                        continue
                    
                    word = int.from_bytes(data[start:start + 8], "big", signed=True)
                    slot = (word >> ((index % per_long) * bits)) & ((1 << bits) - 1)
                    
                    if slot >= len(palette):
                        continue
                    
                    entry = palette[slot]
                    name = entry.get("Name") if isinstance(entry, dict) else None
                    
                    # Skip air blocks
                    if not name or "air" in name:
                        continue
                    
                    blocks[(base_x + local_x, abs_y, base_z + local_z)] = name
    
    return blocks


def _unpack_heights(raw: bytes):
    if len(raw) == 256:              # pre-1.13 byte array
        return list(raw)
    if len(raw) == 256 * 4:          # int array
        return list(struct.unpack(">256i", raw))
    if not raw or len(raw) % 8:
        return None
    longs = struct.unpack(f">{len(raw) // 8}q", raw)
    # Values are packed without crossing longs; find the bit width whose
    # packing yields exactly this many longs.
    for bits in range(1, 13):
        per_long = 64 // bits
        if per_long <= 0:
            continue
        needed = math.ceil(256 / per_long)
        if needed != len(longs):
            continue
        mask = (1 << bits) - 1
        values = []
        for index in range(256):
            long_index = index // per_long
            offset = (index % per_long) * bits
            values.append((longs[long_index] >> offset) & mask)
        return values
    return None


def _region_chunks(path: Path):
    """Yield ``(chunk_x, chunk_z, heights, level, min_y)`` for every stored chunk."""
    try:
        raw = path.read_bytes()
    except OSError:
        return
    if len(raw) < 8192:
        return
    for index in range(1024):
        entry = raw[index * 4:index * 4 + 4]
        offset = int.from_bytes(entry[:3], "big")
        if not offset:
            continue
        start = offset * 4096
        if start + 5 > len(raw):
            continue
        length = struct.unpack(">I", raw[start:start + 4])[0]
        if length <= 1 or start + 4 + length > len(raw):
            continue
        compression = raw[start + 4]
        payload = raw[start + 5:start + 4 + length]
        data = _decompress(payload, compression)
        if not data:
            continue
        try:
            parsed = _chunk_heights(data)
        except (ValueError, struct.error, UnicodeError):
            continue
        if parsed:
            yield parsed


# ------------------------------------------------------------------ colors

def _lerp(a, b, t):
    return a + (b - a) * t


def _land_color(height: float, top: float):
    if height <= SEA_LEVEL - 1:
        depth = min(1.0, (SEA_LEVEL - height) / 26.0)
        return (_lerp(92, 44, depth), _lerp(156, 88, depth),
                _lerp(208, 146, depth))
    # The palette is relative to the world's own peak so a mountain world does
    # not turn into one grey sheet and a plains world stays green.
    span = max(30.0, float(top) - SEA_LEVEL)
    t = min(1.0, max(0.0, (height - SEA_LEVEL) / span))
    stops = (
        (0.00, (104, 150, 78)),
        (0.32, (120, 152, 92)),
        (0.58, (148, 154, 132)),
        (0.80, (176, 178, 180)),
        (1.00, (242, 246, 252)),
    )
    for index in range(1, len(stops)):
        if t <= stops[index][0]:
            start = stops[index - 1]
            end = stops[index]
            local = ((t - start[0]) / (end[0] - start[0])
                     if end[0] > start[0] else 0.0)
            return (
                _lerp(start[1][0], end[1][0], local),
                _lerp(start[1][1], end[1][1], local),
                _lerp(start[1][2], end[1][2], local),
            )
    return stops[-1][1]


# ------------------------------------------------------------------ layout
def _region_presence(path: Path):
    """Chunk coordinates the region header lists, read without decompressing."""
    try:
        with path.open("rb") as handle:
            header = handle.read(4096)
    except OSError:
        return []
    if len(header) < 4096:
        return []
    found = []
    for index in range(1024):
        entry = header[index * 4:index * 4 + 3]
        if entry[0] or entry[1] or entry[2]:
            found.append((index % 32, index // 32))
    return found


def _densest_window(chunks, window: int):
    """Top-left chunk of the ``window``-sized square holding the most chunks."""
    if not chunks:
        return None
    cell = 8  # chunks per bucket; keeps the histogram small on huge saves
    buckets = {}
    for chunk_x, chunk_z in chunks:
        key = (chunk_x // cell, chunk_z // cell)
        buckets[key] = buckets.get(key, 0) + 1
    cells = max(1, window // cell)
    best = None
    best_count = -1
    for bucket_x, bucket_z in buckets:
        total = 0
        for dx in range(cells):
            for dz in range(cells):
                total += buckets.get((bucket_x + dx, bucket_z + dz), 0)
        if total > best_count:
            best_count = total
            best = (bucket_x * cell, bucket_z * cell)
    return best


# ------------------------------------------------------------------- build

def _cache_stamp(files) -> str:
    digest = hashlib.sha1()
    digest.update(f"{CACHE_VERSION}|{MAX_PIXELS}|{MAX_BLOCKS}".encode())
    for path, stat in files:
        digest.update(path.name.encode())
        digest.update(str(stat.st_mtime_ns).encode())
        digest.update(str(stat.st_size).encode())
    return digest.hexdigest()[:20]


def _frame(world_path: Path):
    """Describe the map area of a save: files, crop, grid size, cache stamp."""
    region_dir = Path(world_path) / "region"
    if not region_dir.is_dir():
        return None

    files = []
    for path in sorted(region_dir.glob("r.*.*.mca")):
        parts = path.stem.split(".")
        if len(parts) != 3:
            continue
        try:
            int(parts[1]), int(parts[2])
        except ValueError:
            continue
        try:
            files.append((path, path.stat()))
        except OSError:
            continue
    if not files:
        return None

    regions = []
    for path, _stat in files:
        parts = path.stem.split(".")
        regions.append((int(parts[1]), int(parts[2]), path))

    # Which chunks exist comes straight from the region headers, so the crop
    # below never has to touch (or decompress) the chunks themselves.
    present = []
    for rx, rz, path in regions:
        for local_x, local_z in _region_presence(path):
            present.append((rx * 32 + local_x, rz * 32 + local_z))
    if not present:
        return None

    min_chunk_x = min(cx for cx, _cz in present)
    min_chunk_z = min(cz for _cx, cz in present)
    max_chunk_x = max(cx for cx, _cz in present) + 1
    max_chunk_z = max(cz for _cx, cz in present) + 1

    # A save can hold a few far-away chunks; framing them all would shrink the
    # real world to a speck. When that happens, frame the densest region.
    window = max(1, MAX_BLOCKS // 16)
    if (max_chunk_x - min_chunk_x > window
            or max_chunk_z - min_chunk_z > window):
        best = _densest_window(present, window)
        if best:
            min_chunk_x = max(min_chunk_x, best[0])
            min_chunk_z = max(min_chunk_z, best[1])
            max_chunk_x = min(max_chunk_x, best[0] + window)
            max_chunk_z = min(max_chunk_z, best[1] + window)

    width = (max_chunk_x - min_chunk_x) * 16
    height = (max_chunk_z - min_chunk_z) * 16

    # Parse the regions closest to the middle first: if the chunk or time budget
    # runs out, the missing part is the outer edge instead of half the map.
    center_x = (min_chunk_x + max_chunk_x) / 2
    center_z = (min_chunk_z + max_chunk_z) / 2
    regions.sort(key=lambda item: abs(item[0] * 32 + 16 - center_x)
                 + abs(item[1] * 32 + 16 - center_z))

    step = max(1, math.ceil(max(width, height) / MAX_PIXELS))
    return {
        "name": world_path.name,
        "files": files,
        "regions": regions,
        "stamp": _cache_stamp(files),
        "width": width,
        "height": height,
        "origin": (min_chunk_x * 16, min_chunk_z * 16),
        "step": step,
        "cols": math.ceil(width / step),
        "rows": math.ceil(height / step),
        "bounds": [min_chunk_x * 16, min_chunk_z * 16,
                   max_chunk_x * 16, max_chunk_z * 16],
        "parsed": 0,
    }


def _walk(frame):
    """Yield ``(chunk_x, chunk_z, heights, level, min_y)`` inside the framed area."""
    started = time.monotonic()
    origin_x, origin_z = frame["origin"]
    end_x = origin_x + frame["width"]
    end_z = origin_z + frame["height"]
    parsed = 0
    for _rx, _rz, path in frame["regions"]:
        if parsed >= MAX_CHUNKS or time.monotonic() - started > TIME_BUDGET:
            break
        for chunk_x, chunk_z, heights, level, min_y in _region_chunks(path):
            if parsed >= MAX_CHUNKS or time.monotonic() - started > TIME_BUDGET:
                break
            parsed += 1
            base_x = chunk_x * 16
            base_z = chunk_z * 16
            if (base_x + 16 <= origin_x or base_x >= end_x
                    or base_z + 16 <= origin_z or base_z >= end_z):
                continue
            yield chunk_x, chunk_z, heights, level, min_y
    frame["parsed"] = parsed


def _height_grid(frame, blocks: bool = False):
    """Height per pixel, and optionally the surface block name of each pixel."""
    cols = frame["cols"]
    rows = frame["rows"]
    step = frame["step"]
    origin_x, origin_z = frame["origin"]
    end_x = origin_x + frame["width"]
    end_z = origin_z + frame["height"]
    heights = [[-1.0] * cols for _ in range(rows)]
    names = [[None] * cols for _ in range(rows)] if blocks else None
    for chunk_x, chunk_z, data, level, min_y in _walk(frame):
        base_x = chunk_x * 16
        base_z = chunk_z * 16
        for dz in range(16):
            block_z = base_z + dz
            if block_z < origin_z or block_z >= end_z:
                continue
            row = (block_z - origin_z) // step
            if row < 0 or row >= rows:
                continue
            line = heights[row]
            name_line = names[row] if names is not None else None
            row_base = dz * 16
            for dx in range(16):
                block_x = base_x + dx
                if block_x < origin_x or block_x >= end_x:
                    continue
                if (block_x - origin_x) % step:
                    continue
                col = (block_x - origin_x) // step
                value = data[row_base + dx]
                # The heightmap counts blocks above the chunk's minimum Y, so
                # the absolute top of the column is min_y + value.
                abs_height = min_y + value
                if abs_height <= line[col]:
                    continue
                line[col] = abs_height
                if name_line is None:
                    continue
                name = _surface_block(level, block_x, block_z, abs_height - 1)
                if abs_height - 1 <= SEA_LEVEL:
                    # Oceans are not motion-blocking, so the heightmap holds the
                    # sea floor; lift the column back to the water surface.
                    fluid = _surface_block(level, block_x, block_z, SEA_LEVEL - 1)
                    fluid = (fluid or "").split(":")[-1]
                    if fluid in ("water", "flowing_water", "waterlogged"):
                        name = "minecraft:water"
                        line[col] = SEA_LEVEL
                    elif fluid in ("lava", "flowing_lava"):
                        name = "minecraft:lava"
                        line[col] = SEA_LEVEL
                name_line[col] = name
    return heights, names


def build(world_path: Path) -> dict:
    """Render (or reuse) the top-down map of ``world_path``."""
    frame = _frame(world_path)
    if not frame:
        return {"path": None, "chunks": 0}

    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    target = CACHE_DIR / f"{frame['name'][:40]}-{frame['stamp']}.png"
    result = {
        "path": target,
        "blocks": [frame["width"], frame["height"]],
        "pixels": [frame["cols"], frame["rows"]],
        "step": frame["step"],
        "origin": list(frame["origin"]),
        "bounds": frame["bounds"],
    }
    if target.is_file():
        result.update(chunks=-1, cached=True)
        return result

    heights, _names = _height_grid(frame, blocks=False)
    cols = frame["cols"]
    rows = frame["rows"]
    image = Image.new("RGBA", (cols, rows), (0, 0, 0, 0))
    top = max((max(line) for line in heights), default=0)
    pixels = []
    for row in range(rows):
        above = heights[row - 1] if row > 0 else None
        below = heights[row + 1] if row + 1 < rows else None
        line = heights[row]
        for col in range(cols):
            height_value = line[col]
            if height_value < 1:
                pixels.append((0, 0, 0, 0))
                continue
            left = line[col - 1] if col > 0 else height_value
            right = line[col + 1] if col + 1 < cols else height_value
            up = above[col] if above else height_value
            down = below[col] if below else height_value
            left = height_value if left < 0 else left
            right = height_value if right < 0 else right
            up = height_value if up < 0 else up
            down = height_value if down < 0 else down
            red, green, blue = _land_color(height_value, top)
            red, green, blue = int(red), int(green), int(blue)
            if height_value > SEA_LEVEL - 1:
                # Light from the north-west, like a paper relief map.
                slope = ((right - left) + (down - up)) * 0.11
                light = min(1.35, max(0.62, 1.0 - slope))
                red = min(255, int(red * light))
                green = min(255, int(green * light))
                blue = min(255, int(blue * light))
            pixels.append((red, green, blue, 255))
    image.putdata(pixels)
    image.save(target, "PNG", optimize=True)
    log.info("worldmap: rendered %s (%s chunks, %sx%s)", world_path.name,
             frame["parsed"], cols, rows)
    result.update(chunks=frame["parsed"], cached=False)
    return result


def _write_meta(path: Path, data: dict) -> None:
    """Write world-map metadata, dropping runtime-only Path values."""
    payload = {key: value for key, value in data.items()
               if not isinstance(value, Path)}
    try:
        path.write_text(json.dumps(payload), encoding="utf-8")
    except OSError:
        log.exception("worldmap: could not cache %s", path.name)


def build_3d(world_path: Path, version: str = "") -> dict:
    """Height and block data plus a texture atlas for the 3D viewer."""
    frame = _frame(world_path)
    if not frame:
        return {"path": None}
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    version_key = hashlib.sha1((version or "any").encode()).hexdigest()[:8]
    base = f"{frame['name'][:40]}-{frame['stamp']}-{version_key}"
    height_png = CACHE_DIR / f"{base}-h.png"
    block_png = CACHE_DIR / f"{base}-b.png"
    meta_file = CACHE_DIR / f"{base}.json"

    if height_png.is_file() and block_png.is_file() and meta_file.is_file():
        try:
            saved = json.loads(meta_file.read_text(encoding="utf-8"))
            if saved.get("atlas_tile") != mctex.ATLAS_TILE:
                # The cached maps were built against an atlas of a different
                # tile size; their texture indices would not match.
                raise ValueError("stale atlas")
            saved["height_path"] = height_png
            saved["block_path"] = block_png
            saved["atlas_path"] = mctex.ATLAS_DIR / saved.get("atlas_file", "")
            iso_path = height_png.with_name(
                height_png.stem.replace("-h", "-iso") + ".png")
            if not iso_path.is_file() or saved.get("iso_version") != ISO_VERSION:
                iso_path = build_isometric(
                    height_png, block_png, saved["atlas_path"],
                    saved["pixels"][0], saved["pixels"][1],
                    saved.get("sea_level", SEA_LEVEL),
                    saved.get("max_height", 320))
                saved["iso_version"] = ISO_VERSION
                _write_meta(meta_file, saved)
            saved["iso_path"] = iso_path
            saved["cached"] = True
            if "dirt_tile" not in saved:
                # Maps cached by an older build have no dirt layer for cliffs.
                atlas_json = saved["atlas_path"].with_suffix(".json")
                try:
                    tiles = json.loads(
                        atlas_json.read_text(encoding="utf-8")).get("tiles", {})
                    saved["dirt_tile"] = (tiles.get("dirt") or {}).get("side", 0)
                except (OSError, ValueError):
                    saved["dirt_tile"] = 0
            return saved
        except (OSError, ValueError):
            pass

    heights, names = _height_grid(frame, blocks=True)
    palette = sorted({name for row in names for name in row
                      if name and mctex.is_rendered_block(name)})
    atlas = mctex.build_atlas(version, palette)
    tiles = atlas["tiles"]

    cols = frame["cols"]
    rows = frame["rows"]
    height_image = Image.new("RGBA", (cols, rows), (0, 0, 0, 0))
    block_image = Image.new("RGBA", (cols, rows), (0, 0, 0, 0))
    height_pixels = []
    block_pixels = []
    peak = 0
    # Plants, flowers and other non-cube blocks have no texture of their own.
    # Rather than punch a hole in the terrain, draw them as grass or dirt.
    fallback = None
    for name in ("grass_block", "dirt", "stone"):
        if name in tiles:
            fallback = tiles[name]
            break
    if fallback is None and tiles:
        fallback = next(iter(tiles.values()))
    # Heights are absolute block coordinates and can be negative (deep caves,
    # ocean floors), so they are stored with an offset to keep the PNG unsigned.
    offset = 1024
    for row in range(rows):
        height_line = heights[row]
        name_line = names[row]
        for col in range(cols):
            value = height_line[col]
            name = name_line[col]
            tile = tiles.get(mctex.short_name(name)) if name else None
            if tile is None:
                tile = fallback
            if value < 0 or tile is None:
                height_pixels.append((0, 0, 0, 0))
                block_pixels.append((0, 0, 0, 0))
                continue
            level = int(value)
            peak = max(peak, level)
            # Height is split over two channels so the full 384-block range of
            # a modern world fits; the block map carries the atlas tile.
            encoded = level + offset
            height_pixels.append((encoded & 0xFF, (encoded >> 8) & 0xFF, 0, 255))
            block_pixels.append((tile["top"], tile["side"], 0, 255))
    height_image.putdata(height_pixels)
    block_image.putdata(block_pixels)
    height_image.save(height_png, "PNG", optimize=True)
    block_image.save(block_png, "PNG", optimize=True)

    info = {
        "pixels": [cols, rows],
        "step": frame["step"],
        "origin": list(frame["origin"]),
        "bounds": frame["bounds"],
        "blocks": [frame["width"], frame["height"]],
        "sea_level": SEA_LEVEL,
        "height_offset": offset,
        "min_height": int(min((value for line in heights for value in line
                               if value > 0), default=0)),
        "max_height": max(peak, SEA_LEVEL + 1),
        "chunks": frame["parsed"],
        "atlas_file": atlas["path"].name,
        "atlas_tile": mctex.ATLAS_TILE,
        # Cliffs are drawn as a one-block rim of the surface block, then dirt.
        "dirt_tile": (tiles.get("dirt") or {}).get("side", 0),
        "iso_version": ISO_VERSION,
        "version": version,
    }
    _write_meta(meta_file, info)
    
    # Render isometric view
    atlas_full_path = atlas["path"]
    iso_path = build_isometric(height_png, block_png, atlas_full_path,
                                cols, rows, SEA_LEVEL, max(peak, SEA_LEVEL + 1))
    
    info.update(height_path=height_png, block_path=block_png,
                atlas_path=atlas["path"], iso_path=iso_path, cached=False)
    log.info("worldmap: rendered 3D %s (%s chunks, %sx%s, %s blocks)",
             world_path.name, frame["parsed"], cols, rows, len(tiles))
    return info


def public_3d(result: dict) -> dict:
    """JSON-safe description of a :func:`build_3d` result.

    The page builds a real 3D mesh from the height and block maps; the isometric
    render is only a fallback for machines without WebGL.
    """
    height_path = result.get("height_path")
    block_path = result.get("block_path")
    if not height_path or not block_path \
            or not Path(height_path).is_file() or not Path(block_path).is_file():
        return {"ok": False,
                "error": "This world has no generated terrain yet."}
    iso_path = result.get("iso_path")
    return {
        "ok": True,
        "mode": "3d",
        "heightUrl": media.url_for(height_path),
        "blockUrl": media.url_for(block_path),
        "atlasUrl": media.url_for(result.get("atlas_path") or ""),
        "isoUrl": media.url_for(iso_path) if iso_path else "",
        "pixels": result.get("pixels"),
        "blocks": result.get("blocks"),
        "step": result.get("step"),
        "origin": result.get("origin"),
        "seaLevel": result.get("sea_level"),
        "maxHeight": result.get("max_height"),
        "minHeight": result.get("min_height"),
        "heightOffset": result.get("height_offset", 0),
        "dirtTile": result.get("dirt_tile", 0),
        "chunks": result.get("chunks"),
        "cached": bool(result.get("cached")),
    }


def public_voxel(result: dict) -> dict:
    """JSON-safe description of a :func:`build_voxel` result.
    
    Returns voxel data as inline JSON for the 3D viewer.
    """
    mode = result.get("mode", "voxel")
    
    # Handle both old "voxel" and new "voxel_lod" modes
    if mode == "voxel_lod":
        lod0 = result.get("lod0")
        lod1 = result.get("lod1")
        lod2 = result.get("lod2")
        if not lod0 and not lod1 and not lod2:
            return {"ok": False,
                    "error": "This world has no generated terrain yet."}
        
        atlas_path = result.get("atlas_path")
        return {
            "ok": True,
            "mode": "voxel_lod",
            "lod0": lod0,
            "lod1": lod1,
            "lod2": lod2,
            "atlasUrl": media.url_for(atlas_path) if atlas_path else "",
            "bounds": result.get("bounds"),
            "origin": result.get("origin"),
            "seaLevel": result.get("sea_level"),
            "maxHeight": result.get("max_height"),
            "minHeight": result.get("min_height"),
            "chunks": result.get("chunks"),
            "cached": bool(result.get("cached")),
        }
    else:
        # Legacy voxel mode
        blocks = result.get("blocks")
        if not blocks:
            return {"ok": False,
                    "error": "This world has no generated terrain yet."}
        
        atlas_path = result.get("atlas_path")
        return {
            "ok": True,
            "mode": "voxel",
            "blocks": blocks,
            "lowres": result.get("lowres") or [],
            "lowresCell": result.get("lowresCell") or 8,
            "atlasUrl": media.url_for(atlas_path) if atlas_path else "",
            "bounds": result.get("bounds"),
            "origin": result.get("origin"),
            "seaLevel": result.get("sea_level"),
            "maxHeight": result.get("max_height"),
            "minHeight": result.get("min_height"),
            "chunks": result.get("chunks"),
            "cached": bool(result.get("cached")),
        }


def public_result(result: dict) -> dict:
    """Turn a :func:`build` result into the JSON-safe shape the page expects."""
    path = result.get("path")
    if not path:
        return {"ok": False, "error": "This world has no generated terrain yet."}
    return {
        "ok": True,
        "url": media.url_for(path),
        "pixels": result.get("pixels"),
        "blocks": result.get("blocks"),
        "step": result.get("step"),
        "origin": result.get("origin"),
        "chunks": result.get("chunks"),
        "cached": bool(result.get("cached")),
        "bounds": result.get("bounds"),
    }


def build_voxel(world_path: Path, version: str = "") -> dict:
    """Build voxel model: all solid blocks with positions and names.
    
    Returns JSON-compatible dict with:
    - blocks: list of {x, y, z, name, tile} for each visible block
    - atlas: path to texture atlas
    - bounds: [min_x, min_z, max_x, max_z]
    - origin: [origin_x, origin_z]
    - sea_level: int
    """
    frame = _frame(world_path)
    if not frame:
        return {"blocks": [], "atlas": None}
    
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    version_key = hashlib.sha1((version or "any").encode()).hexdigest()[:8]
    base = f"{frame['name'][:40]}-{frame['stamp']}-{version_key}"
    voxel_file = CACHE_DIR / f"{base}-voxel.json"
    
    # Check cache
    if voxel_file.is_file():
        try:
            saved = json.loads(voxel_file.read_text(encoding="utf-8"))
            if saved.get("mode") != "voxel" or not saved.get("blocks") \
                    or not saved.get("lowres"):
                raise ValueError("stale voxel cache")
            atlas_name = saved.get("atlas_file")
            if atlas_name:
                saved["atlas_path"] = mctex.ATLAS_DIR / atlas_name
            saved["cached"] = True
            log.info("worldmap: loaded cached voxel %s (%s blocks)",
                     world_path.name, len(saved.get("blocks", [])))
            return saved
        except (OSError, ValueError):
            pass
    
    # First pass: collect heightmap to determine Y range
    heights, names = _height_grid(frame, blocks=True)
    if not heights or not names:
        return {"blocks": [], "atlas": None}
    
    # Find Y range from heightmap
    max_height = max((max(line) for line in heights), default=SEA_LEVEL)
    min_height = max(0, min((min(line) for line in heights if min(line) > 0), 
                            default=SEA_LEVEL) if any(line for line in heights) else SEA_LEVEL)
    
    # Expand range slightly for overhangs
    y_min = max(0, int(min_height) - 20)
    y_max = int(max_height) + 10
    
    log.info("worldmap: voxel Y range %d..%d", y_min, y_max)
    
    # Collect all blocks
    all_blocks = {}
    origin_x, origin_z = frame["origin"]
    end_x = origin_x + frame["width"]
    end_z = origin_z + frame["height"]
    
    for chunk_x, chunk_z, _heights, level, _min_y in _walk(frame):
        base_x = chunk_x * 16
        base_z = chunk_z * 16
        
        # Skip chunks outside bounds
        if (base_x + 16 <= origin_x or base_x >= end_x
                or base_z + 16 <= origin_z or base_z >= end_z):
            continue
        
        chunk_blocks = _chunk_blocks(level, chunk_x, chunk_z, y_min, y_max)
        
        # Filter blocks inside frame bounds
        for (x, y, z), name in chunk_blocks.items():
            if origin_x <= x < end_x and origin_z <= z < end_z:
                all_blocks[(x, y, z)] = name
    
    log.info("worldmap: collected %d blocks before culling", len(all_blocks))
    
    # Culling: remove blocks surrounded on all 6 sides
    visible_blocks = []
    block_set = set(all_blocks.keys())
    
    for (x, y, z), name in all_blocks.items():
        # Check 6 neighbors
        neighbors = [
            (x + 1, y, z), (x - 1, y, z),
            (x, y + 1, z), (x, y - 1, z),
            (x, y, z + 1), (x, y, z - 1)
        ]
        
        # If any neighbor is missing (or is air), block is visible
        if not all(n in block_set for n in neighbors):
            visible_blocks.append((x, y, z, name))
    
    log.info("worldmap: %d visible blocks after culling", len(visible_blocks))

    # Keep every visible block. The viewer streams only the area around the
    # camera, so the full block list is shipped once and cached.
    palette = sorted({name for _x, _y, _z, name in visible_blocks
                      if name and mctex.is_rendered_block(name)})
    atlas = mctex.build_atlas(version, palette)
    tiles = atlas["tiles"]

    block_list = []
    for x, y, z, name in visible_blocks:
        tile = tiles.get(mctex.short_name(name))
        if not tile:
            continue
        block_list.append({
            "x": x - origin_x,
            "y": y,
            "z": z - origin_z,
            "name": mctex.short_name(name),
            "top": tile["top"],
            "side": tile["side"],
        })

    # Lowres surface for the distance, the way BlueMap keeps a coarse copy of
    # the map next to the hires one: one cell per LOWRES_CELL blocks holding
    # the highest block of that cell. It is cheap to draw and gives the far
    # terrain its blobby, compressed look.
    coarse = {}
    for block in block_list:
        key = (block["x"] // LOWRES_CELL, block["z"] // LOWRES_CELL)
        current = coarse.get(key)
        if current is None or block["y"] > current["y"]:
            coarse[key] = block
    lowres = [
        {"x": key[0] * LOWRES_CELL, "z": key[1] * LOWRES_CELL,
         "y": block["y"], "top": block["top"], "side": block["side"]}
        for key, block in coarse.items()
    ]

    result = {
        "mode": "voxel",
        "blocks": block_list,
        "lowres": lowres,
        "lowresCell": LOWRES_CELL,
        "atlas_file": atlas["path"].name,
        "bounds": frame["bounds"],
        "origin": list(frame["origin"]),
        "sea_level": SEA_LEVEL,
        "min_height": int(min_height),
        "max_height": int(max_height),
        "chunks": frame["parsed"],
        "atlas_tile": mctex.ATLAS_TILE,
        "version": version,
    }
    
    # Save cache
    try:
        voxel_file.write_text(json.dumps(result), encoding="utf-8")
    except OSError:
        log.exception("worldmap: could not cache voxel data")
    
    result["atlas_path"] = atlas["path"]
    result["cached"] = False
    log.info("worldmap: built voxel %s (%d blocks, %d tiles)",
             world_path.name, len(block_list), len(tiles))
    return result


# Isometric preview geometry: one flattened tile per map column.
ISO_TILE_W = 10
ISO_TILE_H = 5
ISO_BACKGROUND = (7, 11, 18, 255)
ISO_SIDE_ALPHA = 220
# build_3d stores the block level with this offset to keep negative levels
# inside the PNG's unsigned channels.
ISO_HEIGHT_OFFSET = 1024


def _iso_size(cols: int, rows: int, max_height: int) -> tuple[int, int]:
    return ((cols + rows) * ISO_TILE_W // 2 + 200,
            (cols + rows) * ISO_TILE_H // 2 + max_height * 2 + 200)


def _iso_pillow(height_path: Path, block_path: Path, tiles: bytes,
                cols: int, rows: int, sea_level: int, max_height: int,
                out_path: Path, out_w: int, out_h: int) -> None:
    """Fallback render without the compiled helper: one rectangle per column."""
    with Image.open(height_path) as image:
        height_raw = image.convert("RGBA").tobytes()
    with Image.open(block_path) as image:
        block_raw = image.convert("RGBA").tobytes()
    palette = [tuple(tiles[index * 4:index * 4 + 4]) for index in range(256)]
    # Pillow blends RGBA fills only into an RGB image, so the alpha channel is
    # restored after drawing; the result is opaque either way.
    output = Image.new("RGB", (out_w, out_h), ISO_BACKGROUND[:3])
    draw = ImageDraw.Draw(output, "RGBA")
    for row in range(rows):
        for col in range(cols):
            offset = (row * cols + col) * 4
            if height_raw[offset + 3] == 0:
                continue
            level = (height_raw[offset] + height_raw[offset + 1] * 256
                     - ISO_HEIGHT_OFFSET)
            tile_index = block_raw[offset]
            if tile_index == 0 or level < 1:
                continue
            colour = palette[tile_index]
            x = (col - row) * ISO_TILE_W // 2 + out_w // 2
            y = (col + row) * ISO_TILE_H // 2 + 100 - level * 6 // 5
            draw.rectangle((x, y, x + ISO_TILE_W - 1, y + ISO_TILE_H - 1),
                           fill=colour)
            if level > sea_level:
                side_h = min(18, level - sea_level)
                shaded = (colour[0] * 65 // 100, colour[1] * 65 // 100,
                          colour[2] * 65 // 100, ISO_SIDE_ALPHA)
                draw.rectangle((x + ISO_TILE_W // 2, y + ISO_TILE_H,
                                x + ISO_TILE_W - 1, y + ISO_TILE_H + side_h - 1),
                               fill=shaded)
    output.convert("RGBA").save(out_path, "PNG", optimize=True)


def build_isometric(height_path: Path, block_path: Path, atlas_path: Path,
                    cols: int, rows: int, sea_level: int, max_height: int) -> Path:
    """Render isometric 3D view as a static PNG (no WebGL needed)."""
    if not height_path.is_file() or not block_path.is_file():
        return None

    out_w, out_h = _iso_size(cols, rows, max_height)
    out_path = height_path.with_name(height_path.stem.replace("-h", "-iso") + ".png")
    tiles = native.tile_table(atlas_path)
    if not native.render_isometric(height_path, block_path, tiles, cols, rows,
                                   sea_level, max_height, out_path):
        _iso_pillow(height_path, block_path, tiles, cols, rows, sea_level,
                    max_height, out_path, out_w, out_h)
    log.info("worldmap: isometric %s (%dx%d -> %dx%d, %s)",
             out_path.name, cols, rows, out_w, out_h,
             "native" if native.available() else "pillow")
    return out_path
