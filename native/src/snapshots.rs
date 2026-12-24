//! Rust port of ``nexi/snapshots.py``: build snapshots, diffs, restore, sync.

use crate::text_utils::{atomic_write_text, safe_filename};
use chrono::Local;
use regex::Regex;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

const VCS_DIR_NAME: &str = ".nexigit";
const OBJECTS_DIR: &str = "objects";
const MANIFESTS_DIR: &str = "manifests";
const INDEX_FILE: &str = "index.json";
const CACHE_FILE: &str = "cache.json";
const MANIFEST_VERSION: i64 = 1;
const EXCLUDED_DIRS: &[&str] = &[
    "saves", "screenshots", "logs", "crash-reports", "backups", "debug",
    ".mixin.out", "downloads", ".nexigit",
];
const STATE_FILES: &[&str] = &["installed_mods.json", "installed_packs.json"];
const RUNTIME_KEYS: &[&str] = &["created", "last_played", "playtime", "shared"];

fn snapshot_id_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[A-Za-z0-9._-]{1,120}$").unwrap())
}

fn vcs_dir(root: &Path) -> PathBuf { root.join(VCS_DIR_NAME) }
fn objects_dir(root: &Path) -> PathBuf { vcs_dir(root).join(OBJECTS_DIR) }
fn manifests_dir(root: &Path) -> PathBuf { vcs_dir(root).join(MANIFESTS_DIR) }
fn index_path(root: &Path) -> PathBuf { vcs_dir(root).join(INDEX_FILE) }
fn cache_path(root: &Path) -> PathBuf { vcs_dir(root).join(CACHE_FILE) }
fn object_path(root: &Path, digest: &str) -> PathBuf {
    let head: String = digest.chars().take(2).collect();
    objects_dir(root).join(head).join(digest)
}
fn manifest_path(root: &Path, snapshot_id: &str) -> PathBuf {
    manifests_dir(root).join(format!("{}.json", snapshot_id))
}

fn read_json(path: &Path) -> Option<Value> {
    let text = fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

fn empty_index() -> Value {
    json!({"version": MANIFEST_VERSION, "snapshots": [], "head": ""})
}

fn as_i64(value: Option<&Value>) -> i64 {
    match value {
        Some(Value::Number(n)) => n.as_i64().or_else(|| n.as_f64().map(|f| f as i64)).unwrap_or(0),
        Some(Value::String(s)) => s.trim().parse::<i64>().unwrap_or(0),
        Some(Value::Bool(b)) => i64::from(*b),
        _ => 0,
    }
}

fn as_string(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(true)) => "True".to_string(),
        Some(Value::Bool(false)) => "False".to_string(),
        Some(Value::Null) | None => String::new(),
        Some(other) => other.to_string(),
    }
}

pub fn read_index(root: &str) -> String {
    let root = Path::new(root);
    let data = read_json(&index_path(root)).unwrap_or(Value::Null);
    let mut clean: Vec<Value> = Vec::new();
    if let Some(snapshots) = data.get("snapshots").and_then(Value::as_array) {
        for item in snapshots {
            let Some(obj) = item.as_object() else { continue };
            let id = as_string(obj.get("id"));
            if id.is_empty() { continue; }
            let message = {
                let raw = as_string(obj.get("message"));
                if raw.is_empty() { "Snapshot".to_string() } else { raw }
            };
            let mut item = json!({
                "id": id,
                "message": message,
                "created": as_string(obj.get("created")),
                "files": as_i64(obj.get("files")),
                "bytes": as_i64(obj.get("bytes")),
                "added": as_i64(obj.get("added")),
                "modified": as_i64(obj.get("modified")),
                "removed": as_i64(obj.get("removed")),
                "parent": as_string(obj.get("parent")),
            });
            if obj.contains_key("auto") {
                item["auto"] = json!(obj.get("auto").and_then(Value::as_bool).unwrap_or(false));
            }
            let action = as_string(obj.get("action"));
            if !action.is_empty() {
                item["action"] = json!(action);
            }
            if let Some(metadata) = obj.get("metadata") {
                item["metadata"] = metadata.clone();
            }
            clean.push(item);
        }
    }
    clean.sort_by(|a, b| {
        let ca = a.get("created").and_then(Value::as_str).unwrap_or("");
        let cb = b.get("created").and_then(Value::as_str).unwrap_or("");
        cb.cmp(ca)
    });
    let mut head = data.get("head").and_then(Value::as_str).unwrap_or("").to_string();
    if !head.is_empty() && !clean.iter().any(|item| item.get("id").and_then(Value::as_str) == Some(head.as_str())) {
        head = clean.first().and_then(|item| item.get("id")).and_then(Value::as_str).unwrap_or("").to_string();
    }
    json!({"version": MANIFEST_VERSION, "snapshots": clean, "head": head}).to_string()
}

