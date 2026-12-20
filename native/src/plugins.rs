//! Rust port of ``nexi/plugins.py``: plugin manifests, discovery and
//! validation.
//!
//! A plugin is a folder with a ``plugin.json`` manifest. Everything here reads
//! and validates that manifest; importing the plugin's Python module and the
//! launcher bridge stay in Python because they need the interpreter state.

use crate::text_utils::atomic_write_text;
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

const API_VERSION: i64 = 1;
const MANIFEST_NAME: &str = "plugin.json";
const MANIFEST_MAX_BYTES: u64 = 256 * 1024;
const I18N_KEY_MAX: usize = 300;
const I18N_TEXT_MAX: usize = 800;
const I18N_ENTRIES_MAX: usize = 500;
const AVATAR_MAX_BYTES: u64 = 4 * 1024 * 1024;
const AVATAR_SUFFIXES: &[&str] = &[".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"];

fn id_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-z0-9][a-z0-9._-]{1,63}$").unwrap())
}

fn action_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-z0-9][a-z0-9._-]{0,63}$").unwrap())
}

fn account_kind_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-z0-9][a-z0-9._-]{1,31}$").unwrap())
}

fn i18n_code_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[A-Za-z]{2,8}$").unwrap())
}

fn secret_field_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-z0-9_]{1,32}$").unwrap())
}

fn truncate_chars(value: &str, limit: usize) -> String {
    value.chars().take(limit).collect()
}

fn folder_name(folder: &Path) -> String {
    folder
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_default()
}

/// A path as Python's ``str(Path)`` would show it (no ``\\?\`` prefix).
fn path_string(path: &Path) -> String {
    let raw = path.to_string_lossy().to_string();
    match raw.strip_prefix(r"\\?\") {
        Some(rest) => rest.to_string(),
        None => raw,
    }
}

fn py_str(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Bool(true) => "True".to_string(),
        Value::Bool(false) => "False".to_string(),
        Value::Null => String::new(),
        Value::Number(number) => number.to_string(),
        other => other.to_string(),
    }
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(number) => number.as_f64().map(|float| float != 0.0).unwrap_or(true),
        Value::String(text) => !text.is_empty(),
        Value::Array(items) => !items.is_empty(),
        Value::Object(map) => !map.is_empty(),
    }
}

/// ``str(value or "").strip()[:limit]`` from the Python module.
fn text_value(value: Option<&Value>, limit: usize) -> String {
    match value {
        Some(item) if truthy(item) => truncate_chars(py_str(item).trim(), limit),
        _ => String::new(),
    }
}

/// ``_text`` helper for callers that already have a string.
pub fn text(raw: &str, limit: usize) -> String {
    truncate_chars(raw.trim(), limit)
}

/// ``_inside``: resolve a manifest-relative path and keep it inside *folder*.
fn inside(folder: &Path, value: Option<&str>) -> Option<PathBuf> {
    let value = value?;
    let raw = value.trim();
    if raw.is_empty() {
        return None;
    }
    let raw = raw.replace('\\', "/");
    if raw.starts_with('/') || raw.split('/').any(|part| part == "..") {
        return None;
    }
    let root = fs::canonicalize(folder).ok()?;
    let target = root.join(&raw);
    let resolved = fs::canonicalize(&target).unwrap_or_else(|_| target.clone());
    if resolved == root || !resolved.starts_with(&root) {
        return None;
    }
    Some(target)
}

pub fn inside_path(folder: &str, value: Option<&str>) -> Option<String> {
    inside(Path::new(folder), value).as_deref().map(path_string)
}

pub fn is_valid_id(value: &str) -> bool {
    id_re().is_match(value)
}

pub fn is_valid_action(value: &str) -> bool {
    action_re().is_match(value)
}

pub fn is_valid_account_kind(value: &str) -> bool {
    account_kind_re().is_match(value)
}

fn image_suffix(path: &Path) -> String {
    path.extension()
        .map(|ext| format!(".{}", ext.to_string_lossy().to_lowercase()))
        .unwrap_or_default()
}

