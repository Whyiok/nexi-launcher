//! Rust port of the profile helpers from ``nexi/instances.py``:
//! Java argument validation, slug generation, loader version parsing, mods
//! folder snapshots and mod jar metadata extraction.

use crate::text_utils::safe_filename;
use base64::Engine;
use regex::Regex;
use chrono::{DateTime, Local};
use serde_json::{json, Map, Value};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs::{self, File};
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};
use zip::ZipArchive;

const JAVA_ARG_MAX: usize = 40;
const JAVA_ARG_LEN: usize = 300;
const DANGEROUS_JVM_PREFIXES: [&str; 7] = [
    "-XX:OnOutOfMemoryError=",
    "-XX:OnError=",
    "-XX:OutOfMemoryError:",
    "-XX:OnError:",
    "-javaagent:",
    "-agentpath:",
    "-agentlib:",
];
const JAR_IMPLICIT_DEPENDS: [&str; 11] = [
    "minecraft",
    "java",
    "fabricloader",
    "fabric-loader",
    "fabric",
    "forge",
    "neoforge",
    "quilt_loader",
    "quiltloader",
    "quilt_base",
    "mixinextras",
];

fn py_str(value: Option<&Value>) -> String {
    match value {
        None => String::new(),
        Some(Value::Null) => "None".to_string(),
        Some(Value::Bool(true)) => "True".to_string(),
        Some(Value::Bool(false)) => "False".to_string(),
        Some(Value::String(text)) => text.clone(),
        Some(Value::Number(number)) => number.to_string(),
        Some(other) => other.to_string(),
    }
}

fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(flag)) => *flag,
        Some(Value::String(text)) => !text.is_empty(),
        Some(Value::Number(number)) => number.as_f64().map(|n| n != 0.0).unwrap_or(true),
        Some(Value::Array(items)) => !items.is_empty(),
        Some(Value::Object(map)) => !map.is_empty(),
    }
}

fn str_or_empty(value: Option<&Value>) -> String {
    if truthy(value) {
        py_str(value)
    } else {
        String::new()
    }
}

fn is_implicit_depend(id: &str) -> bool {
    JAR_IMPLICIT_DEPENDS.contains(&id)
}

pub fn parse_java_args(raw: &str) -> Result<Vec<String>, String> {
    let raw = raw.replace(['\r', '\n'], " ");
    let tokens: Vec<&str> = raw.split_whitespace().collect();
    if tokens.len() > JAVA_ARG_MAX {
        return Err(format!(
            "Too many Java arguments — {JAVA_ARG_MAX} at most."
        ));
    }
    let mut cleaned = Vec::with_capacity(tokens.len());
    for token in tokens {
        if token.chars().count() > JAVA_ARG_LEN {
            return Err(format!(
                "A Java argument is longer than {JAVA_ARG_LEN} characters."
            ));
        }
        if token
            .chars()
            .any(|c| "\"'|&;<>`$\\\n\r\t%".contains(c))
        {
            return Err(format!(
                "Java argument {token:?} contains a character that is not allowed."
            ));
        }
        if DANGEROUS_JVM_PREFIXES
            .iter()
            .any(|prefix| token.starts_with(prefix))
        {
            return Err(format!(
                "Java argument {token:?} is not allowed for security reasons."
            ));
        }
        cleaned.push(token.to_string());
    }
    Ok(cleaned)
}

pub fn instance_slug(name: &str, taken: Vec<String>) -> String {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"[^A-Za-z0-9._-]+").unwrap());
    let replaced = re.replace_all(name, "-");
    let base = replaced
        .trim_matches(|c| c == '-' || c == '.' || c == '_')
        .to_string();
    let base = if base.is_empty() {
        "instance".to_string()
    } else {
        base
    };
    let taken: HashSet<String> = taken.into_iter().map(|item| item.to_lowercase()).collect();
    let mut slug = base.clone();
    let mut index = 2;
    while taken.contains(&slug.to_lowercase()) {
        slug = format!("{base}-{index}");
        index += 1;
    }
    slug
}

pub fn profile_loader_version(version_id: &str, loader_key: &str, base: &str) -> String {
    if version_id.is_empty() {
        return String::new();
    }
    match loader_key {
        "fabric" | "quilt" => {
            let pattern = format!(
                "(?i)^(?:fabric|quilt)-loader-(.+?)(?:-{})?$",
                regex::escape(base)
            );
            Regex::new(&pattern)
                .ok()
                .and_then(|re| re.captures(version_id))
                .and_then(|caps| caps.get(1))
                .map(|m| m.as_str().to_string())
                .unwrap_or_default()
        }
        "forge" => Regex::new("(?i)-forge-(.+)$")
            .ok()
            .and_then(|re| re.captures(version_id))
            .and_then(|caps| caps.get(1))
            .map(|m| m.as_str().to_string())
            .unwrap_or_default(),
        "neoforge" => Regex::new("(?i)^neoforge-(.+)$")
            .ok()
            .and_then(|re| re.captures(version_id))
            .and_then(|caps| caps.get(1))
            .map(|m| m.as_str().to_string())
            .unwrap_or_default(),
        _ => String::new(),
    }
}