fn write_index(root: &Path, index: &Value) -> Result<(), String> {
    let payload = json!({
        "version": MANIFEST_VERSION,
        "snapshots": index.get("snapshots").cloned().unwrap_or_else(|| json!([])),
        "head": as_string(index.get("head")),
    });
    if !atomic_write_text(&index_path(root).to_string_lossy(), &serde_json::to_string_pretty(&payload).unwrap_or_default()) {
        return Err("Could not write the version index.".to_string());
    }
    Ok(())
}

pub fn read_manifest(root: &str, snapshot_id: &str) -> String {
    let root = Path::new(root);
    if !snapshot_id_re().is_match(snapshot_id) {
        return "None".to_string();
    }
    let Some(data) = read_json(&manifest_path(root, snapshot_id)) else {
        return "None".to_string();
    };
    let valid = data.as_object().map(|obj| obj.get("files").map(Value::is_object).unwrap_or(false)).unwrap_or(false);
    if !valid {
        return "None".to_string();
    }
    data.to_string()
}

fn hash_file(path: &Path) -> std::io::Result<(String, u64)> {
    let mut file = fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 1 << 20];
    let mut size = 0u64;
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 { break; }
        hasher.update(&buffer[..read]);
        size += read as u64;
    }
    Ok((format!("{:x}", hasher.finalize()), size))
}

fn read_cache(root: &Path) -> HashMap<String, (u64, u128, String)> {
    let Some(Value::Object(data)) = read_json(&cache_path(root)) else {
        return HashMap::new();
    };
    let mut clean = HashMap::new();
    for (name, entry) in data {
        let Some(obj) = entry.as_object() else { continue };
        let s = obj.get("s").map(|v| as_i64(Some(v)).max(0) as u64).unwrap_or(0);
        let m = obj.get("m").map(|v| as_i64(Some(v)).max(0) as u128).unwrap_or(0);
        let h = as_string(obj.get("h"));
        clean.insert(name, (s, m, h));
    }
    clean
}

fn write_cache(root: &Path, cache: &HashMap<String, (u64, u128, String)>) {
    let mut map = Map::new();
    for (name, (s, m, h)) in cache {
        map.insert(name.clone(), json!({"s": *s as i64, "m": *m as i64, "h": h}));
    }
    let text = serde_json::to_string(&Value::Object(map)).unwrap_or_default();
    let _ = atomic_write_text(&cache_path(root).to_string_lossy(), &text);
}

fn is_excluded_dir(name: &str) -> bool {
    let low = name.to_lowercase();
    EXCLUDED_DIRS.iter().any(|d| *d == low) || name.starts_with(".nexi")
}

fn walk_tracked(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    let mut dirs: Vec<PathBuf> = Vec::new();
    let mut files: Vec<PathBuf> = Vec::new();
    for entry in entries.filter_map(|e| e.ok()) {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        let Ok(ft) = entry.file_type() else { continue };
        if ft.is_symlink() { continue; }
        if ft.is_dir() {
            if !is_excluded_dir(&name) { dirs.push(path); }
        } else {
            files.push(path);
        }
    }
    dirs.sort_by_key(|p| p.file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default());
    files.sort_by_key(|p| p.file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default());
    for path in files {
        out.push(path);
    }
    for path in dirs {
        walk_tracked(&path, out);
    }
}