fn is_avatar_path(path: &Path) -> bool {
    AVATAR_SUFFIXES.contains(&image_suffix(path).as_str())
}

/// Inline data URL for a plugin avatar; avatars are small enough.
pub fn image_data_url(path: Option<&str>) -> String {
    let Some(raw) = path else {
        return String::new();
    };
    if raw.trim().is_empty() {
        return String::new();
    }
    let path = Path::new(raw);
    let suffix = image_suffix(path);
    if !AVATAR_SUFFIXES.contains(&suffix.as_str()) {
        return String::new();
    }
    let Ok(meta) = fs::metadata(path) else {
        return String::new();
    };
    if !meta.is_file() || meta.len() > AVATAR_MAX_BYTES {
        return String::new();
    }
    let Ok(bytes) = fs::read(path) else {
        return String::new();
    };
    let mime = if suffix == ".jpg" || suffix == ".jpeg" {
        "image/jpeg".to_string()
    } else {
        format!("image/{}", &suffix[1..])
    };
    format!("data:{};base64,{}", mime, BASE64.encode(&bytes))
}

/// Validate the manifest's optional ``i18n`` block.
fn read_i18n(raw: Option<&Value>) -> Map<String, Value> {
    let mut found = Map::new();
    let Some(Value::Object(table_map)) = raw else {
        return found;
    };
    for (code, table) in table_map {
        if !i18n_code_re().is_match(code) {
            continue;
        }
        let Value::Object(table) = table else {
            continue;
        };
        let mut clean = Map::new();
        for (key, value) in table.iter().take(I18N_ENTRIES_MAX) {
            let Value::String(text) = value else {
                continue;
            };
            let key = truncate_chars(
                &key.split_whitespace().collect::<Vec<_>>().join(" "),
                I18N_KEY_MAX,
            );
            let value = truncate_chars(text, I18N_TEXT_MAX);
            if !key.is_empty() && !value.is_empty() {
                clean.insert(key, Value::String(value));
            }
        }
        if !clean.is_empty() {
            found.insert(code.to_lowercase(), Value::Object(clean));
        }
    }
    found
}

pub fn read_i18n_json(raw: &str) -> String {
    let data: Value = serde_json::from_str(raw).unwrap_or(Value::Null);
    Value::Object(read_i18n(Some(&data))).to_string()
}

/// Validate the manifest's optional ``account_types`` block.
fn read_account_types(raw: Option<&Value>) -> Vec<Value> {
    let mut found = Vec::new();
    let Some(Value::Array(items)) = raw else {
        return found;
    };
    for item in items.iter().take(8) {
        let Value::Object(item) = item else {
            continue;
        };
        let kind = text_value(item.get("id"), 32).to_lowercase();
        if !account_kind_re().is_match(&kind) {
            continue;
        }
        let secrets: Vec<Value> = match item.get("secret_fields") {
            Some(Value::Array(fields)) => fields
                .iter()
                .filter_map(Value::as_str)
                .filter(|field| secret_field_re().is_match(field))
                .take(8)
                .map(|field| Value::String(field.to_string()))
                .collect(),
            _ => Vec::new(),
        };
        found.push(json!({
            "id": kind,
            "label": text_value(item.get("label"), 40),
            "secret_fields": secrets,
        }));
    }
    found
}

pub fn read_account_types_json(raw: &str) -> String {
    let data: Value = serde_json::from_str(raw).unwrap_or(Value::Null);
    Value::Array(read_account_types(Some(&data))).to_string()
}

fn fail(mut entry: Value, message: impl Into<String>) -> Option<Value> {
    entry["error"] = Value::String(message.into());
    Some(entry)
}

