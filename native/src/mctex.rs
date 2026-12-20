//! Block texture atlas builder ported from ``nexi/mctex.py``.

use image::imageops::{self, FilterType};
use image::{ImageFormat, RgbaImage};
use serde_json::{json, Map, Value};
use sha1::{Digest, Sha1};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use zip::ZipArchive;

pub const TILE: u32 = 16;
pub const ATLAS_TILE: u32 = 32;
pub const COLS: u32 = 16;
pub const ROWS: u32 = 16;
pub const MAX_TILES: u32 = COLS * ROWS;
const ATLAS_VERSION: u32 = 4;

const GRASS_TINT: [u8; 3] = [0x91, 0xBD, 0x59];
const FOLIAGE_TINT: [u8; 3] = [0x48, 0xB5, 0x18];
const WATER_TINT: [u8; 3] = [0x3F, 0x76, 0xE4];
const LAVA_TINT: [u8; 3] = [0xFF, 0x9A, 0x3C];

const GRASSY: &[&str] = &["grass_block_top", "grass_block_side_overlay", "fern", "short_grass",
    "tall_grass", "sugar_cane", "grass"];
const LEAVES: &[&str] = &["leaves", "vine", "lily_pad", "moss_block", "azalea"];

fn top_alias(name: &str) -> &str {
    match name {
        "grass_block" => "grass_block_top",
        "dirt_path" => "dirt_path_top",
        "farmland" => "farmland",
        "water" => "water_still",
        "bubble_column" => "water_still",
        "flowing_water" => "water_flow",
        "lava" => "lava_still",
        "flowing_lava" => "lava_flow",
        "snow" => "snow",
        "podzol" => "podzol_top",
        "mycelium" => "mycelium_top",
        "crimson_nylium" => "crimson_nylium",
        "warped_nylium" => "warped_nylium",
        "red_sand" => "red_sand",
        "soul_sand" => "soul_sand",
        "soul_soil" => "soul_soil",
        "cactus" => "cactus_top",
        "sugar_cane" => "sugar_cane",
        "bamboo" => "bamboo_stalk",
        "scaffolding" => "scaffolding_top",
        other => other,
    }
}

fn side_alias<'a>(name: &'a str, top: &'a str) -> &'a str {
    match name {
        "grass_block" => "grass_block_side",
        "dirt_path" => "dirt_path_side",
        "podzol" => "podzol_side",
        "mycelium" => "mycelium_side",
        "snow" => "snow",
        "cactus" => "cactus_side",
        "scaffolding" => "scaffolding_side",
        "crimson_nylium" => "netherrack",
        "warped_nylium" => "netherrack",
        _ => {
            // default maps to top alias value, need special handling below since lifetime
            let _ = top;
            ""
        }
    }
}

pub fn short_name(name: &str) -> String {
    name.split(':').last().unwrap_or("").trim().to_lowercase()
}

pub fn is_rendered_block(name: &str) -> bool {
    let short = short_name(name);
    !short.is_empty() && !matches!(short.as_str(),
        "air" | "cave_air" | "void_air" | "structure_void" | "barrier" | "light" | "moving_piston")
}

type JarCache = Mutex<HashMap<String, Option<PathBuf>>>;

fn jar_cache() -> &'static JarCache {
    static CACHE: OnceLock<JarCache> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn find_version_jar(mc_root: &str, version: &str) -> String {
    let key = format!("{}\u{1}{}", mc_root, version);
    if let Ok(cache) = jar_cache().lock() {
        if let Some(cached) = cache.get(&key) {
            match cached {
                None => return String::new(),
                Some(path) if path.is_file() => return path.to_string_lossy().into_owned(),
                _ => {}
            }
        }
    }
    let found = find_version_jar_uncached(mc_root, version);
    let result = found.as_ref().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
    if let Ok(mut cache) = jar_cache().lock() {
        cache.insert(key, found);
    }
    result
}