fn iter_tracked(root: &Path) -> Vec<(String, PathBuf)> {
    let mut out = Vec::new();
    let game = root.join("minecraft");
    if game.is_dir() {
        let mut paths = Vec::new();
        walk_tracked(&game, &mut paths);
        for path in paths {
            let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            if name.ends_with(".restore") || name.ends_with(".part") || name.ends_with(".tmp") {
                continue;
            }
            let Ok(meta) = fs::metadata(&path) else { continue };
            if !meta.is_file() { continue; }
            let rel = path.strip_prefix(root).ok().map(|p| p.to_string_lossy().replace('\\', "/"));
            if let Some(rel) = rel {
                out.push((rel, path));
            }
        }
    }
    for name in STATE_FILES {
        let path = root.join(name);
        if path.is_file() {
            out.push((name.to_string(), path));
        }
    }
    out
}

fn collect_files_map(root: &Path, use_cache: bool) -> Map<String, Value> {
    let mut cache = if use_cache { read_cache(root) } else { HashMap::new() };
    let cache_existed = cache_path(root).is_file();
    let mut changed_cache = !use_cache;
    let mut files = Map::new();
    for (relative, path) in iter_tracked(root) {
        let Ok(meta) = fs::metadata(&path) else { continue };
        let size = meta.len();
        let mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let digest = match cache.get(&relative) {
            Some((s, m, h)) if *s == size && *m == mtime && !h.is_empty() => h.clone(),
            _ => match hash_file(&path) {
                Ok((digest, _)) => {
                    cache.insert(relative.clone(), (size, mtime, digest.clone()));
                    changed_cache = true;
                    digest
                }
                Err(_) => continue,
            },
        };
        files.insert(relative, json!({"hash": digest, "size": size as i64}));
    }
    if changed_cache || !cache_existed {
        write_cache(root, &cache);
    }
    files
}

pub fn collect_files(root: &str, use_cache: bool) -> String {
    Value::Object(collect_files_map(Path::new(root), use_cache)).to_string()
}

fn store_object(root: &Path, path: &Path, digest: &str) -> std::io::Result<()> {
    let target = object_path(root, digest);
    if target.is_file() { return Ok(()); }
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)?;
    }
    let temp = target.with_file_name(format!("{}.part", target.file_name().unwrap().to_string_lossy()));
    let result = fs::copy(path, &temp).and_then(|_| fs::rename(&temp, &target));
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result.map(|_| ())
}

fn copy_object(source_root: &Path, target_root: &Path, digest: &str) -> bool {
    let source = object_path(source_root, digest);
    if !source.is_file() { return false; }
    let target = object_path(target_root, digest);
    if target.is_file() { return true; }
    if let Some(parent) = target.parent() {
        if fs::create_dir_all(parent).is_err() { return false; }
    }
    let temp = target.with_file_name(format!("{}.part", target.file_name().unwrap().to_string_lossy()));
    match fs::copy(&source, &temp).and_then(|_| fs::rename(&temp, &target)) {
        Ok(_) => true,
        Err(_) => { let _ = fs::remove_file(&temp); false }
    }
}

fn profile_payload(root: &Path) -> Value {
    let Some(Value::Object(data)) = read_json(&root.join("instance.json")) else {
        return json!({});
    };
    let mut map = Map::new();
    for (key, value) in data {
        if !key.starts_with('_') { map.insert(key, value); }
    }
    Value::Object(map)
}

fn compare_files(current: &Map<String, Value>, previous: &Map<String, Value>) -> (Vec<String>, Vec<String>, Vec<String>) {
    let mut added = Vec::new();
    let mut removed = Vec::new();
    let mut modified = Vec::new();
    for name in current.keys() {
        if !previous.contains_key(name) {
            added.push(name.clone());
        } else {
            let ch = current[name].get("hash").and_then(Value::as_str).unwrap_or("");
            let ph = previous[name].get("hash").and_then(Value::as_str).unwrap_or("");
            if ch != ph { modified.push(name.clone()); }
        }
    }
    for name in previous.keys() {
        if !current.contains_key(name) { removed.push(name.clone()); }
    }
    (added, modified, removed)
}

fn new_id() -> String {
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let mut h = Sha256::new();
    h.update(nanos.to_le_bytes());
    h.update(std::process::id().to_le_bytes());
    let digest = format!("{:x}", h.finalize());
    format!("{}-{}", Local::now().format("%Y%m%d-%H%M%S"), &digest[..6])
}

pub fn create_snapshot(root: &str, message: &str) -> Result<String, String> {
    create_snapshot_inner(root, message, None)
}