fn manifest_api(data: &Map<String, Value>) -> i64 {
    match data.get("api") {
        None | Some(Value::Null) => API_VERSION,
        Some(value) if !truthy(value) => API_VERSION,
        Some(Value::Number(number)) => number
            .as_i64()
            .or_else(|| number.as_f64().map(|float| float.trunc() as i64))
            .unwrap_or(-1),
        Some(Value::Bool(flag)) => i64::from(*flag),
        Some(Value::String(value)) => value.trim().parse::<i64>().unwrap_or(-1),
        Some(_) => -1,
    }
}

/// Read and validate one plugin folder; ``None`` when it has no manifest.
fn read_manifest(folder: &Path) -> Option<Value> {
    let path = folder.join(MANIFEST_NAME);
    if !path.is_file() {
        return None;
    }
    let base_name = folder_name(folder);
    let mut entry = json!({
        "id": "",
        "name": truncate_chars(&base_name, 80),
        "version": "",
        "description": "",
        "author": "",
        "homepage": "",
        "api": API_VERSION,
        "folder": base_name,
        "valid": false,
        "error": "",
        "builtin": false,
        "i18n": {},
        "panel": {},
        "account_types": [],
        "_folder": path_string(folder),
        "_python": Value::Null,
        "_ui": Value::Null,
        "_avatar": Value::Null,
    });
    let data = match fs::metadata(&path) {
        Err(error) => return fail(entry, format!("Could not read plugin.json: {error}")),
        Ok(meta) if meta.len() > MANIFEST_MAX_BYTES => {
            return fail(entry, "The manifest is too large.")
        }
        Ok(_) => match fs::read(&path) {
            Err(error) => return fail(entry, format!("Could not read plugin.json: {error}")),
            Ok(bytes) => {
                let text = String::from_utf8_lossy(&bytes);
                let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
                match serde_json::from_str::<Value>(text) {
                    Ok(value) => value,
                    Err(error) => {
                        return fail(entry, format!("Could not read plugin.json: {error}"))
                    }
                }
            }
        },
    };
    let Value::Object(data) = data else {
        return fail(entry, "plugin.json must contain an object.");
    };
    let ident = text_value(data.get("id"), 64).to_lowercase();
    if !id_re().is_match(&ident) {
        return fail(
            entry,
            "The id must be 2-64 characters: lower-case letters, digits, dots, \
             dashes or underscores.",
        );
    }
    entry["id"] = Value::String(ident);
    let name = text_value(data.get("name"), 80);
    if !name.is_empty() {
        entry["name"] = Value::String(name);
    }
    entry["version"] = Value::String(text_value(data.get("version"), 40));
    entry["description"] = Value::String(text_value(data.get("description"), 600));
    entry["author"] = Value::String(text_value(data.get("author"), 120));
    entry["homepage"] = Value::String(text_value(data.get("homepage"), 300));
    let api = manifest_api(&data);
    entry["api"] = json!(api);
    if api != API_VERSION {
        return fail(
            entry,
            format!("Requires plugin API {api}; this launcher supports {API_VERSION}."),
        );
    }
    let python = match data.get("python") {
        Some(Value::String(value)) => Some(value.clone()),
        Some(Value::Null) | None => {
            if folder.join("plugin.py").is_file() {
                Some("plugin.py".to_string())
            } else {
                None
            }
        }
        Some(_) => Some(String::new()),
    };
    if let Some(value) = python {
        match inside(folder, Some(&value)) {
            Some(target) if target.is_file() => {
                entry["_python"] = Value::String(path_string(&target));
            }
            _ => return fail(entry, "The Python entry point was not found."),
        }
    }
    if let Some(raw) = data.get("ui").filter(|value| !value.is_null()) {
        let value = raw.as_str().unwrap_or("").to_string();
        match inside(folder, Some(&value)) {
            Some(target) if target.is_file() => {
                entry["_ui"] = Value::String(path_string(&target));
            }
            _ => return fail(entry, "The UI script was not found."),
        }
    }
    if let Some(raw) = data.get("avatar").filter(|value| !value.is_null()) {
        let value = raw.as_str().unwrap_or("").to_string();
        match inside(folder, Some(&value)) {
            Some(target) if target.is_file() => {
                if !is_avatar_path(&target) {
                    return fail(
                        entry,
                        "The avatar must be a PNG, JPG, WEBP, GIF or BMP image.",
                    );
                }
                entry["_avatar"] = Value::String(path_string(&target));
            }
            _ => return fail(entry, "The avatar image was not found."),
        }
    }
    let panel = match data.get("panel") {
        Some(Value::Object(map)) => map.clone(),
        _ => Map::new(),
    };
    let title = text_value(panel.get("title"), 80);
    let title = if title.is_empty() {
        entry["name"].as_str().unwrap_or("").to_string()
    } else {
        title
    };
    entry["panel"] = json!({
        "title": title,
        "subtitle": text_value(panel.get("subtitle"), 200),
    });
    entry["account_types"] = Value::Array(read_account_types(data.get("account_types")));
    entry["i18n"] = Value::Object(read_i18n(data.get("i18n")));
    entry["valid"] = json!(true);
    Some(entry)
}

