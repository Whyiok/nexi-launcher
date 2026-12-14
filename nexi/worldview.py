"""Native 3D preview of a Minecraft save.

The launcher can show a save as a real 3D world: every block is drawn with the
geometry and the texture the game itself uses (torches are thin posts, stairs
are two boxes, plants are crossed planes), faces buried between neighbours are
dropped, and ambient occlusion plus the sun direction shade the result. This is
what the panel shows first because it is ready in seconds; plugins can add a
slower, full-detail render of the same save.

How it works:

* The world is cut into 32x32 block tiles. ``world_info`` picks a centre with
  real terrain once; ``build_tile`` meshes one tile on demand, so the viewer
  streams the area around the camera instead of loading the whole save.
* Each tile reads its own 2x2 chunks plus one chunk of padding on every side
  from the region files, so face culling, ambient occlusion and biome tints are
  exact at the tile border.
* Block states are copied into one flat grid, so culling and AO are simple
  index arithmetic instead of dictionary lookups.
* :mod:`nexi.blockmodels` turns every block state into faces; this module
  places them, culls hidden ones, computes AO and biome tints, and writes the
  vertices as a binary buffer for the WebGL2 viewer.
* Hidden faces on a tile edge are also written as a "skirt", so the viewer can
  close the border with a wall while the neighbouring tile is still loading
  instead of showing a hole into the void.
* The tiles, the translucent meshes and the texture arrays are cached on disk
  and keyed by the region timestamps, so reopening a world is instant.
"""

from __future__ import annotations

import array
import hashlib
import json
import math
import struct
import threading
import time
from pathlib import Path

from . import blockassets, blockmodels, config, media
from .logging_setup import log
from .worldmap import (_decompress, _frame, _read_root, _unpack_heights)

CACHE_DIR = config.DATA_DIR / "worldmaps" / "preview"
CACHE_VERSION = 15

# Floats per mesher vertex: position (3), uv (2), layer, colour (3), emissive
# flag and the layer's animation frame count.
VERTEX_FLOATS = 11
VERTEX_BYTES = VERTEX_FLOATS * 4

TIME_BUDGET = 40.0          # seconds; the panel shows a progress hint

# Minecraft-style per-vertex ambient occlusion: 0 = fully occluded corner.
AO_LIGHT = (0.42, 0.6, 0.8, 1.0)

# Sun direction used by the WebGL shadow pass (normalised on the JS side).
SUN = (-0.45, 1.0, 0.35)

DIRECTIONS = blockmodels.DIRECTIONS

# Vanilla grass/foliage/water colours per biome (approximate, sampled from the
# game's colour maps). Missing biomes fall back to the first entry.
DEFAULT_TINTS = ((145, 189, 89), (119, 171, 47), (63, 118, 228))
BIOME_TINTS = {
    "plains": ((145, 189, 89), (119, 171, 47), (63, 118, 228)),
    "sunflower_plains": ((145, 189, 89), (119, 171, 47), (63, 118, 228)),
    "forest": ((121, 192, 90), (89, 174, 48), (63, 118, 228)),
    "flower_forest": ((121, 192, 90), (89, 174, 48), (63, 118, 228)),
    "birch_forest": ((136, 187, 103), (107, 169, 65), (63, 118, 228)),
    "old_growth_birch_forest": ((136, 187, 103), (107, 169, 65), (63, 118, 228)),
    "dark_forest": ((80, 122, 50), (89, 174, 48), (63, 118, 228)),
    "taiga": ((134, 184, 127), (104, 164, 100), (63, 118, 228)),
    "old_growth_pine_taiga": ((134, 184, 127), (104, 164, 100), (63, 118, 228)),
    "old_growth_spruce_taiga": ((134, 184, 127), (104, 164, 100), (63, 118, 228)),
    "snowy_taiga": ((128, 180, 151), (96, 161, 123), (57, 56, 201)),
    "snowy_plains": ((128, 180, 151), (96, 161, 123), (57, 56, 201)),
    "ice_spikes": ((128, 180, 151), (96, 161, 123), (57, 56, 201)),
    "grove": ((128, 180, 151), (96, 161, 123), (57, 56, 201)),
    "snowy_slopes": ((128, 180, 151), (96, 161, 123), (57, 56, 201)),
    "frozen_peaks": ((128, 180, 151), (96, 161, 123), (57, 56, 201)),
    "jagged_peaks": ((128, 180, 151), (96, 161, 123), (57, 56, 201)),
    "stony_peaks": ((154, 190, 139), (130, 172, 123), (63, 118, 228)),
    "windswept_hills": ((138, 182, 137), (109, 163, 107), (63, 118, 228)),
    "windswept_gravelly_hills": ((138, 182, 137), (109, 163, 107), (63, 118, 228)),
    "windswept_forest": ((138, 182, 137), (109, 163, 107), (63, 118, 228)),
    "desert": ((191, 183, 85), (174, 164, 42), (63, 118, 228)),
    "savanna": ((191, 183, 85), (174, 164, 42), (63, 118, 228)),
    "savanna_plateau": ((191, 183, 85), (174, 164, 42), (63, 118, 228)),
    "windswept_savanna": ((191, 183, 85), (174, 164, 42), (63, 118, 228)),
    "badlands": ((144, 129, 77), (158, 129, 77), (63, 118, 228)),
    "eroded_badlands": ((144, 129, 77), (158, 129, 77), (63, 118, 228)),
    "wooded_badlands": ((144, 129, 77), (158, 129, 77), (63, 118, 228)),
    "jungle": ((89, 201, 60), (48, 187, 11), (63, 118, 228)),
    "sparse_jungle": ((89, 201, 60), (48, 187, 11), (63, 118, 228)),
    "bamboo_jungle": ((89, 201, 60), (48, 187, 11), (63, 118, 228)),
    "swamp": ((106, 112, 57), (106, 112, 57), (97, 123, 100)),
    "mangrove_swamp": ((106, 112, 57), (141, 177, 39), (58, 122, 106)),
    "mushroom_fields": ((85, 201, 63), (43, 187, 15), (63, 118, 228)),
    "cherry_grove": ((182, 219, 98), (182, 219, 98), (94, 158, 235)),
    "meadow": ((131, 187, 109), (99, 169, 72), (63, 118, 228)),
    "ocean": ((142, 185, 113), (113, 167, 77), (63, 118, 228)),
    "deep_ocean": ((142, 185, 113), (113, 167, 77), (63, 118, 228)),
    "warm_ocean": ((142, 185, 113), (113, 167, 77), (67, 213, 238)),
    "lukewarm_ocean": ((142, 185, 113), (113, 167, 77), (69, 173, 242)),
    "deep_lukewarm_ocean": ((142, 185, 113), (113, 167, 77), (69, 173, 242)),
    "cold_ocean": ((142, 185, 113), (113, 167, 77), (61, 87, 214)),
    "deep_cold_ocean": ((142, 185, 113), (113, 167, 77), (61, 87, 214)),
    "frozen_ocean": ((128, 180, 151), (96, 161, 123), (57, 56, 201)),
    "deep_frozen_ocean": ((128, 180, 151), (96, 161, 123), (57, 56, 201)),
    "river": ((142, 185, 113), (113, 167, 77), (63, 118, 228)),
    "frozen_river": ((128, 180, 151), (96, 161, 123), (57, 56, 201)),
    "beach": ((142, 185, 113), (113, 167, 77), (63, 118, 228)),
    "snowy_beach": ((128, 180, 151), (96, 161, 123), (57, 56, 201)),
    "stony_shore": ((138, 182, 137), (109, 163, 107), (63, 118, 228)),
    "the_end": ((113, 178, 126), (113, 178, 126), (63, 118, 228)),
    "nether_wastes": ((191, 183, 85), (174, 164, 42), (144, 60, 30)),
    "crimson_forest": ((191, 183, 85), (174, 164, 42), (144, 60, 30)),
    "warped_forest": ((191, 183, 85), (174, 164, 42), (70, 130, 140)),
    "soul_sand_valley": ((191, 183, 85), (174, 164, 42), (144, 60, 30)),
    "basalt_deltas": ((191, 183, 85), (174, 164, 42), (144, 60, 30)),
}


