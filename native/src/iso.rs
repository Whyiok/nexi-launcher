//! Static isometric preview of a world.
//!
//! This replaces the per-column Pillow loop in `worldmap.build_isometric`,
//! which cost 33-46 seconds on real saves because every map column created,
//! resized, cropped and alpha-composited a tiny image. Here the same picture
//! is drawn into one RGBA buffer: the loop is unchanged, but a column is a
//! few memory writes instead of four Python-level Pillow calls.
//!
//! The averaged texture colours of the atlas are computed once in Python
//! (`nexi.native.tile_table`) and passed in, so a fallback render without the
//! extension produces the same pixels.

use std::fs::File;
use std::io::BufWriter;
use std::path::{Path, PathBuf};

use image::codecs::png::{CompressionType, FilterType, PngEncoder};
use image::{ImageEncoder, RgbaImage};
use pyo3::exceptions::PyRuntimeError;
use pyo3::prelude::*;
use rayon::prelude::*;

/// Isometric tile footprint in pixels, same constants as the Python code.
const TILE_W: i64 = 10;
const TILE_H: i64 = 5;

/// Background of the preview (the launcher's dark panel colour).
const BACKGROUND: [u8; 4] = [7, 11, 18, 255];

/// Side faces of cliffs are drawn translucent, like in the Python version.
const SIDE_ALPHA: u8 = 220;

/// Height maps store the block level with this offset so negative levels stay
/// inside the PNG's unsigned channels (`worldmap.build_3d` writes it).
const HEIGHT_OFFSET: i64 = 1024;

fn py_err(message: String) -> PyErr {
    PyRuntimeError::new_err(message)
}

fn load_rgba(path: &Path) -> PyResult<RgbaImage> {
    let image = image::open(path)
        .map_err(|err| py_err(format!("iso: cannot read {}: {err}", path.display())))?;
    Ok(image.to_rgba8())
}

/// Composite one pixel the way Pillow's `alpha_composite` does.
#[inline]
fn composite(buffer: &mut [u8], index: usize, colour: [u8; 4]) {
    match colour[3] {
        255 => buffer[index..index + 4].copy_from_slice(&colour),
        0 => {}
        alpha => {
            let src = alpha as u32;
            let keep = 255 - src;
            for channel in 0..3 {
                let value = colour[channel] as u32 * src
                    + buffer[index + channel] as u32 * keep;
                buffer[index + channel] = ((value + 127) / 255) as u8;
            }
            let dst_alpha = buffer[index + 3] as u32;
            buffer[index + 3] = ((255 * src + dst_alpha * keep + 127) / 255) as u8;
        }
    }
}

/// Draw a rectangle into the buffer, clipping it to the canvas.
fn fill_rect(
    buffer: &mut [u8],
    width: i64,
    height: i64,
    x: i64,
    y: i64,
    rect_w: i64,
    rect_h: i64,
    colour: [u8; 4],
) {
    if colour[3] == 0 {
        return;
    }
    let left = x.max(0);
    let top = y.max(0);
    let right = (x + rect_w).min(width);
    let bottom = (y + rect_h).min(height);
    if left >= right || top >= bottom {
        return;
    }
    for row in top..bottom {
        let mut index = ((row * width + left) * 4) as usize;
        for _col in left..right {
            composite(buffer, index, colour);
            index += 4;
        }
    }
}