pub fn read_manifest_json(folder: &str) -> String {
    match read_manifest(Path::new(folder)) {
        Some(entry) => entry.to_string(),
        None => "null".to_string(),
    }
}

/// Manifests inside one plugin folder, sorted by folder name.
fn scan(folder: &str) -> Vec<Value> {
    let folder = Path::new(folder);
    if !folder.is_dir() {
        return Vec::new();
    }
    let Ok(read) = fs::read_dir(folder) else {
        return Vec::new();
    };
    let mut entries: Vec<PathBuf> = read
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.is_dir() && !folder_name(path).starts_with('.'))
        .collect();
    entries.sort_by_key(|path| folder_name(path).to_lowercase());
    entries.iter().filter_map(|path| read_manifest(path)).collect()
}

pub fn scan_json(folder: &str) -> String {
    Value::Array(scan(folder)).to_string()
}

fn read_json(path: &Path) -> Value {
    fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .unwrap_or(Value::Null)
}

fn string_list(value: Option<&Value>) -> BTreeSet<String> {
    let mut found = BTreeSet::new();
    if let Some(Value::Array(items)) = value {
        for item in items {
            if let Some(text) = item.as_str() {
                found.insert(text.to_string());
            }
        }
    }
    found
}

fn disabled_set(state: &Value) -> BTreeSet<String> {
    string_list(state.get("disabled"))
}

pub fn disabled_ids(state_path: &str) -> String {
    let state = read_json(Path::new(state_path));
    let ids: Vec<String> = disabled_set(&state).into_iter().collect();
    Value::Array(ids.into_iter().map(Value::String).collect()).to_string()
}