/// Like ``create_snapshot`` but stores extra metadata (for automatic
/// pre-change backups) in the manifest and index entry.
pub fn create_snapshot_with_metadata(
    root: &str,
    message: &str,
    metadata: &str,
) -> Result<String, String> {
    let parsed: Value = serde_json::from_str(metadata).unwrap_or(Value::Null);
    let metadata = if parsed.is_object() || parsed.is_array() {
        Some(parsed)
    } else {
        None
    };
    create_snapshot_inner(root, message, metadata)
}

/// Index entries stay small: the full recipe lives in the snapshot manifest,
/// while the index keeps only a short summary of it for the version list.
fn index_metadata(meta: &Value) -> Value {
    let mut compact = meta.clone();
    let Some(obj) = compact.as_object_mut() else {
        return compact;
    };
    let Some(recipe) = obj.remove("recipe") else {
        return compact;
    };
    let count = |key: &str| -> usize {
        match recipe.get(key) {
            Some(Value::Object(map)) => map.len(),
            Some(Value::Array(items)) => items.len(),
            _ => 0,
        }
    };
    let profile = recipe.get("profile").cloned().unwrap_or_else(|| json!({}));
    let summarize = |value: &Value| -> Value {
        if let Value::Object(map) = value {
            json!({
                "name": map.get("name").cloned().unwrap_or(Value::Null),
                "version": map.get("version").cloned().unwrap_or(Value::Null),
                "loader": map.get("loader").cloned().unwrap_or(Value::Null),
            })
        } else {
            Value::Null
        }
    };
    obj.insert(
        "recipe_summary".to_string(),
        json!({
            "profile": summarize(&profile),
            "mods": count("mods"),
            "packs": count("packs"),
        }),
    );
    compact
}

fn create_snapshot_inner(
    root: &str,
    message: &str,
    metadata: Option<Value>,
) -> Result<String, String> {
    let root = Path::new(root);
    let index: Value = serde_json::from_str(&read_index(&root.to_string_lossy())).unwrap_or_else(|_| empty_index());
    let head = index.get("head").and_then(Value::as_str).unwrap_or("").to_string();
    let previous: Option<Value> = if head.is_empty() {
        None
    } else {
        let text = read_manifest(&root.to_string_lossy(), &head);
        if text == "None" { None } else { serde_json::from_str(&text).ok() }
    };
    let files = collect_files_map(root, true);
    for relative in files.keys() {
        let path = root.join(relative);
        let digest = files[relative].get("hash").and_then(Value::as_str).unwrap_or("");
        if let Err(err) = store_object(root, &path, digest) {
            return Err(format!("Could not store {}: {}", relative, err));
        }
    }
    let empty_map = Map::new();
    let prev_files = previous
        .as_ref()
        .and_then(|m| m.get("files"))
        .and_then(Value::as_object)
        .unwrap_or(&empty_map);
    let (added, modified, removed) = compare_files(&files, prev_files);
    let snapshot_id = new_id();
    let clean_message = {
        let text: String = message.trim().chars().take(120).collect();
        if text.is_empty() { "Snapshot".to_string() } else { text }
    };
    let mut manifest = json!({
        "version": MANIFEST_VERSION,
        "id": snapshot_id,
        "parent": head,
        "message": clean_message,
        "created": Local::now().format("%Y-%m-%dT%H:%M:%S").to_string(),
        "files": Value::Object(files.clone()),
        "profile": profile_payload(root),
        "added": added.len(),
        "modified": modified.len(),
        "removed": removed.len(),
    });
    if let Some(meta) = &metadata {
        manifest["metadata"] = meta.clone();
    }
    if fs::create_dir_all(manifests_dir(root)).is_err() {
        return Err("Could not write the version manifest.".to_string());
    }
    if !atomic_write_text(&manifest_path(root, &snapshot_id).to_string_lossy(), &serde_json::to_string_pretty(&manifest).unwrap_or_default()) {
        return Err("Could not write the version manifest.".to_string());
    }
    let total_bytes: i64 = files.values().map(|entry| as_i64(entry.get("size"))).sum();
    let mut entry = json!({
        "id": snapshot_id,
        "message": clean_message,
        "created": Local::now().format("%Y-%m-%dT%H:%M:%S").to_string(),
        "files": files.len(),
        "bytes": total_bytes,
        "added": added.len(),
        "modified": modified.len(),
        "removed": removed.len(),
        "parent": head,
    });
    if let Some(meta) = &metadata {
        let auto = meta.get("kind").and_then(Value::as_str) == Some("auto-backup");
        if auto {
            entry["auto"] = json!(true);
        }
        let action = meta.get("action").and_then(Value::as_str).unwrap_or("");
        if !action.is_empty() {
            entry["action"] = json!(action);
        }
        entry["metadata"] = index_metadata(meta);
    }
    let mut updated = index.clone();
    let mut snapshots = updated.get("snapshots").and_then(Value::as_array).cloned().unwrap_or_default();
    snapshots.insert(0, entry.clone());
    updated["snapshots"] = Value::Array(snapshots);
    updated["head"] = Value::String(snapshot_id);
    write_index(root, &updated)?;
    Ok(entry.to_string())
}