fn find_version_jar_uncached(mc_root: &str, version: &str) -> Option<PathBuf> {
    let versions = Path::new(mc_root).join("versions");
    if !version.is_empty() {
        let mut candidates: Vec<PathBuf> = vec![versions.join(version).join(format!("{}.jar", version))];
        let exact = versions.join(version);
        if exact.is_dir() {
            let mut extra: Vec<PathBuf> = fs::read_dir(&exact).ok()
                .map(|rd| rd.filter_map(|e| e.ok()).map(|e| e.path())
                    .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("jar")).collect())
                .unwrap_or_default();
            extra.sort();
            extra.reverse();
            candidates.extend(extra);
        }
        for candidate in candidates {
            if let Ok(meta) = fs::metadata(&candidate) {
                if meta.is_file() && meta.len() > 1024 {
                    return Some(candidate);
                }
            }
        }
    }
    let mut jars: Vec<(std::time::SystemTime, PathBuf)> = Vec::new();
    let Ok(entries) = fs::read_dir(&versions) else { return None };
    for entry in entries.filter_map(|e| e.ok()) {
        let dir = entry.path();
        if !dir.is_dir() { continue; }
        let Ok(inner) = fs::read_dir(&dir) else { continue };
        for item in inner.filter_map(|e| e.ok()) {
            let path = item.path();
            if path.extension().and_then(|e| e.to_str()) != Some("jar") { continue; }
            let Ok(meta) = fs::metadata(&path) else { continue };
            if !meta.is_file() { continue; }
            let mtime = meta.modified().unwrap_or(std::time::UNIX_EPOCH);
            jars.push((mtime, path));
        }
    }
    jars.sort_by(|a, b| b.0.cmp(&a.0));
    for (_, jar) in jars.into_iter().take(6) {
        let Ok(file) = File::open(&jar) else { continue };
        let Ok(archive) = ZipArchive::new(file) else { continue };
        if archive.file_names().any(|n| n.starts_with("assets/minecraft/textures/block/")) {
            return Some(jar);
        }
    }
    None
}

fn read_tile(archive: &mut ZipArchive<File>, names: &HashSet<String>, texture: &str) -> Option<RgbaImage> {
    let path = format!("assets/minecraft/textures/block/{}.png", texture);
    if !names.contains(&path) {
        return None;
    }
    let mut bytes = Vec::new();
    {
        use std::io::Read;
        let mut file = archive.by_name(&path).ok()?;
        file.read_to_end(&mut bytes).ok()?;
    }
    let image = image::load_from_memory_with_format(&bytes, ImageFormat::Png).ok()?;
    let mut image = image.to_rgba8();
    if image.height() > image.width() && image.height() % image.width() == 0 {
        let w = image.width();
        image = imageops::crop_imm(&image, 0, 0, w, w).to_image();
    }
    if image.width() != TILE || image.height() != TILE {
        image = imageops::resize(&image, TILE, TILE, FilterType::Nearest);
    }
    Some(image)
}

fn tint(image: &RgbaImage, colour: [u8; 3]) -> RgbaImage {
    let mut out = image.clone();
    for pixel in out.pixels_mut() {
        let [r, g, b, a] = pixel.0;
        pixel.0 = [
            ((r as u32 * colour[0] as u32) / 255) as u8,
            ((g as u32 * colour[1] as u32) / 255) as u8,
            ((b as u32 * colour[2] as u32) / 255) as u8,
            a,
        ];
    }
    out
}

fn tint_for(texture: &str) -> Option<[u8; 3]> {
    if texture.contains("water") {
        return Some(WATER_TINT);
    }
    if texture.contains("lava") {
        return Some(LAVA_TINT);
    }
    if texture.starts_with("grass") || GRASSY.contains(&texture) {
        return Some(GRASS_TINT);
    }
    if LEAVES.iter().any(|w| texture.contains(w)) {
        return Some(FOLIAGE_TINT);
    }
    None
}

fn fallback_tile(name: &str) -> RgbaImage {
    let mut hasher = Sha1::new();
    hasher.update(name.as_bytes());
    let digest = hasher.finalize();
    let base = [
        90 + (digest[0] as u32 % 110),
        90 + (digest[1] as u32 % 110),
        90 + (digest[2] as u32 % 110),
    ];
    let mut image = RgbaImage::new(TILE, TILE);
    for index in 0..(TILE * TILE) {
        let shade = 0.86 + (((index * 37 + digest[0] as u32) % 13) as f64) / 100.0;
        let r = ((base[0] as f64 * shade) as i64).min(255).max(0) as u8;
        let g = ((base[1] as f64 * shade) as i64).min(255).max(0) as u8;
        let b = ((base[2] as f64 * shade) as i64).min(255).max(0) as u8;
        image.put_pixel(index % TILE, index / TILE, image::Rgba([r, g, b, 255]));
    }
    image
}

fn place(atlas: &mut RgbaImage, image: &RgbaImage, index: u32) {
    let scaled = imageops::resize(image, ATLAS_TILE, ATLAS_TILE, FilterType::Nearest);
    let left = (index % COLS) * ATLAS_TILE;
    let top = (index / COLS) * ATLAS_TILE;
    imageops::overlay(atlas, &scaled, left as i64, top as i64);
}