pub fn write_disabled(state_path: &str, disabled_json: &str) -> bool {
    let ids = serde_json::from_str::<Value>(disabled_json)
        .ok()
        .map(|value| string_list(Some(&value)))
        .unwrap_or_default();
    let mut state = match read_json(Path::new(state_path)) {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    let items: Vec<Value> = ids.into_iter().map(Value::String).collect();
    state.insert("disabled".to_string(), Value::Array(items));
    match serde_json::to_string_pretty(&Value::Object(state)) {
        Ok(text) => atomic_write_text(state_path, &text),
        Err(_) => false,
    }
}

fn copy_tree(from: &Path, to: &Path) -> std::io::Result<()> {
    fs::create_dir_all(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let target = to.join(entry.file_name());
        let meta = match fs::symlink_metadata(entry.path()) {
            Ok(meta) => meta,
            Err(_) => continue,
        };
        if meta.is_dir() {
            copy_tree(&entry.path(), &target)?;
        } else if fs::copy(entry.path(), &target).is_err() {
            continue;
        }
    }
    Ok(())
}

/// Copy optional plugins into the user's folder, switched off once.
pub fn install_optional(optional_root: &str, root: &str, state_path: &str) -> bool {
    let optional_root = Path::new(optional_root);
    if !optional_root.is_dir() {
        return false;
    }
    let root = Path::new(root);
    let state_path = Path::new(state_path);
    let mut state = match read_json(state_path) {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    let mut installed = string_list(state.get("optional_installed"));
    let mut disabled = disabled_set(&Value::Object(state.clone()));
    let mut existing: HashSet<String> = HashSet::new();
    if let Ok(read) = fs::read_dir(root) {
        for entry in read.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            if let Some(manifest) = read_manifest(&path) {
                if manifest.get("valid") == Some(&Value::Bool(true)) {
                    if let Some(ident) = manifest.get("id").and_then(Value::as_str) {
                        existing.insert(ident.to_string());
                    }
                }
            }
        }
    }
    let Ok(read) = fs::read_dir(optional_root) else {
        return false;
    };
    let mut folders: Vec<PathBuf> = read
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.is_dir())
        .collect();
    folders.sort_by_key(|path| folder_name(path));
    let mut changed = false;
    for folder in folders {
        let Some(manifest) = read_manifest(&folder) else {
            continue;
        };
        if manifest.get("valid") != Some(&Value::Bool(true)) {
            continue;
        }
        let ident = manifest
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if ident.is_empty() {
            continue;
        }
        if installed.contains(&ident) || existing.contains(&ident) {
            if !installed.contains(&ident) {
                installed.insert(ident);
                changed = true;
            }
            continue;
        }
        let target = root.join(folder_name(&folder));
        if !target.exists() {
            if copy_tree(&folder, &target).is_err() {
                continue;
            }
            disabled.insert(ident.clone());
        }
        installed.insert(ident);
        changed = true;
    }
    if changed {
        let items: Vec<Value> = disabled.iter().cloned().map(Value::String).collect();
        state.insert("disabled".to_string(), Value::Array(items));
        let items: Vec<Value> = installed.iter().cloned().map(Value::String).collect();
        state.insert("optional_installed".to_string(), Value::Array(items));
        if let Ok(text) = serde_json::to_string_pretty(&Value::Object(state)) {
            let _ = atomic_write_text(&path_string(state_path), &text);
        }
    }
    changed
}

/// Read every manifest without importing plugin code.
pub fn discover(root: &str, builtin_root: &str, optional_root: &str, state_path: &str) -> String {
    let _ = fs::create_dir_all(Path::new(root));
    install_optional(optional_root, root, state_path);
    let mut found: Vec<Value> = Vec::new();
    let mut index: HashMap<String, usize> = HashMap::new();
    for (base, builtin) in [(builtin_root, true), (root, false)] {
        for mut manifest in scan(base) {
            manifest["builtin"] = json!(builtin);
            let ident = manifest
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let key = if ident.is_empty() {
                format!(
                    "?{}",
                    manifest
                        .get("folder")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                )
            } else {
                ident
            };
            if let Some(&position) = index.get(&key) {
                let previous_builtin =
                    found[position].get("builtin") == Some(&Value::Bool(true));
                if builtin && !previous_builtin {
                    found[position] = manifest;
                }
                continue;
            }
            index.insert(key, found.len());
            found.push(manifest);
        }
    }
    Value::Array(found).to_string()
}

fn public_account_types(manifest: &Value) -> Vec<Value> {
    let mut found = Vec::new();
    if let Some(Value::Array(items)) = manifest.get("account_types") {
        for item in items {
            let label = item.get("label").and_then(Value::as_str).unwrap_or("");
            found.push(json!({
                "id": item.get("id").cloned().unwrap_or(Value::Null),
                "label": label,
            }));
        }
    }
    found
}