fn diff_entries(current: &Map<String, Value>, base_files: &Map<String, Value>, limit: usize) -> Value {
    let (added, modified, removed) = compare_files(current, base_files);
    let mut rows: Vec<(String, Value)> = Vec::new();
    for (kind, names) in [("added", &added), ("modified", &modified), ("removed", &removed)] {
        for name in names {
            let entry = current.get(name).or_else(|| base_files.get(name));
            let size = entry.map(|e| as_i64(e.get("size"))).unwrap_or(0);
            rows.push((name.to_lowercase(), json!({"kind": kind, "path": name, "size": size})));
        }
    }
    rows.sort_by(|a, b| a.0.cmp(&b.0));
    let total = rows.len();
    let truncated = total > limit;
    let files: Vec<Value> = rows.into_iter().take(limit).map(|(_, row)| row).collect();
    json!({
        "total": total,
        "counts": {"added": added.len(), "modified": modified.len(), "removed": removed.len()},
        "files": files,
        "truncated": truncated,
    })
}

fn empty_diff() -> Value {
    json!({"total": 0, "counts": {"added": 0, "modified": 0, "removed": 0}, "files": [], "truncated": false})
}

pub fn status(root: &str, base_id: &str) -> String {
    let root_path = Path::new(root);
    if base_id.is_empty() { return empty_diff().to_string(); }
    let manifest_text = read_manifest(root, base_id);
    if manifest_text == "None" { return empty_diff().to_string(); }
    let manifest: Value = serde_json::from_str(&manifest_text).unwrap_or(Value::Null);
    let empty = Map::new();
    let base = manifest.get("files").and_then(Value::as_object).unwrap_or(&empty);
    let current = collect_files_map(root_path, true);
    diff_entries(&current, base, 300).to_string()
}

pub fn diff_snapshots(root: &str, base_id: &str, target_id: &str, limit: usize) -> Result<String, String> {
    let base_text = read_manifest(root, base_id);
    if base_text == "None" { return Err("The base version was not found.".to_string()); }
    let target_text = read_manifest(root, target_id);
    if target_text == "None" { return Err("The compared version was not found.".to_string()); }
    let base: Value = serde_json::from_str(&base_text).unwrap_or(Value::Null);
    let target: Value = serde_json::from_str(&target_text).unwrap_or(Value::Null);
    let empty = Map::new();
    let target_files = target.get("files").and_then(Value::as_object).unwrap_or(&empty);
    let base_files = base.get("files").and_then(Value::as_object).unwrap_or(&empty);
    Ok(diff_entries(target_files, base_files, limit).to_string())
}

pub fn state(root: &str, include_status: bool) -> String {
    let index: Value = serde_json::from_str(&read_index(root)).unwrap_or_else(|_| empty_index());
    let head = index.get("head").and_then(Value::as_str).unwrap_or("").to_string();
    let snapshots = index.get("snapshots").cloned().unwrap_or_else(|| json!([]));
    let changes = if include_status && !head.is_empty() {
        serde_json::from_str::<Value>(&status(root, &head)).unwrap_or_else(|_| empty_diff())
    } else {
        empty_diff()
    };
    let payload = json!({
        "head": head,
        "snapshots": snapshots,
        "changes": changes,
        "has_snapshots": index.get("snapshots").and_then(Value::as_array).map(|a| !a.is_empty()).unwrap_or(false),
    });
    payload.to_string()
}