pub fn mods_folder_signature(root: &str) -> Vec<(String, u64, i64)> {
    let folder = Path::new(root).join("minecraft").join("mods");
    let Ok(entries) = fs::read_dir(&folder) else {
        return Vec::new();
    };
    let mut items: Vec<(String, u64, i64)> = Vec::new();
    for entry in entries.filter_map(|item| item.ok()) {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        let lowered = name.to_lowercase();
        if !(lowered.ends_with(".jar") || lowered.ends_with(".jar.disabled")) {
            continue;
        }
        let Ok(meta) = path.metadata() else {
            continue;
        };
        let mtime_ns = meta
            .modified()
            .ok()
            .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
            .map(|duration| duration.as_nanos() as i64)
            .unwrap_or(0);
        items.push((name, meta.len(), mtime_ns));
    }
    items.sort();
    items
}

fn path_str(path: &Path) -> String {
    let text = path.to_string_lossy();
    if cfg!(windows) {
        text.replace('/', "\\")
    } else {
        text.into_owned()
    }
}

pub fn resolve_mod_file(mods_dir: &str, filename: &str) -> String {
    let name = safe_filename(filename);
    if name.is_empty() {
        return String::new();
    }
    let folder = Path::new(mods_dir);
    let lowered = name.to_lowercase();
    let mut candidates = vec![name.clone()];
    if lowered.ends_with(".jar.disabled") {
        candidates.push(name[..name.len() - ".disabled".len()].to_string());
    } else if lowered.ends_with(".jar") {
        candidates.push(format!("{name}.disabled"));
    }
    for candidate in candidates {
        let path = folder.join(candidate);
        if path.is_file() {
            return path_str(&path);
        }
    }
    String::new()
}

fn icon_mime(name: &str) -> &'static str {
    let suffix = Path::new(name)
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or("")
        .to_lowercase();
    match suffix.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        _ => "",
    }
}

fn icon_data_url(data: &[u8], name: &str) -> String {
    if data.is_empty() {
        return String::new();
    }
    let mime = icon_mime(name);
    if mime.is_empty() {
        return String::new();
    }
    format!(
        "data:{mime};base64,{}",
        base64::engine::general_purpose::STANDARD.encode(data)
    )
}

fn toml_to_json(value: &toml::Value) -> Value {
    match value {
        toml::Value::String(text) => Value::String(text.clone()),
        toml::Value::Integer(number) => json!(number),
        toml::Value::Float(number) => json!(number),
        toml::Value::Boolean(flag) => Value::Bool(*flag),
        toml::Value::Datetime(value) => Value::String(value.to_string()),
        toml::Value::Array(items) => Value::Array(items.iter().map(toml_to_json).collect()),
        toml::Value::Table(table) => Value::Object(
            table
                .iter()
                .map(|(key, item)| (key.clone(), toml_to_json(item)))
                .collect(),
        ),
    }
}

fn read_member(archive: &mut ZipArchive<File>, member: &str) -> Vec<u8> {
    let Ok(mut handle) = archive.by_name(member) else {
        return Vec::new();
    };
    let mut buffer = Vec::new();
    if handle.read_to_end(&mut buffer).is_ok() {
        buffer
    } else {
        Vec::new()
    }
}

fn read_nested_member(bytes: Vec<u8>, member: &str) -> Option<Vec<u8>> {
    let mut archive = ZipArchive::new(Cursor::new(bytes)).ok()?;
    let mut handle = archive.by_name(member).ok()?;
    let mut buffer = Vec::new();
    handle.read_to_end(&mut buffer).ok()?;
    Some(buffer)
}

fn json_object_text(bytes: &[u8]) -> Option<Map<String, Value>> {
    let text = String::from_utf8(bytes.to_vec()).ok()?;
    let data: Value = serde_json::from_str(&text).ok()?;
    data.as_object().cloned()
}