fn palette_key(version: &str, names: &[String]) -> String {
    let mut hasher = Sha1::new();
    hasher.update(format!("{}|{}", ATLAS_VERSION, version).as_bytes());
    for name in names {
        hasher.update(name.as_bytes());
    }
    let digest = hex_digest(&hasher.finalize());
    digest[..16].to_string()
}

fn hex_digest(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push_str(&format!("{:02x}", b));
    }
    out
}

pub fn build_atlas(mc_root: &str, atlas_dir: &str, version: &str, block_names_json: &str) -> String {
    let parsed: Value = serde_json::from_str(block_names_json).unwrap_or(Value::Null);
    let mut name_set: HashSet<String> = HashSet::new();
    if let Some(items) = parsed.as_array() {
        for item in items {
            let text = match item {
                Value::String(s) => s.clone(),
                Value::Null => String::new(),
                other => other.to_string(),
            };
            if !text.is_empty() {
                let short = short_name(&text);
                if !short.is_empty() {
                    name_set.insert(short);
                }
            }
        }
    }
    let mut names: Vec<String> = name_set.into_iter().collect();
    names.sort();
    let dir = Path::new(atlas_dir);
    let _ = fs::create_dir_all(dir);
    let key = palette_key(version, &names);
    let png = dir.join(format!("atlas-{}.png", key));
    let meta = dir.join(format!("atlas-{}.json", key));
    if png.is_file() && meta.is_file() {
        if let Ok(text) = fs::read_to_string(&meta) {
            if let Ok(Value::Object(data)) = serde_json::from_str::<Value>(&text) {
                if let Some(tiles) = data.get("tiles").filter(|t| t.as_object().map(|m| !m.is_empty()).unwrap_or(false)) {
                    return json!({"path": png.to_string_lossy(), "tiles": tiles, "cached": true}).to_string();
                }
            }
        }
    }

    let jar = find_version_jar(mc_root, version);
    let mut tiles: Map<String, Value> = Map::new();
    let mut atlas = RgbaImage::new(COLS * ATLAS_TILE, ROWS * ATLAS_TILE);
    let mut used: u32 = 0;
    if !jar.is_empty() {
        if let Ok(file) = File::open(&jar) {
            if let Ok(mut archive) = ZipArchive::new(file) {
                let available: HashSet<String> = archive.file_names().map(|s| s.to_string()).collect();
                // Need owned names to avoid borrow conflict with by_name: iterate clone
                for name in names.clone() {
                    let top_name = top_alias(&name).to_string();
                    let side_value = {
                        let alias = side_alias(&name, &top_name);
                        if alias.is_empty() { top_name.clone() } else { alias.to_string() }
                    };
                    if used >= MAX_TILES - 1 {
                        break;
                    }
                    let mut top = read_tile(&mut archive, &available, &top_name);
                    if top.is_none() {
                        top = read_tile(&mut archive, &available, &name);
                    }
                    let Some(mut top_image) = top else { continue };
                    used += 1;
                    let top_index = used;
                    let tint_colour = tint_for(&top_name).or_else(|| tint_for(&name));
                    if let Some(colour) = tint_colour {
                        top_image = tint(&top_image, colour);
                    }
                    place(&mut atlas, &top_image, top_index);
                    let side_index;
                    if side_value == top_name {
                        side_index = top_index;
                    } else {
                        let side = read_tile(&mut archive, &available, &side_value);
                        if let Some(mut side_image) = side {
                            if used < MAX_TILES - 1 {
                                used += 1;
                                side_index = used;
                                if let Some(colour) = tint_for(&side_value) {
                                    side_image = tint(&side_image, colour);
                                }
                                place(&mut atlas, &side_image, side_index);
                            } else {
                                side_index = top_index;
                            }
                        } else {
                            side_index = top_index;
                        }
                    }
                    tiles.insert(name, json!({"top": top_index, "side": side_index}));
                }
            }
        }
    }

    for name in &names {
        if tiles.contains_key(name) || used >= MAX_TILES - 1 {
            continue;
        }
        used += 1;
        tiles.insert(name.clone(), json!({"top": used, "side": used}));
        place(&mut atlas, &fallback_tile(name), used);
    }

    let _ = image::save_buffer_with_format(&png, atlas.as_raw(), atlas.width(), atlas.height(),
                                           image::ColorType::Rgba8, ImageFormat::Png);
    let _ = fs::write(&meta, json!({"tiles": tiles}).to_string());
    json!({"path": png.to_string_lossy(), "tiles": tiles, "cached": false}).to_string()
}