fn restore_profile(root: &Path, saved: &Value) -> Result<(), String> {
    let Some(saved_obj) = saved.as_object().filter(|m| !m.is_empty()) else { return Ok(()); };
    let path = root.join("instance.json");
    let current = read_json(&path).unwrap_or(Value::Null);
    let current_obj = current.as_object().cloned().unwrap_or_default();
    let mut merged = Map::new();
    for (key, value) in saved_obj {
        if !key.starts_with('_') { merged.insert(key.clone(), value.clone()); }
    }
    for key in RUNTIME_KEYS {
        if let Some(value) = current_obj.get(*key) {
            merged.insert((*key).to_string(), value.clone());
        }
    }
    let no_version = merged.get("version").map(|v| match v { Value::String(s) => s.is_empty(), Value::Null => true, _ => false }).unwrap_or(true);
    if no_version {
        merged.insert("version".to_string(), current_obj.get("version").cloned().unwrap_or_else(|| json!("")));
    }
    let no_name = merged.get("name").map(|v| match v { Value::String(s) => s.is_empty(), Value::Null => true, _ => false }).unwrap_or(true);
    if no_name {
        let name = current_obj.get("name").and_then(Value::as_str).unwrap_or("");
        let fallback = root.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let value = if name.is_empty() { fallback } else { name.to_string() };
        merged.insert("name".to_string(), Value::String(value));
    }
    if !atomic_write_text(&path.to_string_lossy(), &serde_json::to_string_pretty(&Value::Object(merged)).unwrap_or_default()) {
        return Err("Could not restore the profile settings.".to_string());
    }
    Ok(())
}

fn clear_untracked(root: &Path, tracked: &Map<String, Value>) -> usize {
    let game = root.join("minecraft");
    if !game.is_dir() { return 0; }
    let mut removed = 0usize;
    let mut folders: Vec<PathBuf> = Vec::new();
    let mut paths = Vec::new();
    walk_tracked(&game, &mut paths);
    for path in paths {
        let Ok(rel) = path.strip_prefix(root) else { continue };
        let relative = rel.to_string_lossy().replace('\\', "/");
        if tracked.contains_key(&relative) { continue; }
        let Ok(meta) = fs::symlink_metadata(&path) else { continue };
        if meta.file_type().is_symlink() || !meta.is_file() { continue; }
        if fs::remove_file(&path).is_ok() {
            removed += 1;
            if let Some(parent) = path.parent() { folders.push(parent.to_path_buf()); }
        }
    }
    for name in STATE_FILES {
        if tracked.contains_key(*name) { continue; }
        let path = root.join(name);
        if path.is_file() && fs::remove_file(&path).is_ok() { removed += 1; }
    }
    folders.sort_by(|a, b| b.components().count().cmp(&a.components().count()));
    folders.dedup();
    for folder in folders {
        let mut current = folder;
        while current != game && current != root {
            if fs::remove_dir(&current).is_err() { break; }
            let Some(parent) = current.parent() else { break };
            current = parent.to_path_buf();
        }
    }
    removed
}