#[allow(clippy::too_many_lines)]
fn jar_mod_meta_value(path: &Path) -> Value {
    let mut info = json!({
        "id": "",
        "name": "",
        "version": "",
        "icon": "",
        "loader": "",
        "minecraft": [],
        "depends": [],
        "provides": [],
        "depends_versions": {},
        "loader_range": [],
        "library": false,
        "broken": false,
    });

    if let Ok(file) = File::open(path) {
        if let Ok(mut archive) = ZipArchive::new(file) {
            let names: HashSet<String> = archive
                .file_names()
                .map(str::to_string)
                .collect();
            let manifest = {
                let bytes = read_member(&mut archive, "META-INF/MANIFEST.MF");
                String::from_utf8_lossy(&bytes).into_owned()
            };
            for line in manifest.lines() {
                if line.to_lowercase().starts_with("fmlmodtype:") {
                    info["library"] = json!(true);
                    break;
                }
            }

            if names.contains("fabric.mod.json") {
                let bytes = read_member(&mut archive, "fabric.mod.json");
                if let Some(obj) = json_object_text(&bytes) {
                    info["loader"] = json!("fabric");
                    info["id"] = json!(str_or_empty(obj.get("id")));
                    info["name"] = json!(str_or_empty(obj.get("name")));
                    info["version"] = json!(str_or_empty(obj.get("version")));
                    if let Some(depends) = obj.get("depends").and_then(Value::as_object) {
                        let mut minecraft: Vec<String> = Vec::new();
                        match depends.get("minecraft") {
                            Some(Value::String(text)) => minecraft.push(text.clone()),
                            Some(Value::Array(items)) => {
                                for item in items {
                                    if truthy(Some(item)) {
                                        minecraft.push(py_str(Some(item)));
                                    }
                                }
                            }
                            _ => {}
                        }
                        info["minecraft"] = json!(minecraft);
                        let depends_ids: Vec<String> = depends
                            .keys()
                            .map(|key| key.to_lowercase())
                            .filter(|key| !is_implicit_depend(key))
                            .collect();
                        info["depends"] = json!(depends_ids);

                        let mut depends_versions = Map::new();
                        for (key, value) in depends {
                            let dep_id = key.trim().to_lowercase();
                            let wanted: Vec<&Value> = match value {
                                Value::Array(items) => items.iter().collect(),
                                other => vec![other],
                            };
                            let ranges: Vec<String> = wanted
                                .into_iter()
                                .map(|item| py_str(Some(item)).trim().to_string())
                                .filter(|item| !item.is_empty())
                                .collect();
                            if matches!(
                                dep_id.as_str(),
                                "fabricloader" | "fabric-loader" | "fabric"
                            ) && !ranges.is_empty()
                            {
                                info["loader_range"] = json!(ranges);
                            }
                            if dep_id.is_empty() || is_implicit_depend(&dep_id) {
                                continue;
                            }
                            if !ranges.is_empty() {
                                depends_versions.insert(dep_id, json!(ranges));
                            }
                        }
                        info["depends_versions"] = Value::Object(depends_versions);

                        let mut provided: Vec<String> = Vec::new();
                        match obj.get("provides") {
                            Some(Value::String(text)) => provided.push(text.clone()),
                            Some(Value::Array(items)) => {
                                for item in items {
                                    let text = py_str(Some(item));
                                    if !text.trim().is_empty() {
                                        provided.push(text.trim().to_lowercase());
                                    }
                                }
                            }
                            _ => {}
                        }
                        let mut provides: BTreeSet<String> = provided.into_iter().collect();

                        if let Some(jars) = obj.get("jars").and_then(Value::as_array) {
                            for item in jars {
                                let Some(item_obj) = item.as_object() else {
                                    continue;
                                };
                                let member = str_or_empty(item_obj.get("file"))
                                    .trim_start_matches('/')
                                    .to_string();
                                if member.is_empty() || !names.contains(&member) {
                                    continue;
                                }
                                let Some(nested_bytes) = read_nested_member(
                                    read_member(&mut archive, &member),
                                    "fabric.mod.json",
                                ) else {
                                    continue;
                                };
                                let Some(nested) = json_object_text(&nested_bytes) else {
                                    continue;
                                };
                                let value = str_or_empty(nested.get("id"))
                                    .trim()
                                    .to_lowercase();
                                if !value.is_empty() {
                                    provides.insert(value);
                                }
                                match nested.get("provides") {
                                    Some(Value::String(text)) => {
                                        let value = text.trim().to_lowercase();
                                        if !value.is_empty() {
                                            provides.insert(value);
                                        }
                                    }
                                    Some(Value::Array(items)) => {
                                        for entry in items {
                                            let value = py_str(Some(entry)).trim().to_lowercase();
                                            if !value.is_empty() {
                                                provides.insert(value);
                                            }
                                        }
                                    }
                                    _ => {}
                                }
                            }
                        }
                        info["provides"] = json!(provides.into_iter().collect::<Vec<_>>());
                    }
                    let icon_value = match obj.get("icon") {
                        Some(Value::Object(map)) if !map.is_empty() => map
                            .iter()
                            .map(|(key, _)| key)
                            .max()
                            .map(|key| py_str(map.get(key)))
                            .unwrap_or_default(),
                        Some(Value::Object(_)) | None => String::new(),
                        Some(Value::Array(_)) => py_str(obj.get("icon")),
                        Some(other) => str_or_empty(Some(other)),
                    };
                    let icon = icon_value.trim_start_matches('/').to_string();
                    if !icon.is_empty() && names.contains(&icon) {
                        let data = read_member(&mut archive, &icon);
                        info["icon"] = json!(icon_data_url(&data, &icon));
                    }
                }
            }

            let mut member = String::new();
            for candidate in ["META-INF/neoforge.mods.toml", "META-INF/mods.toml"] {
                if names.contains(candidate) {
                    member = candidate.to_string();
                    break;
                }
            }
            if !member.is_empty() {
                let mut data = Value::Null;
                let bytes = read_member(&mut archive, &member);
                if let Ok(text) = String::from_utf8(bytes) {
                    if let Ok(parsed) = toml::from_str::<toml::Value>(&text) {
                        data = toml_to_json(&parsed);
                    }
                }
                let blocks = data.get("mods").and_then(Value::as_array);
                if let Some(blocks) = blocks {
                    let mut toml_ids: BTreeSet<String> = BTreeSet::new();
                    for item in blocks {
                        if let Some(block) = item.as_object() {
                            let raw = str_or_empty(block.get("modId"));
                            if !raw.trim().is_empty() {
                                toml_ids.insert(raw.trim().to_lowercase());
                            }
                        }
                    }
                    let mut merged: BTreeSet<String> = info
                        .get("provides")
                        .and_then(Value::as_array)
                        .map(|items| {
                            items
                                .iter()
                                .map(|item| py_str(Some(item)))
                                .collect::<BTreeSet<_>>()
                        })
                        .unwrap_or_default();
                    merged.extend(toml_ids);
                    info["provides"] = json!(merged.into_iter().collect::<Vec<_>>());
                }
                let block = blocks.and_then(|items| items.first()).and_then(Value::as_object);
                if let Some(block) = block {
                    if info["id"].as_str().map(str::is_empty).unwrap_or(true) {
                        info["id"] = json!(str_or_empty(block.get("modId")));
                    }
                    if info["name"].as_str().map(str::is_empty).unwrap_or(true) {
                        info["name"] = json!(str_or_empty(block.get("displayName")));
                    }
                    if info["version"].as_str().map(str::is_empty).unwrap_or(true) {
                        info["version"] = json!(str_or_empty(block.get("version")));
                    }
                    let toml_loader = if member.contains("neoforge") {
                        "neoforge"
                    } else {
                        "forge"
                    };
                    let has_loader = info["loader"]
                        .as_str()
                        .map(|text| !text.is_empty())
                        .unwrap_or(false);
                    info["loader"] = json!(if has_loader { "" } else { toml_loader });
                    let logo = str_or_empty(block.get("logoFile"))
                        .trim_start_matches('/')
                        .to_string();
                    if !logo.is_empty() && names.contains(&logo) {
                        let current = info["icon"].as_str().unwrap_or("").to_string();
                        if current.is_empty() {
                            let data = read_member(&mut archive, &logo);
                            info["icon"] = json!(icon_data_url(&data, &logo));
                        }
                    }
                }
                let mut ranges: Vec<String> = info
                    .get("minecraft")
                    .and_then(Value::as_array)
                    .map(|items| items.iter().map(|item| py_str(Some(item))).collect())
                    .unwrap_or_default();
                let mut required: Vec<String> = info
                    .get("depends")
                    .and_then(Value::as_array)
                    .map(|items| items.iter().map(|item| py_str(Some(item))).collect())
                    .unwrap_or_default();
                let mut loader_range: Vec<String> = info
                    .get("loader_range")
                    .and_then(Value::as_array)
                    .map(|items| items.iter().map(|item| py_str(Some(item))).collect())
                    .unwrap_or_default();
                let version_range = str_or_empty(data.get("loaderVersion"))
                    .trim()
                    .to_string();
                if !version_range.is_empty() {
                    loader_range.push(version_range);
                }
                if let Some(deps) = data.get("dependencies").and_then(Value::as_object) {
                    for group in deps.values() {
                        let Some(items) = group.as_array() else {
                            continue;
                        };
                        for dep in items {
                            let Some(dep) = dep.as_object() else {
                                continue;
                            };
                            let mod_id = str_or_empty(dep.get("modId")).trim().to_lowercase();
                            let value = str_or_empty(dep.get("versionRange"))
                                .trim()
                                .to_string();
                            if mod_id == "minecraft" {
                                if !value.is_empty() {
                                    ranges.push(value);
                                }
                                continue;
                            }
                            if matches!(mod_id.as_str(), "forge" | "neoforge")
                                && !value.is_empty()
                            {
                                loader_range.push(value.clone());
                            }
                            let mandatory = match dep.get("mandatory") {
                                Some(Value::String(text)) => {
                                    text.trim().to_lowercase() == "true"
                                }
                                other => truthy(other),
                            };
                            if mandatory && !mod_id.is_empty() && !is_implicit_depend(&mod_id) {
                                required.push(mod_id.clone());
                                if !value.is_empty() {
                                    let mut map = info["depends_versions"]
                                        .as_object()
                                        .cloned()
                                        .unwrap_or_default();
                                    let entry = map
                                        .entry(mod_id)
                                        .or_insert_with(|| Value::Array(Vec::new()));
                                    if let Some(list) = entry.as_array_mut() {
                                        list.push(Value::String(value));
                                    }
                                    info["depends_versions"] = Value::Object(map);
                                }
                            }
                        }
                    }
                }
                let mut seen = HashSet::new();
                ranges.retain(|item| seen.insert(item.clone()));
                info["minecraft"] = json!(ranges);
                let unique: BTreeSet<String> = required.into_iter().collect();
                info["depends"] = json!(unique.into_iter().collect::<Vec<_>>());
                info["loader_range"] = json!(loader_range);
            }

            if info["name"].as_str().map(str::is_empty).unwrap_or(true) {
                for line in manifest.lines() {
                    if line.to_lowercase().starts_with("implementation-title:") {
                        if let Some((_, value)) = line.split_once(':') {
                            info["name"] = json!(value.trim());
                        }
                        break;
                    }
                }
            }
        }
    }

    let has_id = info["id"].as_str().map(|text| !text.is_empty()).unwrap_or(false);
    let has_provides = info["provides"]
        .as_array()
        .map(|items| !items.is_empty())
        .unwrap_or(false);
    let has_loader = info["loader"]
        .as_str()
        .map(|text| !text.is_empty())
        .unwrap_or(false);
    let library = info["library"].as_bool().unwrap_or(false);
    info["broken"] = json!(!has_id && !has_provides && !has_loader && !library);
    info
}