def _short(name: str) -> str:
    return (name or "").split(":")[-1].strip().lower()


class _TintTable:
    """Per-biome grass/foliage/water colours referenced by column."""

    def __init__(self):
        self.colors = [DEFAULT_TINTS]
        self.ids = {"": 0}

    def index(self, biome: str) -> int:
        name = _short(biome)
        found = self.ids.get(name)
        if found is not None:
            return found
        colors = BIOME_TINTS.get(name, DEFAULT_TINTS)
        found = len(self.colors)
        self.colors.append(colors)
        self.ids[name] = found
        return found


# ------------------------------------------------------------------ regions

class _RegionReader:
    """Random access to the chunks of one ``r.x.z.mca`` file."""

    def __init__(self, path: Path):
        self.path = path
        try:
            self.handle = open(path, "rb")
            self.header = self.handle.read(4096)
        except OSError:
            self.handle = None
            self.header = b""

    def close(self):
        if self.handle:
            try:
                self.handle.close()
            except OSError:
                pass
            self.handle = None

    def chunk(self, chunk_x: int, chunk_z: int):
        """Raw NBT of a chunk, or ``None`` when it was never generated."""
        if not self.handle or len(self.header) < 4096:
            return None
        local_x = chunk_x & 31
        local_z = chunk_z & 31
        slot = (local_x + local_z * 32) * 4
        entry = int.from_bytes(self.header[slot:slot + 4], "big")
        offset = entry >> 8
        if offset < 2:
            return None
        try:
            self.handle.seek(offset * 4096)
            head = self.handle.read(5)
            if len(head) < 5:
                return None
            length = int.from_bytes(head[:4], "big")
            compression = head[4]
            payload = self.handle.read(max(0, length - 1))
        except OSError:
            return None
        if length <= 1:
            return None
        raw = _decompress(payload, compression)
        if not raw:
            return None
        try:
            return _read_root(raw)
        except (ValueError, struct.error, IndexError):
            return None


def _open_regions(region_dir: Path):
    readers = {}
    for path in region_dir.glob("r.*.*.mca"):
        parts = path.stem.split(".")
        if len(parts) != 3:
            continue
        try:
            key = (int(parts[1]), int(parts[2]))
        except ValueError:
            continue
        readers[key] = _RegionReader(path)
    return readers


def _chunk_level(nbt):
    if not isinstance(nbt, dict):
        return None
    level = nbt.get("Level")
    return level if isinstance(level, dict) else nbt


def _sections(level):
    sections = level.get("sections")
    if not isinstance(sections, list):
        return []
    out = []
    for index, section in enumerate(sections):
        if not isinstance(section, dict):
            continue
        raw_y = section.get("Y")
        try:
            section_y = int(raw_y) if raw_y is not None else index
        except (TypeError, ValueError):
            section_y = index
        out.append((section_y, section))
    out.sort(key=lambda item: item[0])
    return out


