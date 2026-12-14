"""Block models for the native 3D world preview.

The preview must draw every block the way Minecraft does: a torch is a thin
post with a flame, a candle has a wick, a plant is two crossed planes, stairs
are two boxes. Re-implementing those shapes by hand would go stale on every
game update, so this module reads the models straight from the assets:

* ``assets/<namespace>/blockstates/<block>.json`` selects a model for a block
  state (variants or multipart),
* ``assets/<namespace>/models/block/<model>.json`` describes the boxes, faces,
  UVs and texture variables (with ``parent`` inheritance),
* ``assets/<namespace>/textures/...`` supplies the pixels.

Vanilla lives in the client jar; mods ship the same files inside their jars and
enabled resource packs override both, so the library reads a stack of sources
in exactly that priority. The first source that has a file wins, just like the
game's resource manager.

The result is a small list of faces per block state in 1/16-block units. The
mesher in :mod:`nexi.worldview` places those faces in the world; the WebGL
viewer paints them with the texture array built here.
"""

from __future__ import annotations

import hashlib
import io
import json
import math
import zipfile
from pathlib import Path

from PIL import Image

from .logging_setup import log

# The atlas is a 32x32 grid of 32 px tiles (1024 block textures). Vanilla uses
# at most a few hundred; the extra room covers resource packs and mods.
ATLAS_TILE = 32
ATLAS_COLS = 32
ATLAS_ROWS = 32
MAX_LAYERS = ATLAS_COLS * ATLAS_ROWS

# The texel grid shared by the loaded block textures. Vanilla ships some
# sprites (flowing water and lava, animated frames) at 32x32 while every block
# face samples a 16x16 grid; resizing once here keeps all faces on the same
# texel density.
TEXTURE_SIZE = 16

# Shading of the six face directions, exactly the values Minecraft's chunk
# renderer multiplies into the texture.
FACE_SHADE = {
    "down": 0.5, "up": 1.0,
    "north": 0.8, "south": 0.8,
    "east": 0.6, "west": 0.6,
}

DIRECTIONS = ("down", "up", "north", "south", "east", "west")
DIR_INDEX = {name: index for index, name in enumerate(DIRECTIONS)}

# Unit vectors used for culling and model rotation.
DIR_VECTOR = {
    "down": (0, -1, 0), "up": (0, 1, 0),
    "north": (0, 0, -1), "south": (0, 0, 1),
    "east": (1, 0, 0), "west": (-1, 0, 0),
}

AIR = {"air", "cave_air", "void_air", "structure_void"}
INVISIBLE = AIR | {"barrier", "light", "moving_piston", "tripwire_hook",
                   "item_frame", "glow_item_frame", "painting"}
FLUIDS = {"water", "flowing_water", "bubble_column", "lava", "flowing_lava"}
WATER_FLUIDS = {"water", "flowing_water", "bubble_column"}

# Sprites that are animated in the 3D map. Only the fluids cycle: they are
# vertical strips of square frames and read as moving water/lava, while every
# other texture stays on its first frame (animating the whole atlas would
# multiply its size for little gain).
FLUID_SPRITES = frozenset({"water_still", "lava_still",
                           "water_flow", "lava_flow"})

# Plants that only ever exist inside a full block of water. Their own block
# state carries no ``waterlogged`` property, but the fluid around them is real.
UNDERWATER_PLANTS = {"kelp", "kelp_plant", "seagrass", "tall_seagrass"}


def holds_water(name: str, props: dict | None = None) -> bool:
    """Is this block state standing in water, so the fluid has to be drawn?

    Kelp, seagrass, coral fans, waterlogged slabs and stairs are not water
    blocks, yet the whole cell is filled with water in the game. Meshing them
    as air leaves a hole in the water body and makes the neighbouring water
    draw its side faces through the cell, which reads as a dark box around the
    plant.
    """
    short = _short(name)
    if short in WATER_FLUIDS or short in UNDERWATER_PLANTS:
        return True
    if props:
        value = props.get("waterlogged")
        if value is True:
            return True
        if isinstance(value, str) and value.strip().lower() == "true":
            return True
    return False

# Textures that are drawn at full brightness in the game.
EMISSIVE_WORDS = (
    "lava", "fire", "flame", "glow", "sea_lantern", "shroomlight",
    "froglight", "magma", "campfire_fire", "soul_fire", "redstone_lamp_on",
    "torch", "lantern", "beacon", "amethyst_cluster",
)

LEAVES = ("_leaves", "vine", "lily_pad", "moss_block", "azalea")


def _short(name: str) -> str:
    return (name or "").split(":")[-1].strip().lower()


def _ns_path(value: str) -> tuple[str, str]:
    """Split ``namespace:path`` into its two halves (vanilla by default)."""
    text = (value or "").strip().lower()
    if ":" in text:
        namespace, path = text.split(":", 1)
        return namespace or "minecraft", path
    return "minecraft", text


def _texture_ref(value: str) -> str | None:
    """Turn a model texture value into a path inside an asset source.

    Modded values keep their own namespace (``mymod:block/chair`` finds
    ``assets/mymod/textures/block/chair.png``); values without a namespace
    belong to ``minecraft``.
    """
    value = (value or "").strip()
    if not value or value.startswith("#"):
        return None
    if value.startswith("assets/"):
        path = value
    elif value.startswith("textures/"):
        path = "assets/minecraft/" + value
    else:
        namespace, relative = _ns_path(value)
        path = f"assets/{namespace}/textures/{relative}"
    if not path.lower().endswith(".png"):
        path += ".png"
    return path