pub fn jar_mod_meta(path: &str) -> String {
    jar_mod_meta_value(Path::new(path)).to_string()
}

fn read_object_file(path: &Path) -> Map<String, Value> {
    fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|data| data.as_object().cloned())
        .unwrap_or_default()
}

fn read_mods_state(root: &Path) -> Map<String, Value> {
    read_object_file(&root.join("installed_mods.json"))
}

fn read_modrinth_cache(root: &Path) -> Value {
    let mut data = read_object_file(&root.join("modrinth_cache.json"));
    for key in ["projects", "files", "jars"] {
        let replace = !data.get(key).map(Value::is_object).unwrap_or(false);
        if replace {
            data.insert(key.to_string(), Value::Object(Map::new()));
        }
    }
    Value::Object(data)
}

fn read_packs_state(root: &Path) -> Map<String, Value> {
    read_object_file(&root.join("installed_packs.json"))
}

fn system_time_of(path: &Path) -> Option<SystemTime> {
    fs::metadata(path).ok().and_then(|meta| meta.modified().ok())
}

fn mtime_label(path: &Path) -> String {
    let Some(time) = system_time_of(path) else {
        return String::new();
    };
    let datetime: DateTime<Local> = time.into();
    datetime.format("%Y-%m-%d %H:%M").to_string()
}