/// Render the isometric PNG from the cached height and block maps.
///
/// `tile_rgba` is 256 * 4 bytes: the averaged colour of every atlas tile, in
/// the same order as the atlas grid (row-major, `cols` tiles per row).
#[pyfunction]
#[pyo3(signature = (height_png, block_png, tile_rgba, cols, rows, sea_level, max_height, out_png))]
pub fn render_isometric(
    height_png: PathBuf,
    block_png: PathBuf,
    tile_rgba: &[u8],
    cols: i64,
    rows: i64,
    sea_level: i64,
    max_height: i64,
    out_png: PathBuf,
) -> PyResult<()> {
    if tile_rgba.len() < 256 * 4 {
        return Err(py_err("iso: tile table must hold 256 RGBA entries".into()));
    }
    let height_map = load_rgba(&height_png)?;
    let block_map = load_rgba(&block_png)?;
    if height_map.width() as i64 != cols || height_map.height() as i64 != rows {
        return Err(py_err(format!(
            "iso: height map is {}x{}, expected {cols}x{rows}",
            height_map.width(),
            height_map.height()
        )));
    }
    if block_map.width() as i64 != cols || block_map.height() as i64 != rows {
        return Err(py_err("iso: height and block maps differ in size".into()));
    }

    // Same layout as the Python renderer: one extra band for cliffs and margins.
    let out_w = (cols + rows) * TILE_W / 2 + 200;
    let out_h = (cols + rows) * TILE_H / 2 + max_height * 2 + 200;
    if out_w <= 0 || out_h <= 0 || out_w * out_h > 400_000_000 {
        return Err(py_err("iso: unreasonable output size".into()));
    }
    let row_bytes = (out_w * 4) as usize;
    let mut buffer = vec![0u8; row_bytes * out_h as usize];
    buffer.par_chunks_mut(row_bytes).for_each(|row| {
        for pixel in row.chunks_exact_mut(4) {
            pixel.copy_from_slice(&BACKGROUND);
        }
    });

    let heights = height_map.as_raw();
    let blocks = block_map.as_raw();
    for row in 0..rows {
        for col in 0..cols {
            let index = ((row * cols + col) * 4) as usize;
            if heights[index + 3] == 0 {
                continue;
            }
            // The height map stores the level split over two channels with a
            // fixed offset so negative levels fit in the unsigned channels.
            let level = heights[index] as i64 + heights[index + 1] as i64 * 256
                - HEIGHT_OFFSET;
            let tile = blocks[index] as usize;
            if tile == 0 || level < 1 {
                continue;
            }
            let base = tile * 4;
            let colour = [
                tile_rgba[base],
                tile_rgba[base + 1],
                tile_rgba[base + 2],
                tile_rgba[base + 3],
            ];

            // Python floors negative divisions, Rust truncates; the product is
            // always even, so both agree, but keep the floor for safety.
            let iso_x = (col - row) * TILE_W / 2 + out_w / 2;
            let iso_y = (col + row) * TILE_H / 2 + 100 - (level * 6) / 5;

            fill_rect(&mut buffer, out_w, out_h, iso_x, iso_y, TILE_W, TILE_H, colour);
            if level > sea_level {
                let side_h = (level - sea_level).min(18);
                let shaded = [
                    (colour[0] as u32 * 65 / 100) as u8,
                    (colour[1] as u32 * 65 / 100) as u8,
                    (colour[2] as u32 * 65 / 100) as u8,
                    SIDE_ALPHA,
                ];
                fill_rect(
                    &mut buffer,
                    out_w,
                    out_h,
                    iso_x + TILE_W / 2,
                    iso_y + TILE_H,
                    TILE_W / 2,
                    side_h,
                    shaded,
                );
            }
        }
    }

    let image = RgbaImage::from_raw(out_w as u32, out_h as u32, buffer)
        .ok_or_else(|| py_err("iso: could not assemble the output image".into()))?;
    let file = File::create(&out_png)
        .map_err(|err| py_err(format!("iso: cannot write {}: {err}", out_png.display())))?;
    let writer = BufWriter::new(file);
    let encoder = PngEncoder::new_with_quality(
        writer,
        CompressionType::Fast,
        FilterType::Sub,
    );
    encoder
        .write_image(
            image.as_raw(),
            out_w as u32,
            out_h as u32,
            image::ExtendedColorType::Rgba8,
        )
        .map_err(|err| py_err(format!("iso: PNG encode failed: {err}")))?;
    Ok(())
}