def _asset_entry(name: str) -> bool:
    """Files the block renderer can use, so mod jars are not indexed whole."""
    return name.startswith("assets/") and name.endswith(
        (".json", ".png", ".mcmeta"))


def _rotate_point(point, origin, axis, angle):
    """Right-handed rotation of ``point`` around ``origin``."""
    radians = math.radians(angle)
    cos = math.cos(radians)
    sin = math.sin(radians)
    x = point[0] - origin[0]
    y = point[1] - origin[1]
    z = point[2] - origin[2]
    if axis == "x":
        y, z = y * cos - z * sin, y * sin + z * cos
    elif axis == "y":
        x, z = x * cos + z * sin, -x * sin + z * cos
    else:
        x, y = x * cos - y * sin, x * sin + y * cos
    return (x + origin[0], y + origin[1], z + origin[2])


def _rotate_normal(normal, axis, angle):
    x, y, z = normal
    radians = math.radians(angle)
    cos = math.cos(radians)
    sin = math.sin(radians)
    if axis == "x":
        y, z = y * cos - z * sin, y * sin + z * cos
    elif axis == "y":
        x, z = x * cos + z * sin, -x * sin + z * cos
    else:
        x, y = x * cos - y * sin, x * sin + y * cos
    return (x, y, z)


def _dominant_direction(normal):
    x, y, z = normal
    if abs(y) >= abs(x) and abs(y) >= abs(z):
        return "up" if y >= 0 else "down"
    if abs(x) >= abs(z):
        return "east" if x >= 0 else "west"
    return "south" if z >= 0 else "north"


def _uv_corners(direction: str, from_pos, to_pos):
    """The four corners of a face, ordered to match Minecraft's UV layout."""
    fx, fy, fz = from_pos
    tx, ty, tz = to_pos
    if direction == "down":
        return [(fx, fy, tz), (tx, fy, tz), (tx, fy, fz), (fx, fy, fz)]
    if direction == "up":
        return [(fx, ty, fz), (tx, ty, fz), (tx, ty, tz), (fx, ty, tz)]
    if direction == "north":
        return [(tx, ty, fz), (fx, ty, fz), (fx, fy, fz), (tx, fy, fz)]
    if direction == "south":
        return [(fx, ty, tz), (tx, ty, tz), (tx, fy, tz), (fx, fy, tz)]
    if direction == "east":
        return [(tx, ty, tz), (tx, ty, fz), (tx, fy, fz), (tx, fy, tz)]
    # west
    return [(fx, ty, fz), (fx, ty, tz), (fx, fy, tz), (fx, fy, fz)]


def _default_uv(direction: str, from_pos, to_pos):
    fx, fy, fz = from_pos
    tx, ty, tz = to_pos
    if direction == "down":
        return [fx, 16.0 - tz, tx, 16.0 - fz]
    if direction == "up":
        return [fx, fz, tx, tz]
    if direction == "north":
        return [16.0 - tx, 16.0 - ty, 16.0 - fx, 16.0 - fy]
    if direction == "south":
        return [fx, 16.0 - ty, tx, 16.0 - fy]
    if direction == "east":
        return [16.0 - tz, 16.0 - ty, 16.0 - fz, 16.0 - fy]
    return [fz, 16.0 - ty, tz, 16.0 - fy]


def _rotate_uv(uv, angle):
    """Rotate a UV rectangle inside its 16x16 face (0/90/180/270 degrees)."""
    if not angle:
        return list(uv)
    u1, v1, u2, v2 = uv
    cu, cv = (u1 + u2) / 2.0, (v1 + v2) / 2.0
    corners = []
    for u, v in ((u1, v1), (u2, v1), (u2, v2), (u1, v2)):
        du, dv = u - cu, v - cv
        radians = math.radians(-angle)
        cos, sin = math.cos(radians), math.sin(radians)
        corners.append((cu + du * cos - dv * sin, cv + du * sin + dv * cos))
    us = [point[0] for point in corners]
    vs = [point[1] for point in corners]
    return [min(us), min(vs), max(us), max(vs)]


def _ao_offsets(direction: str, verts):
    """Per-vertex neighbour offsets used by Minecraft-style ambient occlusion.

    Every entry describes the three blocks that darken one corner of the face:
    the two side neighbours and the diagonal. The face must lie flat on a
    block boundary and its corners must sit on block corners; everything else
    (crosses, rotated elements, inset boxes) has no AO.
    """
    order = {"x": 0, "y": 1, "z": 2}
    axis = None
    for name in ("x", "y", "z"):
        values = {round(vert[order[name]], 4) for vert in verts}
        if len(values) != 1:
            continue
        value = next(iter(values))
        if abs(value) < 0.01 or abs(value - 16.0) < 0.01:
            axis = name
            break
    if axis is None:
        return None
    expected = {"down": "y", "up": "y", "north": "z", "south": "z",
                "east": "x", "west": "x"}[direction]
    if axis != expected:
        return None
    tangents = [name for name in ("x", "y", "z") if name != axis]
    normal = DIR_VECTOR[direction]

    def edge(value):
        value = round(value, 4)
        if abs(value) < 0.01:
            return -1
        if abs(value - 16.0) < 0.01:
            return 1
        return 0

    offsets = []
    for vert in verts:
        first = edge(vert[order[tangents[0]]])
        second = edge(vert[order[tangents[1]]])
        if not first or not second:
            return None
        a = [0, 0, 0]
        b = [0, 0, 0]
        a[order[tangents[0]]] = first
        b[order[tangents[1]]] = second
        front = normal
        side1 = (front[0] + a[0], front[1] + a[1], front[2] + a[2])
        side2 = (front[0] + b[0], front[1] + b[1], front[2] + b[2])
        corner = (front[0] + a[0] + b[0], front[1] + a[1] + b[1],
                  front[2] + a[2] + b[2])
        offsets.append(side1 + side2 + corner)
    return offsets