fn mtime_value(path: &Path) -> i64 {
    system_time_of(path)
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or(0)
}

fn mtime_nanos(path: &Path) -> i64 {
    system_time_of(path)
        .map(|time| match time.duration_since(UNIX_EPOCH) {
            Ok(duration) => duration.as_nanos() as i64,
            Err(error) => -(error.duration().as_nanos() as i64),
        })
        .unwrap_or(0)
}

fn file_size(path: &Path) -> u64 {
    fs::metadata(path).map(|meta| meta.len()).unwrap_or(0)
}

fn walk_dir_size(folder: &Path, total: &mut u64, count: &mut usize, limit: usize) {
    if *count >= limit {
        return;
    }
    let Ok(entries) = fs::read_dir(folder) else {
        return;
    };
    for entry in entries.filter_map(|item| item.ok()) {
        if *count >= limit {
            return;
        }
        let path = entry.path();
        let Ok(meta) = fs::metadata(&path) else {
            continue;
        };
        if meta.is_dir() {
            walk_dir_size(&path, total, count, limit);
        } else if meta.is_file() {
            *count += 1;
            *total += meta.len();
        }
    }
}

fn dir_size(path: &Path, limit: usize) -> u64 {
    let mut total = 0u64;
    let mut count = 0usize;
    walk_dir_size(path, &mut total, &mut count, limit);
    total
}

fn sorted_children(folder: &Path) -> Vec<(PathBuf, String)> {
    let Ok(entries) = fs::read_dir(folder) else {
        return Vec::new();
    };
    let mut items: Vec<(PathBuf, String)> = entries
        .filter_map(|item| item.ok())
        .map(|entry| {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().into_owned();
            (path, name)
        })
        .collect();
    items.sort_by(|a, b| a.1.to_lowercase().cmp(&b.1.to_lowercase()));
    items
}