pub fn restore_snapshot(root: &str, snapshot_id: &str) -> Result<String, String> {
    let root = Path::new(root);
    let manifest_text = read_manifest(&root.to_string_lossy(), snapshot_id);
    if manifest_text == "None" { return Err("That version was not found.".to_string()); }
    let manifest: Value = serde_json::from_str(&manifest_text).map_err(|e| e.to_string())?;
    let empty = Map::new();
    let files = manifest.get("files").and_then(Value::as_object).unwrap_or(&empty);
    let missing = files.iter().filter(|(_, entry)| {
        let hash = entry.get("hash").and_then(Value::as_str).unwrap_or("");
        !object_path(root, hash).is_file()
    }).count();
    if missing > 0 {
        return Err(format!("This version is incomplete: {} stored file(s) are missing.", missing));
    }
    let removed = clear_untracked(root, files);
    let mut written = 0usize;
    for (relative, entry) in files {
        let target = root.join(relative);
        let digest = entry.get("hash").and_then(Value::as_str).unwrap_or("");
        if target.is_file() {
            if let Ok((same, _)) = hash_file(&target) {
                if same == digest { continue; }
            }
        }
        let source = object_path(root, digest);
        if !source.is_file() {
            return Err(format!("Stored file is missing: {}", relative));
        }
        if let Some(parent) = target.parent() {
            if fs::create_dir_all(parent).is_err() { /* handled below */ }
        }
        let temp = target.with_file_name(format!("{}.restore", target.file_name().unwrap().to_string_lossy()));
        let result = fs::copy(&source, &temp).and_then(|_| fs::rename(&temp, &target));
        match result {
            Ok(_) => written += 1,
            Err(err) => {
                let _ = fs::remove_file(&temp);
                return Err(format!("Could not restore {}: {}", relative, err));
            }
        }
    }
    restore_profile(root, manifest.get("profile").unwrap_or(&Value::Null))?;
    let _ = fs::remove_file(cache_path(root));
    let mut index: Value = serde_json::from_str(&read_index(&root.to_string_lossy())).unwrap_or_else(|_| empty_index());
    index["head"] = Value::String(snapshot_id.to_string());
    write_index(root, &index)?;
    Ok(json!({"written": written, "removed": removed}).to_string())
}

fn collect_objects_recursive(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    for entry in entries.filter_map(|e| e.ok()) {
        let path = entry.path();
        if path.is_dir() {
            collect_objects_recursive(&path, out);
        } else if path.is_file() {
            out.push(path);
        }
    }
}

fn gc(root: &Path) -> usize {
    let mut referenced: HashSet<String> = HashSet::new();
    let folder = manifests_dir(root);
    if let Ok(entries) = fs::read_dir(&folder) {
        for entry in entries.filter_map(|e| e.ok()) {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") { continue; }
            if let Some(Value::Object(manifest)) = read_json(&path) {
                if let Some(Value::Object(files)) = manifest.get("files") {
                    for entry in files.values() {
                        if let Some(hash) = entry.get("hash").and_then(Value::as_str) {
                            if !hash.is_empty() { referenced.insert(hash.to_string()); }
                        }
                    }
                }
            }
        }
    }
    let objects = objects_dir(root);
    let mut files = Vec::new();
    collect_objects_recursive(&objects, &mut files);
    let mut removed = 0usize;
    for path in &files {
        let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        if !referenced.contains(&name) && fs::remove_file(path).is_ok() {
            removed += 1;
        }
    }
    remove_empty_dirs(&objects);
    removed
}

fn remove_empty_dirs(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    for entry in entries.filter_map(|e| e.ok()) {
        let path = entry.path();
        if path.is_dir() {
            remove_empty_dirs(&path);
            let _ = fs::remove_dir(&path);
        }
    }
}

pub fn delete_snapshot(root: &str, snapshot_id: &str) -> Result<String, String> {
    let root = Path::new(root);
    if !snapshot_id_re().is_match(snapshot_id) {
        return Err("Invalid version id.".to_string());
    }
    let mut index: Value = serde_json::from_str(&read_index(&root.to_string_lossy())).unwrap_or_else(|_| empty_index());
    let snapshots = index.get("snapshots").and_then(Value::as_array).cloned().unwrap_or_default();
    let remaining: Vec<Value> = snapshots
        .iter()
        .filter(|item| item.get("id").and_then(Value::as_str) != Some(snapshot_id))
        .cloned()
        .collect();
    if remaining.len() == snapshots.len() {
        return Err("That version was not found.".to_string());
    }
    let path = manifest_path(root, snapshot_id);
    if path.exists() {
        fs::remove_file(&path).map_err(|e| format!("Could not delete the version: {}", e))?;
    }
    index["snapshots"] = Value::Array(remaining.clone());
    if index.get("head").and_then(Value::as_str) == Some(snapshot_id) {
        let new_head = remaining.first().and_then(|item| item.get("id")).and_then(Value::as_str).unwrap_or("");
        index["head"] = Value::String(new_head.to_string());
    }
    write_index(root, &index)?;
    gc(root);
    Ok(index.to_string())
}

fn sync_folder(folder: &Path, slug: &str) -> PathBuf {
    let safe = safe_filename(if slug.is_empty() { "build" } else { slug });
    folder.join("Nexi Builds").join(safe)
}