/// The page-facing view of one manifest.
pub fn public(manifest_json: &str, disabled_json: &str, actions_json: &str, error: &str) -> String {
    let manifest: Value = serde_json::from_str(manifest_json).unwrap_or(Value::Null);
    if !manifest.is_object() {
        return "null".to_string();
    }
    let text_field = |key: &str| {
        manifest
            .get(key)
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    };
    let ident = text_field("id");
    let valid = manifest.get("valid") == Some(&Value::Bool(true));
    let disabled = serde_json::from_str::<Value>(disabled_json)
        .ok()
        .map(|value| string_list(Some(&value)))
        .unwrap_or_default();
    let enabled = valid && !disabled.contains(&ident);
    let mut actions: Vec<Value> = Vec::new();
    if enabled && !ident.is_empty() {
        if let Value::Object(map) = serde_json::from_str::<Value>(actions_json).unwrap_or(Value::Null)
        {
            let mut names: Vec<&String> = map.keys().collect();
            names.sort();
            for name in names {
                let description = map.get(name).and_then(Value::as_str).unwrap_or("");
                actions.push(json!({"name": name, "description": description}));
            }
        }
    }
    let name = {
        let value = text_field("name");
        if value.is_empty() {
            text_field("folder")
        } else {
            value
        }
    };
    let has = |key: &str| manifest.get(key).map(|value| !value.is_null()).unwrap_or(false);
    let stored_error = text_field("error");
    let error_text = if error.is_empty() { stored_error } else { error.to_string() };
    let entry = json!({
        "id": ident,
        "name": name,
        "version": text_field("version"),
        "description": text_field("description"),
        "author": text_field("author"),
        "homepage": text_field("homepage"),
        "api": manifest.get("api").cloned().unwrap_or(json!(API_VERSION)),
        "folder": text_field("folder"),
        "path": text_field("_folder"),
        "valid": valid,
        "builtin": manifest.get("builtin") == Some(&Value::Bool(true)),
        "enabled": enabled,
        "has_ui": has("_ui"),
        "has_python": has("_python"),
        "panel": manifest
            .get("panel")
            .filter(|value| value.is_object())
            .cloned()
            .unwrap_or_else(|| json!({})),
        "avatar": image_data_url(manifest.get("_avatar").and_then(Value::as_str)),
        "i18n": manifest
            .get("i18n")
            .filter(|value| value.is_object())
            .cloned()
            .unwrap_or_else(|| json!({})),
        "account_types": public_account_types(&manifest),
        "actions": actions,
        "error": error_text,
    });
    entry.to_string()
}

pub fn read_script(path: &str, max_bytes: u64) -> String {
    let path = Path::new(path);
    match fs::metadata(path) {
        Err(error) => json!({"ok": false, "error": format!("Could not read the script: {error}")})
            .to_string(),
        Ok(meta) if meta.len() > max_bytes => {
            json!({"ok": false, "error": "The UI script is too large."}).to_string()
        }
        Ok(_) => match fs::read(path) {
            Err(error) => {
                json!({"ok": false, "error": format!("Could not read the script: {error}")})
                    .to_string()
            }
            Ok(bytes) => {
                let text = String::from_utf8_lossy(&bytes);
                let text = text.strip_prefix('\u{feff}').unwrap_or(&text).to_string();
                json!({"ok": true, "js": text}).to_string()
            }
        },
    }
}

/// Drop avatar images older launcher versions copied to the data dir.
pub fn remove_avatar_files(avatars_root: &str, ident: &str) -> bool {
    let Ok(read) = fs::read_dir(Path::new(avatars_root)) else {
        return false;
    };
    let prefix = format!("{}.", ident);
    let mut ok = true;
    for entry in read.flatten() {
        let path = entry.path();
        if !folder_name(&path).starts_with(&prefix) || !is_avatar_path(&path) {
            continue;
        }
        if path.is_file() && fs::remove_file(&path).is_err() {
            ok = false;
        }
    }
    ok
}

/// Per-user data folder for a bundled plugin, migrating a legacy one once.
pub fn builtin_data_dir(data_dir: &str, ident: &str, folder: Option<&str>) -> String {
    let target = Path::new(data_dir).join("plugin-data").join(ident);
    if !target.exists() {
        if let Some(folder) = folder {
            let legacy = Path::new(folder).join("data");
            if legacy.is_dir() {
                let _ = copy_tree(&legacy, &target);
            }
        }
    }
    let _ = fs::create_dir_all(&target);
    path_string(&target)
}