def _chunk_tops(level, sections):
    """Absolute top of every column (first block above the surface)."""
    min_y = sections[0][0] * 16 if sections else 0
    raw_y = level.get("yPos")
    if raw_y is not None:
        try:
            # 1.18+ stores the heightmaps relative to the chunk's bottom
            # section, which is not the same as its lowest non-empty one.
            min_y = int(raw_y) * 16
        except (TypeError, ValueError):
            pass
    maps = level.get("Heightmaps")
    if isinstance(maps, dict):
        for key in ("MOTION_BLOCKING", "WORLD_SURFACE", "OCEAN_FLOOR"):
            raw = maps.get(key)
            if isinstance(raw, bytes) and raw:
                values = _unpack_heights(raw)
                if values:
                    return [min_y + value for value in values], min_y
    # No height map: fall back to the top non-air block of each column.
    tops = [min_y] * 256
    for section_y, section in sections:
        states = section.get("block_states")
        if not isinstance(states, dict):
            continue
        palette = states.get("palette") or []
        for name in (entry.get("Name") for entry in palette):
            if name and "air" not in name:
                break
        else:
            continue
        data = states.get("data")
        if len(palette) <= 1:
            values = [0] * 4096 if palette else []
        elif isinstance(data, bytes) and data:
            values = _unpack_indices(data, max(4, (len(palette) - 1).bit_length()), 4096)
        else:
            continue
        for index, value in enumerate(values):
            if value >= len(palette):
                continue
            name = (palette[value] or {}).get("Name") or ""
            if "air" in name:
                continue
            column = (index % 256)
            if section_y * 16 + (index // 256) + 1 > tops[column]:
                tops[column] = section_y * 16 + (index // 256) + 1
    return tops, min_y


def _unpack_indices(data: bytes, bits: int, count: int):
    """Palette indices packed into 64-bit words, exactly like Minecraft."""
    per_long = 64 // bits
    mask = (1 << bits) - 1
    words = struct.unpack(f">{len(data) // 8}Q", data)
    values = [0] * count
    words_len = len(words)
    for index in range(count):
        word_index = index // per_long
        if word_index >= words_len:
            break
        values[index] = (words[word_index] >> ((index % per_long) * bits)) & mask
    return values


def _biome_name(level, sections, block_x, block_y, block_z, cache=None):
    section_index = block_y >> 4
    for section_y, section in sections:
        if section_y != section_index:
            continue
        biomes = section.get("biomes")
        if not isinstance(biomes, dict):
            return ""
        palette = biomes.get("palette") or []
        if not palette:
            return ""
        if len(palette) == 1:
            return str(palette[0])
        data = biomes.get("data")
        if not isinstance(data, bytes) or not data:
            return ""
        values = None
        if cache is not None:
            values = cache.get(id(section))
        if values is None:
            bits = max(1, (len(palette) - 1).bit_length())
            values = _unpack_indices(data, bits, 64)
            if cache is not None:
                cache[id(section)] = values
        local_x = (block_x & 15) >> 2
        local_y = (block_y & 15) >> 2
        local_z = (block_z & 15) >> 2
        index = local_y * 16 + local_z * 4 + local_x
        if index >= len(values):
            return ""
        value = values[index]
        return str(palette[value]) if value < len(palette) else ""
    return ""


# ------------------------------------------------------------------- mesher

def _mesh(width, depth, height, ids, solid, same, wet, fluid, palette,
          fill_table, tint_grid, tint_table, library, deadline, world_x,
          world_z, y0):
    """Turn one tile's block grid into opaque, translucent and skirt meshes.

    The grid has one chunk of padding on every side, which is used for face
    culling and ambient occlusion; only the inner two chunks are drawn. Faces
    on the inner boundary that the padding hides are also written as ``skirt``
    geometry (one buffer per compass side), so the viewer can close the tile
    edge with a wall while the neighbouring tile is still loading. Without it
    a half-streamed map would show holes straight into the void.
    """
    atlas = library.atlas
    layer = atlas.layer
    alpha_mode = atlas.alpha_mode
    y_step = width * depth
    steps = {
        0: -y_step, 1: y_step, 2: -width, 3: width, 4: 1, 5: -1,
    }
    side_of_step = {2: "north", 3: "south", 4: "east", 5: "west"}

    opaque = array.array("f")
    trans = array.array("f")
    skirts = {name: array.array("f") for name in ("north", "south", "east", "west")}
    skirt_trans = {name: array.array("f") for name in ("north", "south", "east", "west")}
    opaque_faces = 0
    trans_faces = 0
    # Every block state of this tile is turned into flat, ready-to-emit rows
    # once: texture layers, alpha mode and emissive flags are looked up per
    # state instead of per face, which is most of the mesher's dictionary work.
    prepared = {}
    # Waterlogged blocks and underwater plants hold a full cell of water that
    # has no block of its own. It is drawn here, once per tile, so the fluid
    # stays continuous and the plant is not boxed in by neighbouring faces.
    water_state = library.state("minecraft:water", {})
    water_top = float(water_state.fluid_top)
    water_rows = []
    for face in water_state.faces:
        ref = face[4]
        emissive = face[8]
        water_rows.append((
            face[0], face[1], float(layer(ref)), face[3], face[5],
            1.0 if emissive else face[6], face[7],
            1.0 if emissive else 0.0,
            float(atlas.frame_count(ref)),
        ))
    air_state = [state.name in ("air", "cave_air", "void_air")
                 for state in palette]

    def surface_height(cell_index):
        """Height a fluid cell actually renders at, in 1/16ths of a block.

        The exposed top of a fluid sits at the height baked into its block
        state; a cell with more of the same fluid (or a ceiling) above it is
        stretched to the full block, so a column of water has no seams.
        """
        state_id = ids[cell_index]
        state = palette[state_id]
        if state.fluid:
            height = float(state.fluid_top)
            lava = state.fluid == "lava"
        elif fill_table[state_id]:
            # Waterlogged blocks and plants hold a full cell of water.
            height = water_top
            lava = False
        else:
            return 0.0
        above = cell_index + y_step
        if lava:
            if solid[above] or fluid[above] == 2:
                return 16.0
        elif wet[cell_index] and (solid[above] or wet[above]):
            return 16.0
        return height

    # Which liquid every palette state holds: 1 water (including waterlogged
    # cells and underwater plants), 2 lava, 0 anything else.
    state_kind = [0] * len(palette)
    for state_index, state in enumerate(palette):
        if state.fluid:
            state_kind[state_index] = 2 if state.fluid == "lava" else 1
        elif fill_table[state_index]:
            state_kind[state_index] = 1

    def corner_height(cell_index, dx, dz, own, kind):
        """Height of one surface corner, averaging the liquids that touch it.

        Like the game, the surface is interpolated between cells instead of
        being a flat plate per block. Cells of another liquid or of no liquid
        are simply left out of the average, so two neighbouring cells always
        compute the corner they share the same way and the surface cannot
        crack between them.
        """
        total = 0.0
        count = 0
        for ax in (dx - 1, dx):
            for az in (dz - 1, dz):
                neighbour = cell_index + ax + az * width
                if state_kind[ids[neighbour]] != kind:
                    continue
                total += surface_height(neighbour)
                count += 1
        return total / count if count else own

    x_start = 16
    x_end = width - 16
    z_start = 16
    z_end = depth - 16
    last_x = x_end - 1
    last_z = z_end - 1

    for y in range(1, height - 1):
        row_base = y * y_step
        for z in range(z_start, z_end):
            line = row_base + z * width
            edge_row = z == z_start or z == last_z
            for x in range(x_start, x_end):
                index = line + x
                state_id = ids[index]
                if not state_id:
                    continue
                edge_column = x == x_start or x == last_x
                is_edge = edge_column or edge_row
                if not is_edge and solid[index] and solid[index - 1] \
                        and solid[index + 1] and solid[index - width] \
                        and solid[index + width] and solid[index - y_step] \
                        and solid[index + y_step]:
                    # Buried solid cube: no face can be visible.
                    continue
                entry = prepared.get(state_id)
                if entry is None:
                    state = palette[state_id]
                    rows = []
                    for face in state.faces:
                        ref = face[4]
                        emissive = face[8]
                        rows.append((
                            face[0], face[1], float(layer(ref)), face[3],
                            face[5], 1.0 if emissive else face[6], face[7],
                            1.0 if emissive else 0.0,
                            alpha_mode(ref) == "translucent",
                            float(atlas.frame_count(ref)),
                        ))
                    entry = (state.same_cull, rows, state.fluid)
                    prepared[state_id] = entry
                same_cull, faces, fluid_kind = entry
                if not faces:
                    continue
                is_water = fluid_kind == "water"
                is_lava = fluid_kind == "lava"
                column_tint = tint_grid[(z * width) + x]
                grass, foliage, water = tint_table[column_tint]
                base_x = world_x + (x - 16)
                base_y = y0 + (y - 1)
                base_z = world_z + (z - 16)
                # A fluid surface is not a flat plate: its four corners are
                # averaged with the neighbouring liquid cells, so a flowing
                # step or a fall edge slopes like in the game. Cells with more
                # of the same liquid, or a ceiling, above them stay full
                # blocks: their top is hidden and must stay level with the
                # cell stacked on top of it.
                own_height = surface_height(index)
                corners = None
                if is_water or is_lava or fill_table[state_id]:
                    above = index + y_step
                    if is_lava:
                        sealed = solid[above] or fluid[above] == 2
                    else:
                        sealed = solid[above] or wet[above]
                    if sealed:
                        corners = (16.0, 16.0, 16.0, 16.0)
                    else:
                        kind = 2 if is_lava else 1
                        corners = [corner_height(index, dx, dz, own_height,
                                                 kind)
                                   for dz in (0, 1) for dx in (0, 1)]
                for face in faces:
                    verts, uvs, texture_layer, cull, tint_kind, shade, \
                        offsets, flag, translucent, anim = face
                    side = None
                    if cull >= 0:
                        neighbour = index + steps[cull]
                        if is_water:
                            # Water is one liquid, whatever the state name or
                            # the block filling the cell (kelp, a waterlogged
                            # slab): no face is drawn inside the fluid. Where
                            # a flowing step drops, the taller cell keeps its
                            # side face so the level is not clipping a hole.
                            hidden = solid[neighbour] or (
                                wet[neighbour]
                                and surface_height(neighbour) >= own_height)
                            if cull == 1 and not air_state[ids[neighbour]]:
                                # A full-height surface would sit right on the
                                # bottom of ice, glass or a plant above it.
                                hidden = True
                        elif is_lava:
                            if cull == 0 or cull == 1:
                                # Stacked cells always share the plane between
                                # them, whatever height the surface cell has.
                                hidden = solid[neighbour] or fluid[neighbour] == 2
                            else:
                                hidden = solid[neighbour] or (
                                    fluid[neighbour] == 2
                                    and surface_height(neighbour) >= own_height)
                        else:
                            hidden = solid[neighbour] or (
                                same_cull and same[index]
                                and same[neighbour] == same[index])
                        if hidden:
                            if is_edge:
                                name = side_of_step.get(cull)
                                if name and (
                                        (cull == 5 and x == x_start)
                                        or (cull == 4 and x == last_x)
                                        or (cull == 2 and z == z_start)
                                        or (cull == 3 and z == last_z)):
                                    side = name
                            if side is None:
                                continue
                    if side is None:
                        lights = (shade, shade, shade, shade) if offsets is None \
                            else _vertex_lights(index, offsets, solid, width,
                                                y_step, shade)
                        if translucent:
                            target = trans
                            trans_faces += 1
                        else:
                            target = opaque
                            opaque_faces += 1
                    else:
                        # The wall of a cut-away tile edge: flat shading, no
                        # ambient occlusion, so it reads as a clean slice.
                        target = (skirt_trans if translucent else skirts)[side]
                        lights = (shade, shade, shade, shade)
                    if tint_kind == 1:
                        tint = grass
                    elif tint_kind == 2:
                        tint = foliage
                    elif tint_kind == 3:
                        tint = water
                    else:
                        tint = (255, 255, 255)
                    red = tint[0] / 255.0
                    green = tint[1] / 255.0
                    blue = tint[2] / 255.0
                    for corner in (0, 1, 2, 0, 2, 3):
                        vx, vy, vz = verts[corner]
                        u, v = uvs[corner]
                        light = lights[corner]
                        if corners is None:
                            height = vy
                        elif vy:
                            height = corners[(1 if vx >= 8 else 0)
                                             + (2 if vz >= 8 else 0)]
                        else:
                            height = 0.0
                        target.extend((
                            base_x + vx / 16.0,
                            base_y + height / 16.0,
                            base_z + vz / 16.0,
                            u / 16.0,
                            v / 16.0,
                            texture_layer,
                            red * light,
                            green * light,
                            blue * light,
                            flag,
                            anim,
                        ))

                if fill_table[state_id]:
                    # Kelp, seagrass and waterlogged blocks: the cell is a full
                    # block of water in the game. Draw its faces where the
                    # water body ends; the plant model sits inside it.
                    for face in water_rows:
                        verts, uvs, texture_layer, cull, _tint, shade, \
                            _offsets, flag, anim = face
                        side = None
                        if cull >= 0:
                            neighbour = index + steps[cull]
                            if solid[neighbour] or (wet[neighbour]
                                    and surface_height(neighbour)
                                    >= own_height) \
                                    or (cull == 1
                                        and not air_state[ids[neighbour]]):
                                if is_edge:
                                    name = side_of_step.get(cull)
                                    if name and (
                                            (cull == 5 and x == x_start)
                                            or (cull == 4 and x == last_x)
                                            or (cull == 2 and z == z_start)
                                            or (cull == 3 and z == last_z)):
                                        side = name
                                if side is None:
                                    continue
                        if side is None:
                            target = trans
                        else:
                            target = skirt_trans[side]
                        trans_faces += 1
                        light = shade
                        for corner in (0, 1, 2, 0, 2, 3):
                            vx, vy, vz = verts[corner]
                            u, v = uvs[corner]
                            height = corners[(1 if vx >= 8 else 0)
                                             + (2 if vz >= 8 else 0)] \
                                if vy else 0.0
                            target.extend((
                                base_x + vx / 16.0,
                                base_y + height / 16.0,
                                base_z + vz / 16.0,
                                u / 16.0,
                                v / 16.0,
                                texture_layer,
                                water[0] / 255.0 * light,
                                water[1] / 255.0 * light,
                                water[2] / 255.0 * light,
                                flag,
                                anim,
                            ))

        if y % 8 == 0 and time.monotonic() > deadline:
            log.warning("worldview: mesh time budget reached at y=%s", y)
            break

    return {
        "opaque": opaque.tobytes(),
        "trans": trans.tobytes(),
        "skirts": {name: data.tobytes() for name, data in skirts.items()},
        "skirtTrans": {name: data.tobytes()
                       for name, data in skirt_trans.items()},
        "opaqueFaces": opaque_faces,
        "transFaces": trans_faces,
    }


def _vertex_lights(index, offsets, solid, width, y_step, shade):
    """Ambient occlusion for the four corners of one face."""
    lights = []
    for offset in offsets:
        dx1, dy1, dz1, dx2, dy2, dz2, dx3, dy3, dz3 = offset
        side1 = solid[index + dx1 + dz1 * width + dy1 * y_step]
        side2 = solid[index + dx2 + dz2 * width + dy2 * y_step]
        if side1 and side2:
            level = 0
        else:
            corner = solid[index + dx3 + dz3 * width + dy3 * y_step]
            level = 3 - (side1 + side2 + corner)
        lights.append(shade * AO_LIGHT[level])
    return lights


# ------------------------------------------------------------------- build

TILE_CHUNKS = 2             # 2x2 chunks = 32x32 blocks per streamed tile
TILE_BLOCKS = TILE_CHUNKS * 16


def _cache_stamp(paths):
    parts = []
    for path in paths:
        try:
            stat = path.stat()
        except OSError:
            continue
        parts.append(f"{path.name}:{stat.st_size}:{int(stat.st_mtime)}")
    return hashlib.sha1("|".join(sorted(parts)).encode()).hexdigest()[:16]


def _pick_centre(frame, region_dir):
    """A generated chunk with real terrain, close to the middle of the map.

    Region headers alone are not enough: a save can have plenty of region
    files while the chunk in the middle of its footprint is an empty void
    chunk (or the built area sits in a corner). The closest candidates are
    therefore opened and scored by how many of their columns have blocks, so
    the preview lands on the part of the world that was actually played.
    """
    min_x, min_z, max_x, max_z = frame["bounds"]
    target_x = (min_x + max_x) // 2
    target_z = (min_z + max_z) // 2

    candidates = []
    for path in region_dir.glob("r.*.*.mca"):
        parts = path.stem.split(".")
        if len(parts) != 3:
            continue
        try:
            region_x = int(parts[1])
            region_z = int(parts[2])
            with open(path, "rb") as handle:
                header = handle.read(4096)
        except (OSError, ValueError):
            continue
        if len(header) < 4096:
            continue
        for slot in range(1024):
            entry = int.from_bytes(header[slot * 4:slot * 4 + 4], "big")
            if entry >> 8 < 2:
                continue
            chunk_x = region_x * 32 + (slot & 31)
            chunk_z = region_z * 32 + (slot >> 5)
            dx = chunk_x * 16 + 8 - target_x
            dz = chunk_z * 16 + 8 - target_z
            candidates.append((dx * dx + dz * dz, chunk_x, chunk_z))
    if not candidates:
        return target_x // 16, target_z // 16
    candidates.sort()

    readers = _open_regions(region_dir)
    try:
        best = None
        best_score = 0
        # Empty chunks are cheap to read, so walk outwards from the middle
        # until a chunk with real terrain shows up. A dense chunk (every
        # column built) stops the search immediately, which is the usual case.
        for _distance, chunk_x, chunk_z in candidates[:512]:
            reader = readers.get((chunk_x >> 5, chunk_z >> 5))
            if not reader:
                continue
            nbt = reader.chunk(chunk_x, chunk_z)
            level = _chunk_level(nbt) if nbt else None
            if not level:
                continue
            sections = _sections(level)
            if not sections:
                continue
            tops, min_y = _chunk_tops(level, sections)
            score = sum(1 for value in tops if value > min_y)
            if score > best_score:
                best = (chunk_x, chunk_z)
                best_score = score
                if score >= 192:
                    break
        if best and best_score > 0:
            return best
    finally:
        for reader in readers.values():
            reader.close()
    if candidates:
        return candidates[0][1], candidates[0][2]
    return target_x // 16, target_z // 16


def _read_chunks(region_dir, min_cx, min_cz, size_chunks):
    """Read the chunks of one square window; missing chunks are skipped."""
    readers = _open_regions(region_dir)
    chunks = {}
    try:
        for chunk_z in range(min_cz, min_cz + size_chunks):
            for chunk_x in range(min_cx, min_cx + size_chunks):
                reader = readers.get((chunk_x >> 5, chunk_z >> 5))
                if not reader:
                    continue
                nbt = reader.chunk(chunk_x, chunk_z)
                level = _chunk_level(nbt) if nbt else None
                if not level:
                    continue
                sections = _sections(level)
                if not sections:
                    continue
                tops, min_y = _chunk_tops(level, sections)
                chunks[(chunk_x, chunk_z)] = (level, sections, tops, min_y)
    finally:
        for reader in readers.values():
            reader.close()
    return chunks


def _fill_grid(library, chunks, min_cx, min_cz, size_chunks, y0, height):
    """Copy block states into one flat padded grid for fast meshing."""
    grid_width = (size_chunks + 2) * 16
    grid_depth = grid_width
    grid_height = height + 2
    cells = grid_width * grid_depth * grid_height
    ids = array.array("H", bytes(cells * 2))

    tint_table = _TintTable()
    tint_grid = bytearray(grid_width * grid_depth)
    id_map = {}
    # The ids array is a zero-filled "air" grid, so index 0 has to be a dummy
    # entry: otherwise the first real state of a fully solid section (a deep
    # stone section has no air in its palette at all) would take index 0 and be
    # skipped as air, leaving a hole in the terrain.
    air_state = library.state("minecraft:air", {})
    palette = [air_state]
    id_map[id(air_state)] = 0
    water_table = bytearray((0,))
    fill_table = bytearray((0,))
    fluid_table = bytearray((0,))

    def global_id(state, props):
        found = id_map.get(id(state))
        if found is None:
            found = len(palette)
            id_map[id(state)] = found
            palette.append(state)
            wet = blockmodels.holds_water(state.name, props)
            water_table.append(1 if wet else 0)
            fill_table.append(1 if wet and state.fluid != "water" else 0)
            if state.fluid == "water":
                fluid_table.append(1)
            elif state.fluid == "lava":
                fluid_table.append(2)
            else:
                fluid_table.append(0)
        return found

    biome_cache = {}
    for (chunk_x, chunk_z), (level, sections, tops, min_y) in chunks.items():
        x0 = chunk_x * 16 - min_cx * 16
        z0 = chunk_z * 16 - min_cz * 16
        for local_z in range(16):
            for local_x in range(16):
                top = tops[local_z * 16 + local_x] - 1
                biome = _biome_name(level, sections,
                                    chunk_x * 16 + local_x, top,
                                    chunk_z * 16 + local_z, biome_cache)
                tint_id = tint_table.index(biome)
                tint_grid[(z0 + local_z) * grid_width + (x0 + local_x)] = tint_id
        for section_y, section in sections:
            section_base = section_y * 16
            if section_base + 16 <= y0 or section_base >= y0 + height:
                continue
            states = section.get("block_states")
            if not isinstance(states, dict):
                continue
            entries = states.get("palette") or []
            if not entries:
                continue
            gids = []
            for entry in entries:
                name = (entry or {}).get("Name") or "minecraft:air"
                props = (entry or {}).get("Properties") or {}
                info = library.state(name, props)
                gids.append(global_id(info, props))
            if len(entries) == 1:
                section_ids = array.array("H", [gids[0]]) * 4096
            else:
                data = states.get("data")
                if not isinstance(data, bytes) or not data:
                    continue
                bits = max(4, (len(entries) - 1).bit_length())
                values = _unpack_indices(data, bits, 4096)
                section_ids = array.array(
                    "H", map(gids.__getitem__, values))
            local_low = max(section_base, y0)
            local_high = min(section_base + 16, y0 + height)
            for local_y in range(local_low - section_base,
                                 local_high - section_base):
                grid_y = local_y + section_base - y0 + 1
                src_base = local_y * 256
                for local_z in range(16):
                    src = src_base + local_z * 16
                    dst = ((grid_y * grid_depth + (z0 + local_z))
                           * grid_width + x0)
                    ids[dst:dst + 16] = section_ids[src:src + 16]

    solid_table = bytes(
        1 if (state.opaque and state.full_cube and not state.fluid) else 0
        for state in palette)
    solid = bytearray(map(solid_table.__getitem__, ids))
    water = bytearray(map(water_table.__getitem__, ids))
    fluid = bytearray(map(fluid_table.__getitem__, ids))
    groups = {}
    same_table = array.array("H", (
        groups.setdefault(state.qualified, len(groups) + 1)
        if state.same_cull else 0 for state in palette))
    same = array.array("H", map(same_table.__getitem__, ids))
    return {
        "width": grid_width, "depth": grid_depth, "height": grid_height,
        "ids": ids, "solid": solid, "same": same, "water": water,
        "fluid": fluid,
        "palette": palette, "fillTable": fill_table,
        "tintGrid": tint_grid, "tintColors": tint_table.colors,
    }


# ---------------------------------------------------------------- libraries

# One parsed ModelLibrary per client jar, reused by every tile. Keeping it
# gives the tiles a shared, monotonically growing texture-atlas numbering (a
# layer index means the same texture in every tile) and avoids re-reading the
# jar for each of the dozens of tiles a streamed map needs.
_LIBRARIES: dict[tuple, blockmodels.ModelLibrary] = {}
_LIBRARY_LOCK = threading.RLock()


def _library(jar, packs=()):
    try:
        stat = jar.stat()
        stamp = (int(stat.st_mtime), stat.st_size)
    except OSError:
        stamp = (0, 0)
    signature = blockassets._signature(list(packs))
    key = (str(jar), stamp, signature)
    with _LIBRARY_LOCK:
        library = _LIBRARIES.get(key)
        if library is None:
            library = blockmodels.ModelLibrary(jar, packs)
            _LIBRARIES[key] = library
            # A profile can change mods or packs while the launcher is open;
            # keep a few recent stacks instead of every version ever built.
            while len(_LIBRARIES) > 3:
                old_key = next(iter(_LIBRARIES))
                if old_key == key:
                    break
                old = _LIBRARIES.pop(old_key)
                try:
                    old.close()
                except Exception:
                    pass
        return library


def close_libraries():
    """Release the cached client jars (called when the launcher quits)."""
    with _LIBRARY_LOCK:
        for library in _LIBRARIES.values():
            try:
                library.close()
            except Exception:
                pass
        _LIBRARIES.clear()


# ---------------------------------------------------------------- world info

INFO_VERSION = 2


def world_info(world_path, version="", jar=None, packs=()):
    """Centre, vertical range and settings shared by every streamed tile.

    ``packs`` are the profile's enabled resource packs and mod jars, so modded
    blocks can be measured and cached separately from a vanilla-only map.
    """
    world_path = Path(world_path)
    region_dir = world_path / "region"
    frame = _frame(world_path)
    if not frame:
        return {"ok": False,
                "error": "This world has no generated terrain yet."}
    if jar is None:
        from . import mctex
        jar = mctex.find_version_jar(version)
    if not jar:
        return {"ok": False,
                "error": "No Minecraft client jar found for this version."}

    region_paths = sorted(region_dir.glob("r.*.*.mca"))
    if not region_paths:
        return {"ok": False,
                "error": "This world has no generated terrain yet."}
    stamp = _cache_stamp(region_paths)
    try:
        jar_stamp = int(jar.stat().st_mtime)
    except OSError:
        jar_stamp = 0
    version_key = hashlib.sha1((version or "any").encode()).hexdigest()[:8]
    assets_key = blockassets._signature(list(packs))
    key = (f"info-{frame['name'][:40]}-{stamp}-{version_key}-{jar_stamp}"
           f"-{assets_key}")
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    path = CACHE_DIR / f"{key}.json"
    if path.is_file():
        try:
            cached = json.loads(path.read_text(encoding="utf-8"))
            if cached.get("cache") == INFO_VERSION:
                cached["cached"] = True
                return cached
        except (OSError, ValueError):
            pass

    centre_x, centre_z = _pick_centre(frame, region_dir)
    chunks = _read_chunks(region_dir, centre_x - 3, centre_z - 3, 7)
    tops = [value for _l, _s, values, _m in chunks.values()
            for value in values]
    if not tops:
        tops = [63]
    low = max(-64, min(tops) - 16)
    high = min(320, max(tops) + 24)
    if high - low < 48:
        middle = (low + high) // 2
        low = max(-64, middle - 32)
        high = min(320, middle + 32)
    surface = sorted(tops)[len(tops) // 2]

    info = {
        "ok": True,
        "cache": INFO_VERSION,
        "name": frame["name"],
        "tile": TILE_BLOCKS,
        "tileChunks": TILE_CHUNKS,
        "center": [centre_x * 16 + 8, surface, centre_z * 16 + 8],
        "centerChunk": [centre_x, centre_z],
        "bounds": list(frame["bounds"]),
        "surface": surface,
        "yRange": [low, high],
        "seaLevel": 63,
        "sun": list(SUN),
        "version": version,
        "cached": False,
    }
    try:
        path.write_text(json.dumps(info), encoding="utf-8")
    except OSError:
        log.exception("worldview: could not cache world info")
    return info


# ------------------------------------------------------------------- tiles

def build_tile(world_path, info, tx, tz, version="", jar=None, packs=()):
    """Build (or reuse) one 32x32 block tile of the world."""
    world_path = Path(world_path)
    region_dir = world_path / "region"
    if jar is None:
        from . import mctex
        jar = mctex.find_version_jar(version)
    if not jar:
        return {"ok": False,
                "error": "No Minecraft client jar found for this version."}

    min_cx = tx * TILE_CHUNKS - 1
    min_cz = tz * TILE_CHUNKS - 1
    region_paths = sorted({
        path for chunk_x in range(min_cx, min_cx + TILE_CHUNKS + 2)
        for chunk_z in range(min_cz, min_cz + TILE_CHUNKS + 2)
        for path in [region_dir / f"r.{chunk_x >> 5}.{chunk_z >> 5}.mca"]
        if path.is_file()
    })
    stamp = _cache_stamp(region_paths)
    try:
        jar_stamp = int(jar.stat().st_mtime)
    except OSError:
        jar_stamp = 0
    key = (f"tile-{CACHE_VERSION}-{info.get('name', 'world')[:40]}-{stamp}"
           f"-{jar_stamp}-{blockassets._signature(list(packs))}-{tx}_{tz}")
    key = hashlib.sha1(key.encode()).hexdigest()[:24]
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    meta_path = CACHE_DIR / f"{key}.json"
    paths = {name: CACHE_DIR / f"{key}-{name}.bin"
             for name in ("opaque", "trans", "skirt", "skirtTrans", "atlas")}

    if meta_path.is_file():
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            meta = None
        if meta and meta.get("cache") == CACHE_VERSION:
            if meta.get("empty"):
                return {"ok": True, "meta": meta, "paths": paths,
                        "cached": True}
            if paths["opaque"].is_file() and paths["atlas"].is_file():
                return {"ok": True, "meta": meta, "paths": paths,
                        "cached": True}

    started = time.monotonic()
    with _LIBRARY_LOCK:
        library = _library(jar, packs)
        chunks = _read_chunks(region_dir, min_cx, min_cz, TILE_CHUNKS + 2)
        lows = []
        highs = []
        for (chunk_x, chunk_z), (_level, _sections, tops, min_y) \
                in chunks.items():
            if not (tx * TILE_CHUNKS <= chunk_x
                    < tx * TILE_CHUNKS + TILE_CHUNKS):
                continue
            if not (tz * TILE_CHUNKS <= chunk_z
                    < tz * TILE_CHUNKS + TILE_CHUNKS):
                continue
            for value in tops:
                if value > min_y:
                    lows.append(value)
                    highs.append(value)
        if not lows:
            meta = {"cache": CACHE_VERSION, "tile": [tx, tz],
                    "empty": True}
            try:
                meta_path.write_text(json.dumps(meta), encoding="utf-8")
            except OSError:
                pass
            return {"ok": True, "meta": meta, "paths": paths,
                    "cached": False}

        # The vertical range is per tile: only the visible slice around this
        # tile's own terrain is meshed, so a flat area stays cheap while the
        # cut plane still sits far below anything that can be seen.
        y0 = max(-64, min(lows) - 48)
        high = min(320, max(highs) + 10)
        height = max(8, high - y0)
        grid = _fill_grid(library, chunks, min_cx, min_cz, TILE_CHUNKS,
                          y0, height)
        world_x = tx * TILE_BLOCKS
        world_z = tz * TILE_BLOCKS
        result = _mesh(
            grid["width"], grid["depth"], grid["height"], grid["ids"],
            grid["solid"], grid["same"], grid["water"], grid["fluid"],
            grid["palette"], grid["fillTable"], grid["tintGrid"],
            grid["tintColors"], library, started + TIME_BUDGET,
            world_x, world_z, y0)
        layers = library.atlas.save_binary(paths["atlas"])
        animated = library.atlas.animated()

    opaque_count = len(result["opaque"]) // VERTEX_BYTES
    trans_count = len(result["trans"]) // VERTEX_BYTES
    paths["opaque"].write_bytes(result["opaque"])
    if trans_count:
        paths["trans"].write_bytes(result["trans"])
    skirt_ranges = {}
    skirt_trans_ranges = {}
    for path_name, ranges, source in (
            ("skirt", skirt_ranges, "skirts"),
            ("skirtTrans", skirt_trans_ranges, "skirtTrans")):
        buffer = bytearray()
        start = 0
        for name in ("north", "south", "east", "west"):
            data = result[source][name]
            count = len(data) // VERTEX_BYTES
            ranges[name] = [start, count]
            start += count
            buffer += data
        if buffer:
            paths[path_name].write_bytes(bytes(buffer))
        elif paths[path_name].is_file():
            try:
                paths[path_name].unlink()
            except OSError:
                pass

    meta = {
        "cache": CACHE_VERSION,
        "tile": [tx, tz],
        "origin": [world_x, y0, world_z],
        "size": [TILE_BLOCKS, height, TILE_BLOCKS],
        "layers": layers,
        "animated": animated,
        "tilePixels": blockmodels.ATLAS_TILE,
        "vertices": opaque_count,
        "transVertices": trans_count,
        "faces": result["opaqueFaces"] + result["transFaces"],
        "skirt": skirt_ranges,
        "skirtTrans": skirt_trans_ranges,
        "empty": not (opaque_count or trans_count),
    }
    try:
        meta_path.write_text(json.dumps(meta), encoding="utf-8")
    except OSError:
        log.exception("worldview: could not cache tile metadata")
    log.info("worldview: tile %s,%s %s faces in %.1fs", tx, tz,
             meta["faces"], time.monotonic() - started)
    return {"ok": True, "meta": meta, "paths": paths, "cached": False}


def public_info(info):
    """JSON-safe description of the world for the streaming viewer."""
    if not info or not info.get("ok"):
        return {"ok": False, "error": (info or {}).get("error")
                or "Could not read this world's region files."}
    return {
        "ok": True,
        "mode": "native-tiles",
        "tile": info["tile"],
        "tileChunks": info["tileChunks"],
        "center": info["center"],
        "bounds": info.get("bounds"),
        "surface": info["surface"],
        "yRange": info["yRange"],
        "seaLevel": info.get("seaLevel", 63),
        "sun": info.get("sun"),
        "version": info.get("version", ""),
        "cached": bool(info.get("cached")),
    }


def public_tile(tile, tx, tz):
    """JSON-safe description of one built tile."""
    if not tile or not tile.get("ok"):
        return {"ok": False, "tile": [tx, tz],
                "error": (tile or {}).get("error")
                or "Could not read this part of the world."}
    meta = tile["meta"]
    if meta.get("empty"):
        return {"ok": True, "tile": [tx, tz], "empty": True,
                "cached": bool(tile.get("cached"))}
    paths = tile["paths"]
    return {
        "ok": True,
        "tile": [tx, tz],
        "origin": meta["origin"],
        "size": meta["size"],
        "layers": meta["layers"],
        "animated": bool(meta.get("animated")),
        "tilePixels": meta.get("tilePixels", blockmodels.ATLAS_TILE),
        "vertices": meta.get("vertices", 0),
        "transVertices": meta.get("transVertices", 0),
        "faces": meta.get("faces", 0),
        "skirt": meta.get("skirt", {}),
        "skirtTrans": meta.get("skirtTrans", {}),
        "empty": bool(meta.get("empty")),
        "meshUrl": media.url_for(paths["opaque"]),
        "transUrl": media.url_for(paths["trans"])
        if paths["trans"].is_file() else "",
        "skirtUrl": media.url_for(paths["skirt"])
        if paths["skirt"].is_file() else "",
        "skirtTransUrl": media.url_for(paths["skirtTrans"])
        if paths["skirtTrans"].is_file() else "",
        "atlasUrl": media.url_for(paths["atlas"]),
        "cached": bool(tile.get("cached")),
    }