def _dominant_axis(normal):
    x, y, z = normal
    if abs(y) >= abs(x) and abs(y) >= abs(z):
        return "y"
    if abs(x) >= abs(z):
        return "x"
    return "z"

def _apply_rotation(verts, normals, rotation):
    if not rotation:
        return verts, normals, None
    origin = rotation.get("origin") or [8, 8, 8]
    axis = rotation.get("axis") or "y"
    angle = float(rotation.get("angle") or 0)
    if not angle:
        return verts, normals, None
    rescale = bool(rotation.get("rescale"))
    out = []
    for vert in verts:
        point = (float(vert[0]), float(vert[1]), float(vert[2]))
        if rescale:
            # Expand the two axes perpendicular to the rotation axis so the
            # rotated element still covers the box it was drawn in.
            factor = 1.0 / max(0.1, abs(math.cos(math.radians(angle))))
            dx, dy, dz = point[0] - origin[0], point[1] - origin[1], \
                point[2] - origin[2]
            if axis == "x":
                dy *= factor
                dz *= factor
            elif axis == "y":
                dx *= factor
                dz *= factor
            else:
                dx *= factor
                dy *= factor
            point = (origin[0] + dx, origin[1] + dy, origin[2] + dz)
        out.append(_rotate_point(point, origin, axis, angle))
    rotated_normals = [_rotate_normal(normal, axis, angle) for normal in normals]
    return out, rotated_normals, None


def _rotate_model(faces, rot_x, rot_y):
    """Apply the blockstate's x/y rotation to a whole model around (8,8,8).

    Minecraft stores blockstate rotations as clockwise turns: ``x: 90`` tips
    the model so its top points north, ``y: 90`` turns it so north points
    east. Our rotation helpers are right-handed, so both angles are negated.
    """
    if not rot_x and not rot_y:
        return faces
    out = []
    for face in faces:
        verts = [tuple(vert) for vert in face[0]]
        normal = face[2]
        uvs = face[1]
        if rot_x:
            verts = [_rotate_point(vert, (8, 8, 8), "x", -rot_x) for vert in verts]
            normal = _rotate_normal(normal, "x", -rot_x)
        if rot_y:
            verts = [_rotate_point(vert, (8, 8, 8), "y", -rot_y) for vert in verts]
            normal = _rotate_normal(normal, "y", -rot_y)
            if face[10]:
                # uvlock keeps the texture upright: undo the turn inside the
                # face by cycling the four UV corners.
                turn = int(round(rot_y / 90.0)) % 4
                uvs = uvs[-turn:] + uvs[:-turn] if turn else uvs
        cull = face[3]
        if cull >= 0:
            direction = DIRECTIONS[cull]
            vector = DIR_VECTOR[direction]
            if rot_x:
                vector = _rotate_normal(vector, "x", -rot_x)
            if rot_y:
                vector = _rotate_normal(vector, "y", -rot_y)
            cull = DIR_INDEX[_dominant_direction(vector)]
        shade = face[6]
        override = face[9]
        if override is None:
            shade = FACE_SHADE[_dominant_direction(normal)]
        out.append((tuple(verts), uvs, normal, cull, face[4], face[5],
                    shade, None, face[8], override, face[10]))
    return out


class StateInfo:
    """Geometry and rendering flags for one block state."""

    __slots__ = ("name", "faces", "opaque", "full_cube", "fluid", "same_cull",
                 "emissive", "tint_kind", "fluid_top", "qualified")

    def __init__(self, name, faces, opaque=False, full_cube=False,
                 fluid=None, same_cull=False, emissive=False, tint_kind=0,
                 fluid_top=16.0, qualified=None):
        self.name = name
        self.faces = faces
        self.opaque = opaque
        self.full_cube = full_cube
        self.fluid = fluid
        self.same_cull = same_cull
        self.emissive = emissive
        self.tint_kind = tint_kind
        self.fluid_top = fluid_top
        # ``name`` is the bare path; two namespaces can share it.
        self.qualified = qualified or name