fn pack_entries(folder: &Path, tracked: Option<&Value>) -> Vec<Value> {
    let mut items = Vec::new();
    if !folder.is_dir() {
        return items;
    }
    let mut by_filename: HashMap<String, Map<String, Value>> = HashMap::new();
    if let Some(Value::Object(state)) = tracked {
        for entry in state.values() {
            if let Some(entry_obj) = entry.as_object() {
                if let Some(filename) = entry_obj.get("filename").filter(|v| truthy(Some(v))) {
                    by_filename.insert(safe_filename(&py_str(Some(filename))), entry_obj.clone());
                }
            }
        }
    }
    for (path, name) in sorted_children(folder) {
        let empty = Map::new();
        let entry = by_filename.get(&name).unwrap_or(&empty);
        let entry_title = truthy_str(entry.get("title"));
        if path.is_dir() {
            items.push(json!({
                "name": name,
                "title": name,
                "kind": "folder",
                "filename": name,
                "size": dir_size(&path, 5000),
                "modified": mtime_label(&path),
                "icon_url": "",
                "project_id": "",
                "slug": "",
                "source": "",
            }));
        } else if path.is_file() {
            let suffix = path
                .extension()
                .and_then(|ext| ext.to_str())
                .unwrap_or("")
                .to_lowercase();
            if suffix == "zip" || suffix == "jar" {
                let stem = path
                    .file_stem()
                    .and_then(|stem| stem.to_str())
                    .unwrap_or("")
                    .to_string();
                let title = if entry_title.is_empty() {
                    stem
                } else {
                    entry_title
                };
                let source = {
                    let raw = truthy_str(entry.get("source"));
                    if raw.is_empty() { "modrinth".to_string() } else { raw }
                };
                items.push(json!({
                    "name": title,
                    "title": title,
                    "kind": "file",
                    "filename": name,
                    "size": file_size(&path),
                    "modified": mtime_label(&path),
                    "icon_url": truthy_str(entry.get("icon_url")),
                    "project_id": truthy_str(entry.get("project_id")),
                    "slug": truthy_str(entry.get("slug")),
                    "source": source,
                }));
            }
        }
    }
    items
}

fn truthy_str(value: Option<&Value>) -> String {
    if truthy(value) {
        py_str(value)
    } else {
        String::new()
    }
}

const IMAGE_SUFFIXES: [&str; 7] = ["png", "jpg", "jpeg", "webp", "gif", "bmp", "tga"];

pub fn screenshot_entries(game: &Path) -> Vec<Value> {
    let shots = game.join("screenshots");
    if !shots.is_dir() {
        return Vec::new();
    }
    let mut files: Vec<(PathBuf, String, f64)> = Vec::new();
    let Ok(entries) = fs::read_dir(&shots) else {
        return Vec::new();
    };
    for entry in entries.filter_map(|item| item.ok()) {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let suffix = path
            .extension()
            .and_then(|ext| ext.to_str())
            .unwrap_or("")
            .to_lowercase();
        if !IMAGE_SUFFIXES.contains(&suffix.as_str()) {
            continue;
        }
        let mtime = system_time_of(&path)
            .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
            .map(|duration| duration.as_secs_f64())
            .unwrap_or(0.0);
        files.push((path, entry.file_name().to_string_lossy().into_owned(), mtime));
    }
    files.sort_by(|a, b| b.2.partial_cmp(&a.2).unwrap_or(std::cmp::Ordering::Equal));
    files
        .into_iter()
        .map(|(path, name, _)| {
            json!({
                "name": name,
                "path": path_str(&path),
                "size": file_size(&path),
                "modified": mtime_label(&path),
            })
        })
        .collect()
}

fn cached_jar_meta(path: &Path, jars: &mut Map<String, Value>) -> Value {
    let name = path
        .file_name()
        .and_then(|part| part.to_str())
        .unwrap_or("")
        .to_string();
    let size = file_size(path);
    let nanos = mtime_nanos(path);
    let signature = format!("meta9:{size}:{nanos}");
    if let Some(entry) = jars.get(&name) {
        if entry.is_object() && entry.get("signature").and_then(Value::as_str) == Some(&signature) {
            return entry.clone();
        }
    }
    let mut meta = jar_mod_meta_value(path);
    if let Some(obj) = meta.as_object_mut() {
        obj.insert("signature".to_string(), json!(signature));
    } else {
        meta = json!({ "signature": signature });
    }
    jars.insert(name, meta.clone());
    meta
}

fn value_str_or_default(obj: &Map<String, Value>, key: &str, default: &str) -> String {
    match obj.get(key) {
        Some(value) => py_str(Some(value)),
        None => default.to_string(),
    }
}

