//! Asset source discovery ported from ``nexi/blockassets.py``.

use serde_json::Value;
use sha1::{Digest, Sha1};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

fn mtime_ns(path: &Path) -> i64 {
    fs::metadata(path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos() as i64)
        .unwrap_or(0)
}

pub fn enabled_packs(path: &str) -> Vec<String> {
    let Ok(bytes) = fs::read(path) else { return Vec::new() };
    let text = String::from_utf8_lossy(&bytes);
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    for line in text.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        if !line.starts_with("resourcePacks:") {
            continue;
        }
        let raw = line.split_once(':').map(|(_, v)| v.trim()).unwrap_or("");
        let Ok(Value::Array(items)) = serde_json::from_str::<Value>(raw) else {
            return Vec::new();
        };
        let mut names = Vec::new();
        for entry in items {
            let text = match &entry {
                Value::String(s) => s.clone(),
                Value::Null => "None".to_string(),
                other => other.to_string(),
            };
            if let Some(stripped) = text.strip_prefix("file/") {
                names.push(stripped.to_string());
            }
        }
        return names;
    }
    Vec::new()
}

pub fn discover(game_dir: &str) -> Vec<String> {
    let game = Path::new(game_dir);
    let mut paths: Vec<String> = Vec::new();
    let options = game.join("options.txt");
    let mut packs = enabled_packs(&options.to_string_lossy());
    packs.reverse();
    for name in packs {
        let pack: PathBuf = game.join("resourcepacks").join(&name);
        if pack.is_file() || pack.is_dir() {
            paths.push(pack.to_string_lossy().into_owned());
        }
    }
    let mut jars: Vec<PathBuf> = Vec::new();
    if let Ok(entries) = fs::read_dir(game.join("mods")) {
        for entry in entries.filter_map(|e| e.ok()) {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase();
            if ext == "jar" {
                jars.push(path);
            }
        }
    }
    jars.sort_by_key(|p| p.file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default());
    for jar in jars {
        paths.push(jar.to_string_lossy().into_owned());
    }
    paths
}

pub fn signature(paths_json: &str) -> String {
    let parsed: Value = serde_json::from_str(paths_json).unwrap_or(Value::Null);
    let items = parsed.as_array().cloned().unwrap_or_default();
    let mut hasher = Sha1::new();
    for item in items {
        let text = match item {
            Value::String(s) => s,
            Value::Null => String::new(),
            other => other.to_string(),
        };
        let path = Path::new(&text);
        let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let (size, stamp) = match fs::metadata(path) {
            Ok(meta) => {
                let size = if meta.is_dir() { 0 } else { meta.len() as i64 };
                let stamp = meta.modified().ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_nanos() as i64)
                    .unwrap_or(0);
                (size, stamp)
            }
            Err(_) => (0, 0),
        };
        hasher.update(format!("{}:{}:{}|", name, size, stamp).as_bytes());
    }
    let digest: String = hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    digest[..16].to_string()
}

#[allow(dead_code)]
fn _keep(_: i64) {
    let _ = mtime_ns(Path::new("."));
}