def _bleed_alpha(image: Image.Image) -> Image.Image:
    """Give fully transparent texels the colour of their neighbours.

    Vanilla stores black in transparent pixels. Mipmaps average RGBA, so that
    black bleeds into the cut-out edges and leaves, grass and kelp turn dark
    once they are a few blocks away. Copying nearby colours into the invisible
    part keeps the mip levels bright; alpha stays zero, so the shape and the
    alpha test do not change.
    """
    try:
        if image.mode != "RGBA":
            return image
        if image.getchannel("A").getextrema()[0] > 0:
            return image
    except Exception:
        return image
    width, height = image.size
    out = image.copy()
    target = out.load()
    for _pass in range(4):
        snapshot = out.copy().load()
        changed = False
        for y in range(height):
            for x in range(width):
                if snapshot[x, y][3]:
                    continue
                red = green = blue = count = 0
                for dy in (-1, 0, 1):
                    ny = y + dy
                    if ny < 0 or ny >= height:
                        continue
                    for dx in (-1, 0, 1):
                        nx = x + dx
                        if (dx == 0 and dy == 0) or nx < 0 or nx >= width:
                            continue
                        r, g, b, a = snapshot[nx, ny]
                        if not a:
                            continue
                        red += r
                        green += g
                        blue += b
                        count += 1
                if count:
                    target[x, y] = (red // count, green // count,
                                    blue // count, 0)
                    changed = True
        if not changed:
            break
    return out


class TextureAtlas:
    """Lazily numbered block textures that are baked into one texture array."""

    def __init__(self, pack: "ModelLibrary"):
        self.pack = pack
        self.layers: dict[str, int] = {}
        self.refs: list[str] = []
        self.alpha: dict[str, str] = {}
        # One layer per animation frame: fluid sprites are vertical strips, so
        # their frames follow each other in the array and a face only needs the
        # layer of the first frame plus the frame number the shader picks.
        self.frames: dict[str, list[Image.Image]] = {}
        self.counts: dict[str, int] = {}
        self.layer_count = 0

    def layer(self, ref: str) -> int:
        index = self.layers.get(ref)
        if index is None:
            count = max(1, len(self.pack.read_frames(ref)))
            if self.layer_count + count > MAX_LAYERS:
                return 0
            index = self.layer_count
            self.layers[ref] = index
            self.counts[ref] = count
            self.refs.append(ref)
            self.layer_count += count
        return index

    def frame_count(self, ref: str) -> int:
        return self.counts.get(ref, 1)

    def animated(self) -> bool:
        return any(count > 1 for count in self.counts.values())

    def frames_of(self, ref: str) -> list[Image.Image]:
        frames = self.frames.get(ref)
        if frames is None:
            images = self.pack.read_frames(ref)
            if not images:
                images = [self.pack.read_texture(ref)]
            frames = []
            for image in images:
                if image.width != ATLAS_TILE or image.height != ATLAS_TILE:
                    image = image.resize((ATLAS_TILE, ATLAS_TILE),
                                         Image.NEAREST)
                frames.append(_bleed_alpha(image))
            self.frames[ref] = frames
        return frames

    def image(self, ref: str) -> Image.Image:
        return self.frames_of(ref)[0]

    def alpha_mode(self, ref: str) -> str:
        mode = self.alpha.get(ref)
        if mode is not None:
            return mode
        try:
            extrema = self.image(ref).getchannel("A").getextrema()
            low, high = extrema
            if low >= 250:
                mode = "opaque"
            elif low == 0 and high == 255:
                mode = "cutout"
            else:
                mode = "translucent"
        except Exception:
            mode = "opaque"
        self.alpha[ref] = mode
        return mode

    def save(self, path: Path) -> dict:
        # Frames of animated sprites sit in consecutive cells, matching the
        # texture array layout used by the 3D map.
        cells = [frame for ref in self.refs for frame in self.frames_of(ref)]
        rows = max(1, math.ceil(len(cells) / ATLAS_COLS))
        atlas = Image.new("RGBA", (ATLAS_COLS * ATLAS_TILE, rows * ATLAS_TILE),
                          (0, 0, 0, 0))
        for index, image in enumerate(cells):
            atlas.paste(image,
                        ((index % ATLAS_COLS) * ATLAS_TILE,
                         (index // ATLAS_COLS) * ATLAS_TILE))
        atlas.save(path, "PNG", optimize=True)
        return {"cols": ATLAS_COLS, "rows": rows, "tile": ATLAS_TILE,
                "layers": len(cells)}

    def save_binary(self, path: Path) -> int:
        """Write the layers back to back as raw RGBA, ready for WebGL2.

        A texture array wants square layers, not a packed atlas: one 32x32
        RGBA layer per block texture is uploaded directly with ``texImage3D``
        and repeats seamlessly on every face. Animated sprites contribute one
        layer per frame; the layer of a face is the first frame, so the shader
        can add the current frame number.
        """
        data = bytearray()
        layers = 0
        for ref in self.refs:
            for image in self.frames_of(ref):
                try:
                    data += image.tobytes()
                except (OSError, ValueError):
                    data += bytes(ATLAS_TILE * ATLAS_TILE * 4)
                layers += 1
        path.write_bytes(bytes(data))
        return layers


class _ZipSource:
    """One client jar, mod jar or zipped resource pack."""

    def __init__(self, archive: zipfile.ZipFile):
        self.archive = archive
        self.names = {name for name in archive.namelist()
                      if _asset_entry(name)}

    def read(self, name: str) -> bytes:
        return self.archive.read(name)


class _DirSource:
    """An unpacked resource pack."""

    def __init__(self, root: Path):
        self.root = Path(root)
        self.names = set()
        try:
            for path in self.root.rglob("*"):
                if not path.is_file():
                    continue
                name = path.relative_to(self.root).as_posix()
                if _asset_entry(name):
                    self.names.add(name)
        except OSError:
            self.names = set()

    def read(self, name: str) -> bytes:
        return (self.root / name).read_bytes()


class ModelLibrary:
    """Reads blockstates, models and textures from a stack of assets.

    ``packs`` are the profile's enabled resource packs and mod jars, in the
    order the game resolves them (first wins); the client jar is the final
    fallback. Fabric/Quilt mods keep dependencies in ``META-INF/jars`` and
    those can carry assets too, so nested jars are opened as well.
    """

    def __init__(self, jar_path: Path, packs=()):
        self.jar_path = Path(jar_path)
        self.zip = zipfile.ZipFile(self.jar_path)
        self._sources: list[_ZipSource | _DirSource] = []
        self._archives: list[zipfile.ZipFile] = [self.zip]
        for pack in packs or ():
            self._add_source(Path(pack))
        self._sources.append(_ZipSource(self.zip))
        # One index for every asset path: the first source wins, exactly like
        # the game's resource manager, and every lookup is a dictionary hit.
        self.index: dict[str, _ZipSource | _DirSource] = {}
        for source in self._sources:
            for name in source.names:
                self.index.setdefault(name, source)
        self._json_cache: dict[str, dict] = {}
        self._model_cache: dict[str, dict] = {}
        self._texture_cache: dict[str, Image.Image] = {}
        self._frame_cache: dict[str, list[Image.Image]] = {}
        self._state_cache: dict[tuple, StateInfo] = {}
        self.atlas = TextureAtlas(self)

    def _add_source(self, path: Path, depth: int = 0):
        try:
            if path.is_dir():
                self._sources.append(_DirSource(path))
                return
            archive = zipfile.ZipFile(path)
        except (OSError, zipfile.BadZipFile):
            return
        self._archives.append(archive)
        source = _ZipSource(archive)
        self._sources.append(source)
        if depth >= 2 or not path.suffix.lower() == ".jar":
            return
        # Fabric/Quilt jar-in-jar: dependencies live in META-INF/jars and can
        # bring their own blocks and models.
        nested = 0
        for name in archive.namelist():
            if nested >= 32 or not name.startswith("META-INF/jars/") \
                    or not name.lower().endswith(".jar"):
                continue
            try:
                raw = archive.read(name)
                child = zipfile.ZipFile(io.BytesIO(raw))
            except (OSError, zipfile.BadZipFile, RuntimeError, ValueError):
                continue
            nested += 1
            self._archives.append(child)
            self._sources.append(_ZipSource(child))

    def _read(self, name: str):
        source = self.index.get(name)
        if source is None:
            return None
        try:
            return source.read(name)
        except (OSError, KeyError, RuntimeError, zipfile.BadZipFile, ValueError):
            return None

    # ------------------------------------------------------------------ files
    def close(self):
        for archive in self._archives:
            try:
                archive.close()
            except Exception:
                pass

    def _json(self, path: str):
        if path in self._json_cache:
            return self._json_cache[path]
        data = None
        raw = self._read(path)
        if raw is not None:
            try:
                data = json.loads(raw.decode("utf-8"))
            except (OSError, ValueError, UnicodeError):
                data = None
        self._json_cache[path] = data or {}
        return data or {}

    def read_texture(self, ref: str) -> Image.Image:
        image = self._texture_cache.get(ref)
        if image is not None:
            return image
        image = None
        raw = self._read(ref)
        if raw is not None:
            try:
                image = Image.open(io.BytesIO(raw))
                image.load()
                image = image.convert("RGBA")
                # Animated textures are vertical strips; use the first frame.
                if image.height > image.width and image.height % image.width == 0:
                    image = image.crop((0, 0, image.width, image.width))
                # Block textures are drawn from 16x16 texels; oversized
                # frames (flowing fluids, animated strips) are downscaled so
                # every face samples the same grid.
                if image.width > TEXTURE_SIZE:
                    image = image.resize((TEXTURE_SIZE, TEXTURE_SIZE),
                                         Image.NEAREST)
            except Exception:
                image = None
        if image is None:
            image = self._fallback_texture(ref)
        self._texture_cache[ref] = image
        return image

    def read_frames(self, ref: str) -> list[Image.Image]:
        """Animation frames of a fluid sprite, in playback order.

        Vanilla stills are vertical strips of square frames; the ``.mcmeta``
        next to the sprite can reorder or repeat frames (lava_still ping-pongs
        through its list). Non-fluid textures and strips without metadata
        return an empty list, which keeps the atlas static for everything else.
        """
        frames = self._frame_cache.get(ref)
        if frames is not None:
            return frames
        frames = []
        name = ref.rsplit("/", 1)[-1].removesuffix(".png")
        raw = self._read(ref) if name in FLUID_SPRITES else None
        if raw is not None:
            try:
                image = Image.open(io.BytesIO(raw))
                image.load()
                image = image.convert("RGBA")
                width = image.width
                if image.height > width and image.height % width == 0:
                    for index in self._frame_order(ref, image.height // width):
                        frame = image.crop((0, index * width, width,
                                            (index + 1) * width))
                        if frame.width > TEXTURE_SIZE:
                            frame = frame.resize(
                                (TEXTURE_SIZE, TEXTURE_SIZE), Image.NEAREST)
                        frames.append(frame)
            except Exception:
                frames = []
        self._frame_cache[ref] = frames
        return frames

    def _frame_order(self, ref: str, count: int) -> list[int]:
        meta = self._json(ref + ".mcmeta")
        animation = meta.get("animation") if isinstance(meta, dict) else None
        order = []
        if isinstance(animation, dict):
            entries = animation.get("frames")
            if isinstance(entries, list):
                for entry in entries:
                    index = entry.get("index") if isinstance(entry, dict) \
                        else entry
                    if isinstance(index, int) and 0 <= index < count:
                        order.append(index)
        return order or list(range(count))

    def _fallback_texture(self, ref: str) -> Image.Image:
        digest = hashlib.sha1(ref.encode()).digest()
        base = (80 + digest[0] % 120, 80 + digest[1] % 120,
                80 + digest[2] % 120)
        image = Image.new("RGBA", (16, 16), base + (255,))
        pixels = []
        for index in range(256):
            dark = ((index // 16) + (index % 16)) % 2
            shade = 0.9 if dark else 1.0
            pixels.append((int(base[0] * shade), int(base[1] * shade),
                           int(base[2] * shade), 255))
        image.putdata(pixels)
        return image

    # ----------------------------------------------------------------- models
    def _model(self, ref: str):
        ref = (ref or "").strip()
        if not ref:
            return {"textures": {}, "elements": [], "ambientocclusion": True}
        namespace, path = _ns_path(ref)
        key = f"{namespace}:{path}"
        cached = self._model_cache.get(key)
        if cached is not None:
            return cached
        model_path = f"assets/{namespace}/models/{path}"
        if not model_path.endswith(".json"):
            model_path += ".json"
        raw = self._json(model_path)
        parent = raw.get("parent")
        if parent:
            base = self._model(parent)
        else:
            base = {"textures": {}, "elements": [], "ambientocclusion": True}
        textures = dict(base.get("textures") or {})
        textures.update(raw.get("textures") or {})
        elements = raw.get("elements")
        if elements is None:
            elements = base.get("elements") or []
        ambient = raw.get("ambientocclusion", base.get("ambientocclusion", True))
        result = {"textures": textures, "elements": elements,
                  "ambientocclusion": bool(ambient)}
        self._model_cache[key] = result
        return result

    @staticmethod
    def _resolve_texture(value, textures):
        seen = set()
        while isinstance(value, str) and value.startswith("#"):
            key = value[1:]
            if key in seen:
                return None
            seen.add(key)
            value = textures.get(key)
            if value is None:
                return None
        return _texture_ref(value or "")

    @staticmethod
    def _match_key(key: str, props: dict) -> bool:
        if not key:
            return True
        for part in key.split(","):
            if "=" not in part:
                continue
            name, value = part.split("=", 1)
            if str(props.get(name.strip(), "")) != value.strip():
                return False
        return True

    @staticmethod
    def _match_when(when, props: dict) -> bool:
        if not when:
            return True
        if isinstance(when, list):
            return any(ModelLibrary._match_when(item, props) for item in when)
        if not isinstance(when, dict):
            return False
        if "OR" in when and isinstance(when["OR"], list):
            if not any(ModelLibrary._match_when(item, props) for item in when["OR"]):
                return False
        if "AND" in when and isinstance(when["AND"], list):
            if not all(ModelLibrary._match_when(item, props) for item in when["AND"]):
                return False
        ok = True
        for name, expected in when.items():
            if name in ("OR", "AND"):
                continue
            actual = str(props.get(name, ""))
            options = [item.strip() for item in str(expected).split("|")]
            if actual not in options:
                ok = False
                break
        return ok

    def _applies(self, namespace: str, path: str, props: dict):
        raw = self._json(f"assets/{namespace}/blockstates/{path}.json")
        if not raw:
            return [(f"{namespace}:block/{path}", 0, 0, False)]
        applies = []
        if isinstance(raw.get("variants"), dict):
            best = None
            best_score = -1
            for key, value in raw["variants"].items():
                if self._match_key(key, props):
                    score = len([part for part in key.split(",") if part])
                    if score > best_score:
                        best_score = score
                        best = value
            if best is None:
                best = next(iter(raw["variants"].values()))
            values = best if isinstance(best, list) else [best]
            for value in values[:1]:
                if isinstance(value, dict) and value.get("model"):
                    applies.append((value["model"], int(value.get("x", 0) or 0),
                                    int(value.get("y", 0) or 0),
                                    bool(value.get("uvlock"))))
        elif isinstance(raw.get("multipart"), list):
            for part in raw["multipart"]:
                if not self._match_when(part.get("when"), props):
                    continue
                value = part.get("apply")
                values = value if isinstance(value, list) else [value]
                for item in values[:1]:
                    if isinstance(item, dict) and item.get("model"):
                        applies.append((item["model"],
                                        int(item.get("x", 0) or 0),
                                        int(item.get("y", 0) or 0),
                                        bool(item.get("uvlock"))))
        return applies

    # ---------------------------------------------------------------- geometry
    def _face(self, name: str, element: dict, textures: dict,
              model_ao: bool, uvlock: bool = False):
        faces = []
        try:
            start = [float(value) for value in element.get("from", [0, 0, 0])]
            end = [float(value) for value in element.get("to", [16, 16, 16])]
        except (TypeError, ValueError):
            return faces
        low = [min(start[i], end[i]) for i in range(3)]
        high = [max(start[i], end[i]) for i in range(3)]
        # A plane (plants, candle flames, item frames) is flat on one axis and
        # still has to be drawn; only lines and points are degenerate.
        flat = sum(1 for i in range(3) if high[i] - low[i] <= 0.0001)
        if flat >= 2:
            return faces
        rotation = element.get("rotation")
        face_data = element.get("faces")
        if not isinstance(face_data, dict):
            return faces
        for direction in DIRECTIONS:
            data = face_data.get(direction)
            if not isinstance(data, dict):
                continue
            ref = self._resolve_texture(data.get("texture"), textures)
            if not ref:
                continue
            verts = _uv_corners(direction, start, end)
            uv = data.get("uv")
            if not isinstance(uv, list) or len(uv) != 4:
                uv = _default_uv(direction, start, end)
            uv = [float(value) for value in uv]
            face_rotation = int(data.get("rotation", 0) or 0)
            if face_rotation:
                uv = _rotate_uv(uv, face_rotation)
            u1, v1, u2, v2 = uv
            uvs = [(u1, v1), (u2, v1), (u2, v2), (u1, v2)]
            normal = DIR_VECTOR[direction]
            if rotation:
                verts, normals, _ = _apply_rotation(
                    verts, [normal] * 4, rotation)
                normal = normals[0]
            shade_override = data.get("shade_direction_override")
            if shade_override in FACE_SHADE:
                shade = FACE_SHADE[shade_override]
            elif data.get("shade") is False:
                shade = 1.0
            else:
                shade = FACE_SHADE[_dominant_direction(normal)]
            cull = data.get("cullface")
            cull_index = DIR_INDEX.get(cull, -1) if isinstance(cull, str) else -1
            tintindex = data.get("tintindex")
            tint_kind = 0
            if isinstance(tintindex, int) and tintindex >= 0:
                tint_kind = _tint_kind(ref, name)
            emissive = _is_emissive(ref, name)
            ao = None
            if model_ao and not rotation and not emissive:
                ao = _ao_offsets(direction, verts)
            faces.append((tuple(verts), tuple(uvs), normal, cull_index, ref,
                          tint_kind, shade, ao, emissive, shade_override,
                          uvlock))
        return faces

    def _fluid_faces(self, name: str, top: float = 16.0):
        water = "water" in name or name == "bubble_column"
        still = "block/water_still" if water else "block/lava_still"
        still_ref = _texture_ref(still)
        low = [0.0, 0.0, 0.0]
        high = [16.0, top, 16.0]
        faces = []
        for direction in DIRECTIONS:
            verts = _uv_corners(direction, low, high)
            # Every face, the sides included, uses the still texture. The flow
            # textures are 32x32 frames whose pattern repeats inside a single
            # frame; mapped onto one 16x16 block face they read as a dense,
            # duplicated pattern, so the sides are drawn like the surface.
            ref = still_ref
            if not ref:
                continue
            uv = _default_uv(direction, low, high)
            u1, v1, u2, v2 = uv
            if direction in ("up", "down"):
                uvs = [(u1, v1), (u2, v1), (u2, v2), (u1, v2)]
            else:
                # The still sprite is a top-down texture: turned a quarter so
                # its bands run down the side face instead of across it.
                uvs = [(v1, u1), (v1, u2), (v2, u2), (v2, u1)]
            faces.append((tuple(verts), tuple(uvs), DIR_VECTOR[direction],
                          DIR_INDEX[direction], ref, 3 if water else 0,
                          1.0 if not water else FACE_SHADE[direction], None,
                          not water, None, False))
        return faces

    def _fallback_faces(self, namespace: str, name: str, textures: dict):
        """A plain cube for models that are drawn by a block entity."""
        ref = None
        for value in textures.values():
            ref = self._resolve_texture(value, textures)
            if ref:
                break
        if not ref:
            ref = _texture_ref(f"{namespace}:block/{name}") \
                or _texture_ref("block/stone")
        if not ref:
            return []
        faces = []
        low = [0.0, 0.0, 0.0]
        high = [16.0, 16.0, 16.0]
        for direction in DIRECTIONS:
            verts = _uv_corners(direction, low, high)
            uv = _default_uv(direction, low, high)
            u1, v1, u2, v2 = uv
            uvs = [(u1, v1), (u2, v1), (u2, v2), (u1, v2)]
            faces.append((tuple(verts), tuple(uvs), DIR_VECTOR[direction],
                          DIR_INDEX[direction], ref, 0,
                          FACE_SHADE[direction], _ao_offsets(direction, verts),
                          False, None, False))
        return faces

    def state(self, name: str, props: dict) -> StateInfo:
        props = props or {}
        namespace, short = _ns_path(name)
        key = (namespace, short,
               tuple(sorted((str(k), str(v)) for k, v in props.items())))
        cached = self._state_cache.get(key)
        if cached is not None:
            return cached
        info = self._build_state(namespace, short, props)
        self._state_cache[key] = info
        return info

    def _build_state(self, namespace: str, short: str, props: dict) -> StateInfo:
        vanilla = namespace == "minecraft"
        if vanilla and short in INVISIBLE:
            return StateInfo(short, [], opaque=False, fluid=None,
                             qualified=f"{namespace}:{short}")
        if vanilla and short in FLUIDS:
            water = short != "lava" and short != "flowing_lava"
            try:
                level = int(props.get("level", 0))
            except (TypeError, ValueError):
                level = 0
            falling = level >= 8 or str(
                props.get("falling", "")).strip().lower() == "true"
            # Vanilla fluid heights, in 1/16ths of a block: a falling stream
            # fills the cell, a source is 8/9 high and each flowing step loses
            # another 1/9. The mesher stretches covered cells (a source under
            # more water, lava under lava) to a full block, so only the
            # exposed surface is inset from the rim instead of every cell
            # being a 14/16 block.
            top = 16.0 if falling \
                else 16.0 * (8 - max(0, min(7, level))) / 9.0
            faces = self._fluid_faces(short, top)
            return StateInfo(short, faces, opaque=not water, full_cube=True,
                             fluid="water" if water else "lava",
                             same_cull=True, emissive=not water,
                             fluid_top=top, qualified=f"{namespace}:{short}")
        applies = self._applies(namespace, short, props)
        faces = []
        full_cube = False
        opaque = False
        for model_ref, rot_x, rot_y, uvlock in applies:
            model = self._model(model_ref)
            textures = model.get("textures") or {}
            model_ao = model.get("ambientocclusion", True)
            model_faces = []
            for element in model.get("elements") or []:
                if not isinstance(element, dict):
                    continue
                model_faces.extend(self._face(short, element, textures,
                                              model_ao, uvlock))
                try:
                    start = [float(v) for v in element.get("from", [0, 0, 0])]
                    end = [float(v) for v in element.get("to", [0, 0, 0])]
                except (TypeError, ValueError):
                    continue
                if not element.get("rotation") \
                        and all(abs(start[i]) < 0.01 for i in range(3)) \
                        and all(abs(end[i] - 16.0) < 0.01 for i in range(3)) \
                        and len(element.get("faces") or {}) >= 6:
                    full_cube = True
                    face_refs = []
                    for direction in DIRECTIONS:
                        data = (element.get("faces") or {}).get(direction)
                        if isinstance(data, dict):
                            ref = self._resolve_texture(data.get("texture"), textures)
                            if ref:
                                face_refs.append(ref)
                    if face_refs and all(
                            self.atlas.alpha_mode(ref) == "opaque"
                            for ref in face_refs):
                        opaque = True
            if rot_x or rot_y:
                model_faces = _rotate_model(model_faces, rot_x, rot_y)
            faces.extend(model_faces)
        if not faces:
            model = self._model(applies[0][0]) if applies else {}
            faces = self._fallback_faces(namespace, short,
                                         model.get("textures") or {})
        faces = _separate_overlays(faces)
        emissive = any(face[8] for face in faces)
        same_cull = short.endswith(LEAVES) or short in (
            "glass", "tinted_glass", "glass_pane", "ice", "blue_ice",
            "frosted_ice", "honey_block", "slime_block") \
            or short.endswith("_leaves")
        return StateInfo(short, faces, opaque=opaque, full_cube=full_cube,
                         fluid=None, same_cull=same_cull, emissive=emissive,
                         qualified=f"{namespace}:{short}")


def _separate_overlays(faces):
    """Nudge coincident faces apart so detail layers do not z-fight.

    Models such as the grass block draw coloured detail as a second quad on
    exactly the same plane as the base texture. Vanilla relies on draw order;
    in a depth buffer the two would flicker, so each duplicate is pushed a
    fraction of a pixel outwards along its normal.
    """
    if len(faces) < 2:
        return faces
    seen = {}
    out = []
    for face in faces:
        verts = face[0]
        key = (round(sum(v[0] for v in verts), 3),
               round(sum(v[1] for v in verts), 3),
               round(sum(v[2] for v in verts), 3),
               tuple(round(value, 2) for value in face[2]))
        count = seen.get(key, 0)
        if count:
            offset = 0.002 * count
            nx, ny, nz = face[2]
            faces_verts = tuple(
                (v[0] + nx * offset, v[1] + ny * offset, v[2] + nz * offset)
                for v in verts)
            face = (faces_verts,) + face[1:]
        seen[key] = count + 1
        out.append(face)
    return out


def _tint_kind(ref: str, block_name: str) -> int:
    """0 = none, 1 = grass, 2 = foliage, 3 = water."""
    path = ref.rsplit("/", 1)[-1].lower()
    name = block_name or ""
    if "water" in path or name in ("water", "flowing_water", "bubble_column"):
        return 3
    if any(word in path for word in ("leaves", "vine", "lily_pad", "moss",
                                     "azalea", "leaf_litter")) \
            or "leaves" in name or name in ("vine", "lily_pad", "moss_block",
                                             "moss_carpet"):
        return 2
    if any(word in path for word in ("grass", "fern", "allium", "tulip",
                                     "dandelion", "poppy", "orchid", "cornflower",
                                     "azure_bluet", "oxeye", "lilac", "rose",
                                     "peony", "sunflower", "bush", "sprouts")) \
            or "grass" in name or "fern" in name:
        return 1
    return 0


def _is_emissive(ref: str, block_name: str) -> bool:
    path = ref.lower()
    if any(word in path for word in EMISSIVE_WORDS):
        return True
    return block_name in ("lava", "flowing_lava", "fire", "soul_fire",
                          "glowstone", "shroomlight", "sea_lantern",
                          "magma_block", "redstone_lamp")