fn value_list(obj: &Map<String, Value>, key: &str) -> Vec<Value> {
    obj.get(key)
        .filter(|value| truthy(Some(value)))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

fn value_dict(obj: &Map<String, Value>, key: &str) -> Value {
    obj.get(key)
        .filter(|value| truthy(Some(value)))
        .cloned()
        .unwrap_or_else(|| json!({}))
}

fn instance_contents_value(root: &Path) -> Value {
    let game = root.join("minecraft");
    let state = read_mods_state(root);
    let mut tracked: HashMap<String, (String, Map<String, Value>)> = HashMap::new();
    for (pid, entry) in &state {
        let Some(entry_obj) = entry.as_object() else {
            continue;
        };
        if !truthy(entry_obj.get("filename")) {
            continue;
        }
        let name = safe_filename(&py_str(entry_obj.get("filename")));
        tracked.insert(name.clone(), (pid.clone(), entry_obj.clone()));
        tracked.insert(format!("{name}.disabled"), (pid.clone(), entry_obj.clone()));
    }

    let cache = read_modrinth_cache(root);
    let cache_obj = cache.as_object().cloned().unwrap_or_default();
    let projects = cache_obj
        .get("projects")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let file_projects = cache_obj
        .get("files")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let mut jar_cache = cache_obj
        .get("jars")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let projects_len = projects.len();
    let files_len = file_projects.len();
    let jars_before = jar_cache.clone();

    let mods_dir = game.join("mods");
    let mut mods: Vec<Value> = Vec::new();
    if mods_dir.is_dir() {
        for (path, name) in sorted_children(&mods_dir) {
            let lowered = name.to_lowercase();
            if !path.is_file()
                || !(lowered.ends_with(".jar") || lowered.ends_with(".jar.disabled"))
            {
                continue;
            }
            let enabled = lowered.ends_with(".jar");
            let (mut pid, entry) = match tracked.get(&name) {
                Some((pid, entry)) => (pid.clone(), entry.clone()),
                None => (String::new(), Map::new()),
            };
            let meta = cached_jar_meta(&path, &mut jar_cache);
            let meta_obj = meta.as_object().cloned().unwrap_or_default();
            if pid.is_empty() {
                pid = truthy_str(file_projects.get(&name));
            }
            let project = if pid.is_empty() {
                Map::new()
            } else {
                projects
                    .get(&pid)
                    .and_then(Value::as_object)
                    .cloned()
                    .unwrap_or_default()
            };
            let title = {
                let from_project = truthy_str(project.get("title"));
                if !from_project.is_empty() {
                    from_project
                } else {
                    let from_entry = truthy_str(entry.get("title"));
                    if !from_entry.is_empty() {
                        from_entry
                    } else {
                        let from_meta = truthy_str(meta_obj.get("name"));
                        if !from_meta.is_empty() {
                            from_meta
                        } else {
                            path.file_stem()
                                .and_then(|stem| stem.to_str())
                                .unwrap_or("")
                                .to_string()
                        }
                    }
                }
            };
            let slug = {
                let from_entry = truthy_str(entry.get("slug"));
                if !from_entry.is_empty() {
                    from_entry
                } else {
                    truthy_str(project.get("slug"))
                }
            };
            let source = {
                let from_entry = truthy_str(entry.get("source"));
                if from_entry.is_empty() { "modrinth".to_string() } else { from_entry }
            };
            mods.push(json!({
                "filename": name,
                "project_id": pid,
                "slug": slug,
                "title": title,
                "version": value_str_or_default(&entry, "version_number", ""),
                "jar_version": truthy_str(meta_obj.get("version")),
                "version_id": value_str_or_default(&entry, "version_id", ""),
                "source": source,
                "tracked": !entry.is_empty(),
                "locked": truthy(entry.get("locked")),
                "enabled": enabled,
                "mod_id": truthy_str(meta_obj.get("id")),
                "loader": truthy_str(meta_obj.get("loader")),
                "minecraft": value_list(&meta_obj, "minecraft"),
                "depends": value_list(&meta_obj, "depends"),
                "depends_versions": value_dict(&meta_obj, "depends_versions"),
                "loader_range": value_list(&meta_obj, "loader_range"),
                "provides": value_list(&meta_obj, "provides"),
                "library": truthy(meta_obj.get("library")),
                "broken": truthy(meta_obj.get("broken")),
                "size": file_size(&path),
                "mtime": mtime_value(&path),
                "modified": mtime_label(&path),
                "icon": truthy_str(meta_obj.get("icon")),
                "icon_url": truthy_str(project.get("icon_url")),
            }));
        }
    }
    let present: HashSet<String> = mods
        .iter()
        .filter_map(|item| item.get("filename").and_then(Value::as_str))
        .map(str::to_string)
        .collect();
    jar_cache.retain(|name, _| present.contains(name));
    if (projects_len, files_len, &jar_cache) != (projects.len(), file_projects.len(), &jars_before) {
        let mut out = cache_obj.clone();
        out.insert("jars".to_string(), Value::Object(jar_cache.clone()));
        if let Ok(text) = serde_json::to_string(&Value::Object(out)) {
            let _ = crate::text_utils::atomic_write_text(
                &path_str(&root.join("modrinth_cache.json")),
                &text,
            );
        }
    }

    let pack_state = read_packs_state(root);
    let mut worlds = Vec::new();
    let saves = game.join("saves");
    if saves.is_dir() {
        for (path, name) in sorted_children(&saves) {
            if !path.is_dir() {
                continue;
            }
            let level = path.join("level.dat");
            let icon = path.join("icon.png");
            let mut world = json!({
                "name": name,
                "size": dir_size(&path, 5000),
                "modified": if level.is_file() { mtime_label(&level) } else { mtime_label(&path) },
                "icon": "",
            });
            if icon.is_file() {
                if let Some(obj) = world.as_object_mut() {
                    obj.insert("_world_icon".to_string(), json!(path_str(&icon)));
                }
            }
            worlds.push(world);
        }
    }

    let screenshots = screenshot_entries(&game);
    let pack_truthy = |key: &str| -> Value {
        pack_state
            .get(key)
            .filter(|value| truthy(Some(value)))
            .cloned()
            .unwrap_or_else(|| json!({}))
    };
    let mut datapacks = pack_entries(&game.join("datapacks"), Some(&pack_truthy("datapack")));
    let disabled: HashSet<String> = pack_state
        .get("disabled_datapacks")
        .filter(|value| truthy(Some(value)))
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .map(|item| safe_filename(&py_str(Some(item))))
                .collect()
        })
        .unwrap_or_default();
    for entry in &mut datapacks {
        if let Some(obj) = entry.as_object_mut() {
            let filename = obj
                .get("filename")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            obj.insert("enabled".to_string(), json!(!disabled.contains(&filename)));
        }
    }

    let resourcepacks = pack_entries(&game.join("resourcepacks"), Some(&pack_truthy("resourcepack")));
    let shaderpacks = pack_entries(&game.join("shaderpacks"), Some(&pack_truthy("shader")));
    let counts = json!({
        "mods": mods.len(),
        "resourcepacks": resourcepacks.len(),
        "shaderpacks": shaderpacks.len(),
        "datapacks": datapacks.len(),
        "worlds": worlds.len(),
        "screenshots": screenshots.len(),
    });
    json!({
        "mods": mods,
        "resourcepacks": resourcepacks,
        "shaderpacks": shaderpacks,
        "datapacks": datapacks,
        "worlds": worlds,
        "screenshots": screenshots,
        "counts": counts,
    })
}

