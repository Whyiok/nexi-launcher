"""Isometric 3D render of a Minecraft world, built from height + block data.

Renders the world as a static PNG with isometric projection (blocks tilted 45°),
using the real Minecraft textures from the atlas. The result is a single image
the UI can pan and zoom like a photo, without any WebGL or client-side 3D.
"""

from __future__ import annotations

import math
from pathlib import Path

from PIL import Image, ImageDraw

from .logging_setup import log


def render_isometric(height_path: Path, block_path: Path, atlas_path: Path,
                     cols: int, rows: int, step: int, sea_level: int) -> Path:
    """Render an isometric 3D view of the world as a static PNG.
    
    Each pixel in the input maps is one column; this draws it as an isometric
    block stack. The atlas holds 16x16 textures in a 16x16 grid (256 tiles).
    
    Returns the path to the rendered PNG.
    """
    if not height_path.is_file() or not block_path.is_file():
        raise ValueError("Height or block map missing")
    
    height_img = Image.open(height_path).convert("RGBA")
    block_img = Image.open(block_path).convert("RGBA")
    
    if height_img.size != (cols, rows) or block_img.size != (cols, rows):
        raise ValueError(f"Map size mismatch: expected {cols}x{rows}")
    
    # Load atlas (256x256, 16x16 tiles of 16x16 px each)
    atlas = Image.open(atlas_path).convert("RGBA") if atlas_path.is_file() \
        else Image.new("RGBA", (256, 256), (100, 100, 100, 255))
    
    # Isometric projection: each column is a vertical stack of blocks.
    # Block size in output: 16x16 for top face, 8px for vertical edge.
    block_w = 16
    block_h = 8
    
    # World bounds in output pixels (rough estimate)
    iso_width = (cols + rows) * block_w // 2
    iso_height = (cols + rows) * block_h // 2 + 256  # + room for height
    
    output = Image.new("RGBA", (iso_width, iso_height), (0, 0, 0, 0))
    
    height_data = height_img.load()
    block_data = block_img.load()
    
    # Draw back-to-front (from top-left corner of grid to bottom-right)
    for row in range(rows):
        for col in range(cols):
            h_px = height_data[col, row]
            b_px = block_data[col, row]
            
            # Height is stored as (low, high, 0, alpha)
            if h_px[3] == 0:
                continue  # transparent = no terrain
            height = h_px[0] + h_px[1] * 256
            
            # Block tile index is in red channel
            tile_index = b_px[0]
            if tile_index == 0:
                continue  # tile 0 = empty
            
            # Isometric screen position for this column
            iso_x = (col - row) * block_w // 2 + iso_width // 2
            iso_y = (col + row) * block_h // 2 + 100 - height * 2
            
            # Get texture from atlas (tile_index -> UV)
            tile_x = (tile_index % 16) * 16
            tile_y = (tile_index // 16) * 16
            tex = atlas.crop((tile_x, tile_y, tile_x + 16, tile_y + 16))
            
            # Draw top face (diamond shape, 16x8)
            top_face = Image.new("RGBA", (block_w, block_h), (0, 0, 0, 0))
            top_draw = ImageDraw.Draw(top_face)
            # Simple flat-top approximation: paste texture, clip to diamond
            # (Real isometric would skew the texture, but flat is faster)
            top_face.paste(tex.resize((block_w, block_h), Image.NEAREST), (0, 0))
            output.alpha_composite(top_face, (iso_x, iso_y))
            
            # Draw front face if above sea level (simple shading)
            if height > sea_level:
                face_h = min(16, (height - sea_level) * 2)
                face = Image.new("RGBA", (block_w // 2, face_h),
                                 (int(tex.getpixel((8, 8))[0] * 0.7),
                                  int(tex.getpixel((8, 8))[1] * 0.7),
                                  int(tex.getpixel((8, 8))[2] * 0.7), 200))
                output.alpha_composite(face, (iso_x + block_w // 2,
                                               iso_y + block_h))
    
    out_path = height_path.with_name(height_path.stem.replace("-h", "-iso") + ".png")
    output.save(out_path, "PNG", optimize=True)
    log.info("worldmap: rendered isometric %s (%sx%s -> %sx%s)",
             out_path.name, cols, rows, iso_width, iso_height)
    return out_path