fn copy_manifest(root: &Path, target_root: &Path, manifest: &Value) -> bool {
    if let Some(Value::Object(files)) = manifest.get("files") {
        for entry in files.values() {
            if let Some(hash) = entry.get("hash").and_then(Value::as_str) {
                if !hash.is_empty() && !copy_object(root, target_root, hash) {
                    return false;
                }
            }
        }
    }
    true
}

fn sync_pull_or_push(source: &Path, target: &Path) -> Result<(usize, usize, usize), String> {
    let local_index: Value = serde_json::from_str(&read_index(&source.to_string_lossy())).unwrap_or_else(|_| empty_index());
    let target_index: Value = serde_json::from_str(&read_index(&target.to_string_lossy())).unwrap_or_else(|_| empty_index());
    let mut merged: HashMap<String, Value> = HashMap::new();
    for item in target_index.get("snapshots").and_then(Value::as_array).cloned().unwrap_or_default() {
        if let Some(id) = item.get("id").and_then(Value::as_str) {
            merged.insert(id.to_string(), item);
        }
    }
    let mut imported = 0usize;
    let mut missing = 0usize;
    for entry in local_index.get("snapshots").and_then(Value::as_array).cloned().unwrap_or_default() {
        let id = entry.get("id").and_then(Value::as_str).unwrap_or("").to_string();
        let text = read_manifest(&source.to_string_lossy(), &id);
        if text == "None" { continue; }
        let Ok(manifest) = serde_json::from_str::<Value>(&text) else { continue };
        if !copy_manifest(source, target, &manifest) {
            missing += 1;
            continue;
        }
        let path = manifest_path(target, &id);
        if !path.is_file() {
            if !atomic_write_text(&path.to_string_lossy(), &serde_json::to_string_pretty(&manifest).unwrap_or_default()) {
                missing += 1;
                continue;
            }
            imported += 1;
        }
        merged.insert(id, entry);
    }
    let mut snapshots: Vec<Value> = merged.into_values().collect();
    snapshots.sort_by(|a, b| {
        let ca = a.get("created").and_then(Value::as_str).unwrap_or("");
        let cb = b.get("created").and_then(Value::as_str).unwrap_or("");
        cb.cmp(ca)
    });
    let local_head = local_index.get("head").and_then(Value::as_str).unwrap_or("").to_string();
    let head = if snapshots.iter().any(|item| item.get("id").and_then(Value::as_str) == Some(local_head.as_str())) {
        local_head
    } else {
        snapshots.first().and_then(|item| item.get("id")).and_then(Value::as_str).unwrap_or("").to_string()
    };
    write_index(target, &json!({"snapshots": snapshots, "head": head}))?;
    Ok((imported, snapshots.len(), missing))
}

pub fn push_to_folder(root: &str, folder: &str, slug: &str) -> Result<String, String> {
    let source = Path::new(root);
    let folder_path = Path::new(folder);
    if !folder_path.is_dir() {
        return Err("The sync folder is not available.".to_string());
    }
    let slug_value = if slug.is_empty() {
        source.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
    } else {
        slug.to_string()
    };
    let dest = sync_folder(folder_path, &slug_value);
    fs::create_dir_all(&dest).map_err(|e| e.to_string())?;
    let (uploaded, snapshots, missing) = sync_pull_or_push(source, &dest)?;
    Ok(json!({"uploaded": uploaded, "snapshots": snapshots, "missing": missing, "path": dest.to_string_lossy()}).to_string())
}

pub fn pull_from_folder(root: &str, folder: &str, slug: &str) -> Result<String, String> {
    let target = Path::new(root);
    let folder_path = Path::new(folder);
    if !folder_path.is_dir() {
        return Err("The sync folder is not available.".to_string());
    }
    let slug_value = if slug.is_empty() {
        target.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
    } else {
        slug.to_string()
    };
    let source = sync_folder(folder_path, &slug_value);
    if !source.is_dir() {
        return Err("No synced versions were found for this build.".to_string());
    }
    let (imported, snapshots, missing) = sync_pull_or_push(&source, target)?;
    Ok(json!({"imported": imported, "snapshots": snapshots, "missing": missing, "path": source.to_string_lossy()}).to_string())
}