pub fn instance_contents(root: &str) -> String {
    instance_contents_value(Path::new(root)).to_string()
}

pub fn installed_mod_entry(root: &str, project_id: &str, slug: &str) -> String {
    let root = Path::new(root);
    let mods_dir = root.join("minecraft").join("mods");
    let state = read_mods_state(root);
    if let Some(entry) = state.get(project_id) {
        if let Some(obj) = entry.as_object() {
            if truthy(obj.get("filename")) {
                let filename = py_str(obj.get("filename"));
                if !resolve_mod_file(&path_str(&mods_dir), &filename).is_empty() {
                    return entry.to_string();
                }
            }
        }
    }
    let slug = slug.trim().to_lowercase();
    if !slug.is_empty() && mods_dir.is_dir() {
        let pattern = format!(
            r"^{}(?:-(?:fabric|forge|neoforge|quilt|common)|[-_]\d)",
            regex::escape(&slug)
        );
        if let Ok(re) = Regex::new(&pattern) {
            for (path, name) in sorted_children(&mods_dir) {
                if !path.is_file() || !name.to_lowercase().ends_with(".jar") {
                    continue;
                }
                if re.is_match(&name.to_lowercase()) {
                    return json!({
                        "filename": name,
                        "version_id": "",
                        "version_number": "",
                        "slug": slug,
                    })
                    .to_string();
                }
            }
        }
    }
    "{}".to_string()
}

pub fn installed_pack_entry(root: &str, kind: &str, project_id: &str, slug: &str) -> String {
    let root = Path::new(root);
    let folder_name = match kind {
        "shader" => "shaderpacks",
        "datapack" => "datapacks",
        _ => "resourcepacks",
    };
    let folder = root.join("minecraft").join(folder_name);
    let state = read_packs_state(root);
    if let Some(bucket) = state.get(kind).and_then(Value::as_object) {
        if let Some(entry) = bucket.get(project_id) {
            if let Some(obj) = entry.as_object() {
                if truthy(obj.get("filename")) {
                    let filename = safe_filename(&py_str(obj.get("filename")));
                    if folder.join(&filename).is_file() {
                        return entry.to_string();
                    }
                }
            }
        }
    }
    let slug = slug.trim().to_lowercase();
    if !slug.is_empty() && folder.is_dir() {
        let pattern = format!(r"^{}(?:[-_]\d|\.(?:zip|jar)$)", regex::escape(&slug));
        if let Ok(re) = Regex::new(&pattern) {
            for (path, name) in sorted_children(&folder) {
                if !path.is_file() {
                    continue;
                }
                let suffix = path
                    .extension()
                    .and_then(|ext| ext.to_str())
                    .unwrap_or("")
                    .to_lowercase();
                if (suffix == "zip" || suffix == "jar") && re.is_match(&name.to_lowercase()) {
                    return json!({
                        "filename": name,
                        "version_id": "",
                        "version_number": "",
                        "slug": slug,
                    })
                    .to_string();
                }
            }
        }
    }
    "{}".to_string()
}
