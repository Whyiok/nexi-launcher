//! Content browser actions (mods, packs, shaders, worlds).
//!
//! Port of ``ContentApi`` in ``nexi/api/content.py`` together with the
//! supporting logic it uses from ``nexi/modrinth.py``, ``nexi/curseforge.py``,
//! ``nexi/modpacks.py``, ``nexi/instances.py`` and the mod actions it delegates
//! to in ``nexi/api/mods.py``.

use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rayon::prelude::*;
use serde_json::{json, Map, Value};
use sha1::Digest as Sha1Digest;
use sha2::Digest as Sha2Digest;

use super::{
    arg, arg_bool, arg_str, busy_event, cancel_begin, cancel_finish, emit, log_line, progress,
    status,
};
use crate::config;
use crate::state::AppState;
use crate::util;

// -- constants ---------------------------------------------------------------

const CF_API: &str = "https://api.curseforge.com/v1";
const CF_WIDGET: &str = "https://api.cfwidget.com";
const CF_WIDGET_CATEGORIES: [(&str, &str); 4] = [
    ("mod", "mc-mods"),
    ("resourcepack", "texture-packs"),
    ("shader", "shaders"),
    ("modpack", "modpacks"),
];
const PACK_DIRS: [(&str, &str); 3] = [
    ("resourcepack", "resourcepacks"),
    ("shader", "shaderpacks"),
    ("datapack", "datapacks"),
];
const PACK_STATE_FILE: &str = "installed_packs.json";
const WORLD_DATAPACKS_STATE_FILE: &str = ".nexi-datapacks.json";
const DISABLED_DATAPACKS_KEY: &str = "disabled_datapacks";
const ICON_SUFFIXES: [&str; 6] = [".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"];
const ICON_MAX_BYTES: u64 = 4 * 1024 * 1024;

const MODPACK_GAME_DIRS: [&str; 9] = [
    "mods",
    "config",
    "saves",
    "resourcepacks",
    "shaderpacks",
    "scripts",
    "kubejs",
    "defaultconfigs",
    "datapacks",
];
const MAX_EXTRACT_FILE_SIZE: u64 = 500 * 1024 * 1024;
const MAX_EXTRACT_TOTAL_SIZE: u64 = 2 * 1024 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES: usize = 25_000;

const LOADER_LABELS: [(&str, &str); 4] = [
    ("fabric", "Fabric"),
    ("quilt", "Quilt"),
    ("forge", "Forge"),
    ("neoforge", "NeoForge"),
];

// -- tiny helpers ------------------------------------------------------------

fn loader_label(key: &str) -> String {
    LOADER_LABELS
        .iter()
        .find(|(k, _)| *k == key)
        .map(|(_, label)| label.to_string())
        .unwrap_or_default()
}

fn pack_dir_name(kind: &str) -> Option<&'static str> {
    PACK_DIRS
        .iter()
        .find(|(key, _)| *key == kind)
        .map(|(_, dir)| *dir)
}

fn pack_label(kind: &str) -> &'static str {
    match kind {
        "resourcepack" => "resource pack",
        "shader" => "shader pack",
        "datapack" => "datapack",
        _ => "pack",
    }
}

fn val_str(value: Option<&Value>) -> String {
    util::str_of(value)
}

fn json_object(value: &Value) -> Map<String, Value> {
    value.as_object().cloned().unwrap_or_default()
}

fn string_list(value: Option<&Value>) -> Vec<String> {
    match value {
        Some(Value::Array(items)) => items
            .iter()
            .filter(|item| util::truthy(Some(item)))
            .map(|item| util::str_of(Some(item)))
            .filter(|text| !text.is_empty())
            .collect(),
        _ => Vec::new(),
    }
}

fn int_of(value: Option<&Value>, default: i64) -> i64 {
    match value {
        Some(Value::Number(number)) => number
            .as_i64()
            .or_else(|| number.as_f64().map(|v| v as i64))
            .unwrap_or(default),
        Some(Value::String(text)) => text.trim().parse::<i64>().unwrap_or(default),
        Some(Value::Bool(flag)) => {
            if *flag {
                1
            } else {
                0
            }
        }
        _ => default,
    }
}

fn http_status(error: &str) -> Option<u16> {
    error
        .strip_prefix("HTTP ")
        .and_then(|rest| rest.split(':').next())
        .and_then(|code| code.trim().parse::<u16>().ok())
}

fn quote_plus(value: &str) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else if byte == b' ' {
            out.push('+');
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn encode_query(params: &[(&str, String)]) -> String {
    params
        .iter()
        .map(|(key, value)| format!("{}={}", quote_plus(key), quote_plus(value)))
        .collect::<Vec<_>>()
        .join("&")
}

fn emit_busy(state: &Arc<AppState>, task: &str, on: bool, label: &str) {
    let mut payload = Map::new();
    payload.insert("task".into(), json!(task));
    payload.insert("on".into(), json!(on));
    payload.insert("label".into(), json!(label));
    emit(state, "busy", payload);
}

fn screen_log(state: &Arc<AppState>, screen: &str, text: &str) {
    log_line(state, screen, text);
}

fn safe_filename(name: &str) -> String {
    crate::text_utils::safe_filename(name)
}

fn instance_game_dir(root: &Path) -> PathBuf {
    root.join("minecraft")
}

pub(crate) fn instance_mods_dir(root: &Path) -> PathBuf {
    instance_game_dir(root).join("mods")
}

pub(crate) fn instance_pack_dir(root: &Path, kind: &str) -> PathBuf {
    instance_game_dir(root).join(pack_dir_name(kind).unwrap_or("resourcepacks"))
}

fn resolve_mod_file(mods_dir: &Path, filename: &str) -> Option<PathBuf> {
    let found = crate::instances::resolve_mod_file(&mods_dir.to_string_lossy(), filename);
    if found.is_empty() {
        None
    } else {
        Some(PathBuf::from(found))
    }
}

pub(crate) fn read_mods_state(root: &Path) -> Map<String, Value> {
    match util::read_json(&root.join("installed_mods.json")) {
        Some(Value::Object(map)) => map,
        _ => Map::new(),
    }
}

pub(crate) fn write_mods_state(root: &Path, data: &Map<String, Value>) {
    let _ = util::write_json(&root.join("installed_mods.json"), &Value::Object(data.clone()));
}

pub(crate) fn read_packs_state(root: &Path) -> Map<String, Value> {
    match util::read_json(&root.join(PACK_STATE_FILE)) {
        Some(Value::Object(map)) => map,
        _ => Map::new(),
    }
}

pub(crate) fn write_packs_state(root: &Path, data: &Map<String, Value>) {
    if let Ok(text) = serde_json::to_string_pretty(&Value::Object(data.clone())) {
        let _ = fs::write(root.join(PACK_STATE_FILE), text);
    }
}

fn packs_state_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

/// Merge entries for one pack kind into `installed_packs.json` under a lock,
/// so parallel downloads finishing out of order do not drop each other.
fn merge_packs_state(root: &Path, kind: &str, entries: Map<String, Value>) {
    if entries.is_empty() {
        return;
    }
    let _guard = packs_state_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut state_map = read_packs_state(root);
    let mut bucket = match state_map.get(kind) {
        Some(Value::Object(map)) => map.clone(),
        _ => Map::new(),
    };
    for (project, value) in entries {
        bucket.insert(project, value);
    }
    state_map.insert(kind.to_string(), Value::Object(bucket));
    write_packs_state(root, &state_map);
}

fn installed_mod_entry(root: &Path, project_id: &str, slug: &str) -> Option<Value> {
    let text = crate::instances::installed_mod_entry(
        &root.to_string_lossy(),
        project_id,
        slug,
    );
    match serde_json::from_str::<Value>(&text) {
        Ok(Value::Object(map)) if !map.is_empty() => Some(Value::Object(map)),
        _ => None,
    }
}

fn installed_pack_entry(root: &Path, kind: &str, project_id: &str, slug: &str) -> Option<Value> {
    let text = crate::instances::installed_pack_entry(
        &root.to_string_lossy(),
        kind,
        project_id,
        slug,
    );
    match serde_json::from_str::<Value>(&text) {
        Ok(Value::Object(map)) if !map.is_empty() => Some(Value::Object(map)),
        _ => None,
    }
}

pub(crate) fn mod_state_entry(
    version: &Value,
    file: &Value,
    project: &str,
    slug: &str,
    title: &str,
    source: &str,
    icon_url: &str,
) -> Value {
    let raw_name = match file.get("filename") {
        Some(Value::Null) | None => "mod.jar".to_string(),
        Some(value) => util::str_of(Some(value)),
    };
    let mut entry_title = title.to_string();
    if entry_title.is_empty() {
        entry_title = val_str(version.get("name"));
    }
    let entry_source = if source.is_empty() { "modrinth" } else { source };
    json!({
        "filename": safe_filename(&raw_name),
        "version_id": val_str(version.get("id")),
        "version_number": val_str(version.get("version_number")),
        "date_published": val_str(version.get("date_published")),
        "project_id": project,
        "slug": slug,
        "title": entry_title,
        "source": entry_source,
        "icon_url": icon_url,
    })
}

fn instance_game(state: &Arc<AppState>, instance_slug: &str) -> (Option<Value>, String, String) {
    if let Some(id) = instance_slug.trim().strip_prefix("tpl:") {
        return match super::create::template_instance_info(id) {
            Some((instance, game, detected)) => (Some(instance), game, detected),
            None => (None, String::new(), "any".to_string()),
        };
    }
    let instance = {
        let core = state.core.lock().unwrap();
        if !instance_slug.is_empty() {
            core.instances
                .iter()
                .find(|item| util::str_of(item.get("_slug")) == instance_slug)
                .cloned()
        } else {
            core.active_instance_index()
                .map(|index| core.instances[index].clone())
        }
    };
    let Some(instance) = instance else {
        return (None, String::new(), "any".to_string());
    };
    let mc = config::minecraft_dir();
    let mc_text = mc.to_string_lossy().to_string();
    let version_id = util::str_of(instance.get("version"));
    let meta = crate::versions::version_meta(&mc_text, &version_id);
    let game = {
        let base = crate::versions::game_version_of(&meta);
        if base.is_empty() {
            version_id.clone()
        } else {
            base
        }
    };
    let detected = match crate::versions::load_version(&meta, &mc_text) {
        Ok(loaded) => crate::versions::detect_loader(&loaded),
        Err(_) => "any".to_string(),
    };
    (Some(instance), game, detected)
}

// -- Modrinth ----------------------------------------------------------------

pub(crate) fn modrinth_get(
    path: &str,
    params: &[(&str, String)],
    timeout_secs: u64,
) -> Result<Value, String> {
    let query = if params.is_empty() {
        String::new()
    } else {
        encode_query(params)
    };
    match crate::net::modrinth_get_json(path, &query, timeout_secs) {
        Ok(value) => Ok(value),
        Err(error) => {
            if http_status(&error).is_some() {
                Err(error)
            } else {
                Err(format!(
                    "Modrinth is unreachable from this network — check the connection or a VPN ({error})"
                ))
            }
        }
    }
}

/* Catalogue searches are cached briefly: retyping a previous query, moving
   between pages and re-opening the browser then answer instantly instead of
   waiting on Modrinth/CurseForge again. */
fn search_cache() -> &'static Mutex<HashMap<String, (Instant, (Vec<Value>, i64))>> {
    static CACHE: OnceLock<Mutex<HashMap<String, (Instant, (Vec<Value>, i64))>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cached_search<F>(key: String, ttl: Duration, fetch: F) -> Result<(Vec<Value>, i64), String>
where
    F: FnOnce() -> Result<(Vec<Value>, i64), String>,
{
    if let Some((at, value)) = search_cache().lock().unwrap().get(&key).cloned() {
        if at.elapsed() < ttl {
            return Ok(value);
        }
    }
    let outcome = fetch()?;
    let mut cache = search_cache().lock().unwrap();
    if cache.len() > 64 {
        cache.clear();
    }
    cache.insert(key, (Instant::now(), outcome.clone()));
    Ok(outcome)
}

pub(crate) fn search_modrinth(
    query: &str,
    game_version: &str,
    loader: &str,
    project_type: &str,
    offset: i64,
) -> Result<(Vec<Value>, i64), String> {
    let mut facets: Vec<Vec<String>> = vec![vec![format!("project_type:{project_type}")]];
    if !game_version.is_empty() {
        facets.push(vec![format!("versions:{game_version}")]);
    }
    if (project_type == "mod" || project_type == "modpack")
        && !loader.is_empty()
        && loader != "any"
    {
        facets.push(vec![format!("categories:{loader}")]);
    }
    let mut params: Vec<(&str, String)> = vec![
        ("query", query.to_string()),
        ("limit", "30".to_string()),
        ("index", "relevance".to_string()),
        ("facets", json!(facets).to_string()),
    ];
    if offset != 0 {
        params.push(("offset", offset.max(0).to_string()));
    }
    let key = format!("modrinth|{project_type}|{game_version}|{loader}|{query}|{offset}");
    cached_search(key, Duration::from_secs(180), || {
        let data = modrinth_get("/search", &params, 45)?;
        let hits = data
            .get("hits")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let total = int_of(data.get("total_hits"), 0);
        Ok((hits, total))
    })
}

pub(crate) fn mod_versions(
    project_id: &str,
    game_version: &str,
    loader: &str,
    project_type: &str,
    timeout_secs: u64,
) -> Result<Vec<Value>, String> {
    let mut params: Vec<(&str, String)> = Vec::new();
    if !game_version.is_empty() && project_type != "modpack" {
        params.push(("game_versions", json!([game_version]).to_string()));
    }
    if project_type == "mod" && !loader.is_empty() && loader != "any" {
        params.push(("loaders", json!([loader]).to_string()));
    }
    let path = format!("/project/{project_id}/version");
    let data = modrinth_get(&path, &params, timeout_secs)?;
    let items = data.as_array().cloned().unwrap_or_default();
    let sorted = crate::misc::mod_versions_sort(&Value::Array(items).to_string());
    serde_json::from_str::<Vec<Value>>(&sorted).map_err(|error| error.to_string())
}

pub(crate) fn primary_file(version: &Value) -> Option<Value> {
    let text = crate::misc::modrinth_primary_file(&version.to_string());
    if text == "None" {
        None
    } else {
        serde_json::from_str(&text).ok()
    }
}

pub(crate) fn required_dependencies(version: &Value) -> Vec<Value> {
    let text = crate::misc::modrinth_required_dependencies(&version.to_string());
    serde_json::from_str::<Vec<Value>>(&text).unwrap_or_default()
}

pub(crate) fn resolve_dependency(dep: &Value, game: &str, loader: &str) -> Option<Value> {
    if let Some(version_id) = dep.get("version_id").and_then(Value::as_str) {
        if !version_id.is_empty() {
            return modrinth_get(&format!("/version/{version_id}"), &[], 45).ok();
        }
    }
    let project_id = val_str(dep.get("project_id"));
    if project_id.is_empty() {
        return None;
    }
    let versions = mod_versions(&project_id, game, loader, "mod", 45).ok()?;
    versions.into_iter().next()
}

// -- CurseForge (keyless CFWidget mirror) ------------------------------------

// The Rust backend does not store a CurseForge API key, so every lookup uses
// the keyless CFWidget mirror (the keyless fallback of ``nexi/curseforge.py``).

fn widget_cache() -> &'static Mutex<HashMap<(String, String, String), Value>> {
    static CACHE: OnceLock<Mutex<HashMap<(String, String, String), Value>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn widget_fetch(path: &str, version: &str, loader: &str) -> Result<Value, String> {
    let key = (
        path.to_string(),
        version.to_string(),
        loader.to_string(),
    );
    if let Some(cached) = widget_cache().lock().unwrap().get(&key).cloned() {
        return Ok(cached);
    }
    let mut params: Vec<(&str, String)> = Vec::new();
    if !version.is_empty() {
        params.push(("version", version.to_string()));
    }
    if !loader.is_empty() && loader != "any" {
        params.push(("loader", loader.to_string()));
    }
    let mut url = format!("{CF_WIDGET}/{path}");
    if !params.is_empty() {
        url.push('?');
        url.push_str(&encode_query(&params));
    }
    let mut payload: Option<Value> = None;
    for attempt in 0..3 {
        match crate::net::http_get(&url, 75) {
            Ok(raw) => match serde_json::from_slice::<Value>(&raw) {
                Ok(value) => {
                    if util::truthy(value.get("id")) {
                        payload = Some(value);
                        break;
                    }
                    if let Some(err) = value.get("error") {
                        if util::truthy(Some(err)) {
                            return Err(util::str_of(Some(err)));
                        }
                    }
                    payload = None;
                    if attempt < 2 {
                        std::thread::sleep(Duration::from_secs(3));
                    }
                }
                Err(error) => {
                    return Err(format!(
                        "The keyless CurseForge lookup is unreachable — check the connection or a VPN ({error})"
                    ));
                }
            },
            Err(error) => {
                if let Some(code) = http_status(&error) {
                    if code == 404 {
                        return Err("No CurseForge project matches that link or ID.".to_string());
                    }
                    if code == 429 {
                        return Err(
                            "The keyless CurseForge lookup is rate-limited — wait a minute, or add an API key in Settings → Network."
                                .to_string(),
                        );
                    }
                    return Err(format!("CurseForge lookup returned HTTP {code}."));
                }
                return Err(format!(
                    "The keyless CurseForge lookup is unreachable — check the connection or a VPN ({error})"
                ));
            }
        }
    }
    let Some(value) = payload else {
        return Err(
            "The keyless CurseForge lookup did not answer — try again, or add an API key in Settings → Network."
                .to_string(),
        );
    };
    widget_cache().lock().unwrap().insert(key, value.clone());
    Ok(value)
}

fn widget_paths(query: &str, kind: &str) -> Result<Vec<String>, String> {
    let text = query.trim();
    if text.is_empty() {
        return Ok(Vec::new());
    }
    if text.chars().all(|c| c.is_ascii_digit()) {
        return Ok(vec![text.to_string()]);
    }
    if text.to_lowercase().contains("curseforge.com") {
        let with_scheme = if text.contains("://") {
            text.to_string()
        } else {
            format!("https://{text}")
        };
        let after_scheme = with_scheme.split_once("://").map(|(_, rest)| rest).unwrap_or(&with_scheme);
        let path_part = after_scheme
            .split(|c| c == '?' || c == '#')
            .next()
            .unwrap_or("")
            .split_once('/')
            .map(|(_, rest)| rest)
            .unwrap_or("");
        let mut segments: Vec<&str> = path_part.split('/').filter(|part| !part.is_empty()).collect();
        if let Some(first) = segments.first().copied() {
            let lower = first.to_lowercase();
            let bytes = lower.as_bytes();
            let lang = (bytes.len() == 2 && bytes.iter().all(|b| b.is_ascii_lowercase()))
                || (bytes.len() == 5
                    && bytes[0].is_ascii_lowercase()
                    && bytes[1].is_ascii_lowercase()
                    && bytes[2] == b'-'
                    && bytes[3].is_ascii_lowercase()
                    && bytes[4].is_ascii_lowercase());
            if lang {
                segments.remove(0);
            }
        }
        if let Some(pos) = segments.iter().position(|part| *part == "files") {
            segments.truncate(pos);
        }
        let path = segments.join("/");
        if path.is_empty() {
            return Err("That CurseForge link has no project path.".to_string());
        }
        return Ok(vec![path]);
    }
    let slug = text.trim_matches('/').to_lowercase();
    if regex::Regex::new(r"^[a-z0-9][a-z0-9._-]*$")
        .map(|re| re.is_match(&slug))
        .unwrap_or(false)
    {
        let mut ordered: Vec<&str> = vec![kind];
        for (category, _) in CF_WIDGET_CATEGORIES {
            if category != kind {
                ordered.push(category);
            }
        }
        let mut paths = Vec::new();
        for category in ordered {
            if let Some((_, url_part)) = CF_WIDGET_CATEGORIES
                .iter()
                .find(|(key, _)| *key == category)
            {
                paths.push(format!("minecraft/{url_part}/{slug}"));
            }
        }
        return Ok(paths);
    }
    if regex::Regex::new(r"^minecraft/[a-z0-9/_-]+$")
        .map(|re| re.is_match(&slug))
        .unwrap_or(false)
    {
        return Ok(vec![slug]);
    }
    Err("Paste a CurseForge project link, its numeric ID, or its exact slug.".to_string())
}

fn widget_project(
    identifier: &str,
    game_version: &str,
    loader: &str,
    kind: &str,
    version_id: Option<&str>,
) -> Result<Value, String> {
    let paths = widget_paths(identifier, if kind.is_empty() { "mod" } else { kind })?;
    let version = match version_id {
        Some(value) if !value.is_empty() => value.to_string(),
        _ if !game_version.is_empty() => game_version.to_string(),
        _ => String::new(),
    };
    let filter_loader = if kind == "mod" { loader } else { "" };
    let mut last_error: Option<String> = None;
    for path in paths {
        match widget_fetch(&path, &version, filter_loader) {
            Ok(project) => {
                let project_type = val_str(project.get("type")).trim().to_lowercase();
                let detected = match project_type.as_str() {
                    "mods" => Some("mod"),
                    "modpacks" => Some("modpack"),
                    "resource packs" | "texture packs" => Some("resourcepack"),
                    "shaders" | "shader packs" => Some("shader"),
                    _ => None,
                };
                if !kind.is_empty() {
                    if let Some(detected) = detected {
                        if detected != kind {
                            return Err(format!(
                                "That CurseForge link is {}, not {}. Open the matching tab.",
                                cf_kind_label(detected),
                                cf_kind_label(kind)
                            ));
                        }
                    }
                }
                return Ok(project);
            }
            Err(error) => {
                if error.contains("No CurseForge project matches") {
                    last_error = Some(error);
                    continue;
                }
                return Err(error);
            }
        }
    }
    Err(last_error.unwrap_or_else(|| "No CurseForge project matches that link or ID.".to_string()))
}

fn cf_kind_label(kind: &str) -> &'static str {
    match kind {
        "modpack" => "a modpack",
        "resourcepack" => "a resource pack",
        "shader" => "a shader pack",
        _ => "a mod",
    }
}

fn widget_matches(project: &Value, game_version: &str, loader: &str, kind: &str) -> bool {
    let download = project.get("download").cloned().unwrap_or(Value::Null);
    let versions: Vec<String> = match download.get("versions").and_then(Value::as_array) {
        Some(items) => items
            .iter()
            .map(|item| util::str_of(Some(item)).trim().to_lowercase())
            .collect(),
        None => Vec::new(),
    };
    if !game_version.is_empty()
        && !versions.contains(&game_version.trim().to_lowercase())
    {
        return false;
    }
    if kind == "mod" && !loader.is_empty() && loader != "any" {
        if !versions.contains(&loader.trim().to_lowercase()) {
            return false;
        }
    }
    true
}

fn cdn_url(file_id: &str, filename: &str) -> String {
    crate::extras::curseforge_cdn_url(file_id, filename)
}

fn widget_version(download: &Value, project_id: &str) -> Option<Value> {
    let file_id = util::str_of(download.get("id"));
    let name = util::str_of(download.get("name")).trim().to_string();
    if file_id.is_empty() || name.is_empty() {
        return None;
    }
    let display = {
        let value = util::str_of(download.get("display"));
        if value.is_empty() {
            name.clone()
        } else {
            value
        }
    };
    let version_type = {
        let raw = util::str_of(download.get("type"));
        if raw.is_empty() { "release".to_string() } else { raw.to_lowercase() }
    };
    let file_url = cdn_url(&file_id, &name);
    Some(json!({
        "id": file_id,
        "project_id": project_id,
        "version_number": display,
        "name": display,
        "date_published": util::str_of(download.get("uploaded_at")),
        "version_type": version_type,
        "files": [{
            "url": file_url,
            "filename": name,
            "primary": true,
            "size": int_of(download.get("filesize"), 0),
        }],
        "dependencies": [],
        "source": "curseforge",
    }))
}

fn keyless_hit(project: &Value) -> Value {
    let total = match project.get("downloads") {
        Some(Value::Object(downloads)) => int_of(downloads.get("total"), 0),
        Some(other) => int_of(Some(other), 0),
        None => 0,
    };
    let urls = project.get("urls").cloned().unwrap_or(Value::Null);
    let mut page = val_str(urls.get("curseforge"));
    if page.is_empty() {
        page = val_str(urls.get("project"));
    }
    let slug = page
        .trim_end_matches('/')
        .rsplit('/')
        .next()
        .unwrap_or("")
        .to_string();
    let download = match project.get("download") {
        Some(Value::Object(map)) => Value::Object(map.clone()),
        _ => json!({}),
    };
    let mut title = val_str(project.get("title"));
    if title.is_empty() {
        title = "CurseForge project".to_string();
    }
    json!({
        "project_id": val_str(project.get("id")),
        "slug": slug,
        "title": title,
        "downloads": total,
        "author": "",
        "description": val_str(project.get("summary")),
        "icon_url": val_str(project.get("thumbnail")),
        "source": "curseforge",
        "categories": [],
        "versions": string_list(download.get("versions")),
        "updated": val_str(download.get("uploaded_at")),
        "published": "",
        "license": "",
    })
}

fn search_curseforge(
    query: &str,
    game_version: &str,
    loader: &str,
    kind: &str,
    _offset: i64,
) -> Result<(Vec<Value>, i64), String> {
    let kind = if ["mod", "modpack", "resourcepack", "shader"].contains(&kind) {
        kind
    } else {
        "mod"
    };
    let query = query.trim();
    if crate::extras::curseforge_project_reference(query) {
        let project = widget_project(query, game_version, loader, kind, None)?;
        return Ok((vec![keyless_hit(&project)], 1));
    }
    if query.is_empty() {
        return Err(
            "Paste a CurseForge project link, numeric ID or exact slug.".to_string(),
        );
    }
    let project = widget_project(query, game_version, loader, kind, None)?;
    Ok((vec![keyless_hit(&project)], 1))
}

pub(crate) fn curseforge_versions(
    project_id: &str,
    game_version: &str,
    loader: &str,
    kind: &str,
) -> Result<Vec<Value>, String> {
    let kind = if ["mod", "modpack", "resourcepack", "shader"].contains(&kind) {
        kind
    } else {
        "mod"
    };
    if project_id.is_empty() {
        return Ok(Vec::new());
    }
    let widget = widget_project(project_id, game_version, loader, kind, None)?;
    if !widget_matches(&widget, game_version, loader, kind) {
        return Ok(Vec::new());
    }
    let download = match widget.get("download") {
        Some(Value::Object(map)) => Value::Object(map.clone()),
        _ => json!({}),
    };
    Ok(match widget_version(&download, project_id) {
        Some(version) => vec![version],
        None => Vec::new(),
    })
}

fn resolve_curseforge_dependency(dep: &Value, game_version: &str, loader: &str) -> Option<Value> {
    let project = val_str(dep.get("project_id"));
    if project.is_empty() {
        return None;
    }
    match curseforge_versions(&project, game_version, loader, "mod") {
        Ok(versions) => versions.into_iter().next(),
        Err(_) => None,
    }
}

pub(crate) fn resolve_manifest_file(project_id: &str, file_id: &str) -> Result<Option<Value>, String> {
    if project_id.is_empty() || file_id.is_empty() {
        return Ok(None);
    }
    let widget = widget_project(project_id, "", "", "", Some(file_id))?;
    let mut download = match widget.get("download") {
        Some(Value::Object(map)) => Value::Object(map.clone()),
        _ => json!({}),
    };
    if util::str_of(download.get("id")) != file_id {
        let found = widget
            .get("files")
            .and_then(Value::as_array)
            .and_then(|items| {
                items
                    .iter()
                    .find(|item| util::str_of(item.get("id")) == file_id)
                    .cloned()
            })
            .unwrap_or_else(|| json!({}));
        download = found;
    }
    let id = util::str_of(download.get("id"));
    let name = util::str_of(download.get("name"));
    if id.is_empty() || name.is_empty() {
        return Ok(None);
    }
    Ok(Some(json!({
        "url": cdn_url(&id, &name),
        "filename": name,
        "filesize": int_of(download.get("filesize"), 0),
    })))
}

fn curseforge_project(_project_id: &str, _timeout: u64) -> Result<Value, String> {
    Err("Paste a CurseForge project link, numeric ID or exact slug.".to_string())
}

pub(crate) fn curseforge_icon(project_id: &str) -> String {
    if project_id.is_empty() {
        return String::new();
    }
    match widget_project(project_id, "", "", "", None) {
        Ok(widget) => val_str(widget.get("thumbnail")),
        Err(_) => String::new(),
    }
}

// -- downloads ---------------------------------------------------------------

#[derive(Clone)]
struct Job {
    url: String,
    target: PathBuf,
    size: Option<u64>,
    verify: Option<(String, String)>,
    label: String,
}

fn file_digest(path: &Path, algorithm: &str) -> String {
    fn hex(bytes: &[u8]) -> String {
        const HEX: &[u8; 16] = b"0123456789abcdef";
        let mut out = String::with_capacity(bytes.len() * 2);
        for byte in bytes {
            out.push(HEX[(byte >> 4) as usize] as char);
            out.push(HEX[(byte & 0x0F) as usize] as char);
        }
        out
    }
    let Ok(mut file) = fs::File::open(path) else {
        return String::new();
    };
    let mut buffer = vec![0u8; 1024 * 1024];
    match algorithm {
        "sha512" => {
            let mut hasher = sha2::Sha512::new();
            loop {
                match file.read(&mut buffer) {
                    Ok(0) => break,
                    Ok(read) => hasher.update(&buffer[..read]),
                    Err(_) => return String::new(),
                }
            }
            hex(&hasher.finalize())
        }
        "sha256" => {
            let mut hasher = sha2::Sha256::new();
            loop {
                match file.read(&mut buffer) {
                    Ok(0) => break,
                    Ok(read) => hasher.update(&buffer[..read]),
                    Err(_) => return String::new(),
                }
            }
            hex(&hasher.finalize())
        }
        "sha1" => {
            let mut hasher = sha1::Sha1::new();
            loop {
                match file.read(&mut buffer) {
                    Ok(0) => break,
                    Ok(read) => hasher.update(&buffer[..read]),
                    Err(_) => return String::new(),
                }
            }
            hex(&hasher.finalize())
        }
        _ => String::new(),
    }
}

fn build_verify(hashes: Option<&Value>, label: &str) -> Option<(String, String, String)> {
    let hashes = hashes?;
    if !hashes.is_object() {
        return None;
    }
    let (algorithm, expected) = crate::modpacks::hash_algorithm(&hashes.to_string());
    if algorithm.is_empty() || expected.is_empty() {
        return None;
    }
    if algorithm == "md5" {
        // md5 is not available in the backend dependencies.
        return None;
    }
    Some((algorithm, expected.to_lowercase(), label.to_string()))
}

fn download_many(
    state: &Arc<AppState>,
    screen: &str,
    jobs: &[Job],
    cancel: Option<&AtomicBool>,
) -> Result<(), String> {
    let total = jobs.len();
    if total == 0 {
        return Ok(());
    }
    screen_log(state, screen, &format!("Downloading {total} files:"));
    let done = AtomicUsize::new(0);
    let outcome: Result<(), String> = jobs.par_iter().try_for_each(|job| {
        if let Some(flag) = cancel {
            if flag.load(Ordering::SeqCst) {
                return Err("Cancelled".to_string());
            }
        }
        let result = crate::net::download_file(
            &job.url,
            &job.target,
            job.size,
            cancel,
            180,
            |d, t| progress(state, d, t),
        );
        if let Err(error) = result {
            return Err(if error == "Cancelled" {
                "Cancelled".to_string()
            } else {
                error
            });
        }
        if let Some((algorithm, expected)) = &job.verify {
            let actual = file_digest(&job.target, algorithm);
            if actual != *expected {
                let _ = fs::remove_file(&job.target);
                return Err(format!(
                    "The downloaded file does not match the modpack checksum: {}",
                    job.label
                ));
            }
        }
        let count = done.fetch_add(1, Ordering::SeqCst) + 1;
        if count == total || count % 10 == 0 {
            progress(state, count as u64, total as u64);
        }
        Ok(())
    });
    outcome
}

// -- pack state helpers ------------------------------------------------------

pub(crate) fn read_disabled_datapacks(root: &Path) -> HashSet<String> {
    let state = read_packs_state(root);
    match state.get(DISABLED_DATAPACKS_KEY).and_then(Value::as_array) {
        Some(items) => items
            .iter()
            .map(|item| safe_filename(&util::str_of(Some(item))))
            .filter(|name| !name.is_empty())
            .collect(),
        None => HashSet::new(),
    }
}

pub(crate) fn sync_datapacks_to_worlds(root: &Path) {
    let game = instance_game_dir(root);
    let source = game.join("datapacks");
    let saves = game.join("saves");
    if !saves.is_dir() {
        return;
    }
    let disabled = read_disabled_datapacks(root);
    let mut source_packs: HashMap<String, PathBuf> = HashMap::new();
    if source.is_dir() {
        if let Ok(entries) = fs::read_dir(&source) {
            for entry in entries.flatten() {
                let Ok(file_type) = entry.file_type() else {
                    continue;
                };
                if !file_type.is_file() {
                    continue;
                }
                let path = entry.path();
                let name = entry.file_name().to_string_lossy().to_string();
                let suffix = util::suffix_lower(&path);
                if (suffix == ".zip" || suffix == ".jar")
                    && safe_filename(&name) == name
                    && !disabled.contains(&name)
                {
                    source_packs.insert(name, path);
                }
            }
        } else {
            return;
        }
    }
    let Ok(entries) = fs::read_dir(&saves) else {
        return;
    };
    let saves_resolved = fs::canonicalize(&saves).unwrap_or_else(|_| saves.clone());
    for entry in entries.flatten() {
        let world = entry.path();
        if !world.is_dir() {
            continue;
        }
        let world_resolved = fs::canonicalize(&world).unwrap_or_else(|_| world.clone());
        if !world_resolved.starts_with(&saves_resolved) {
            continue;
        }
        let dest = world.join("datapacks");
        if fs::create_dir_all(&dest).is_err() {
            continue;
        }
        let manifest = dest.join(WORLD_DATAPACKS_STATE_FILE);
        let mut previous: HashSet<String> = HashSet::new();
        if let Ok(data) = fs::read_to_string(&manifest) {
            if let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(&data) {
                if let Some(files) = obj.get("files").and_then(Value::as_array) {
                    for name in files {
                        let safe = safe_filename(&util::str_of(Some(name)));
                        if !safe.is_empty() {
                            previous.insert(safe);
                        }
                    }
                }
            }
        }
        let current: HashSet<String> = source_packs.keys().cloned().collect();
        for filename in previous.difference(&current) {
            let target = dest.join(filename);
            if target.is_file() {
                let _ = fs::remove_file(&target);
            }
        }
        let mut managed: Vec<String> = Vec::new();
        for (filename, pack) in &source_packs {
            let target = dest.join(filename);
            if target.exists() && !previous.contains(filename) {
                continue;
            }
            if target.symlink_metadata().map(|m| m.file_type().is_symlink()).unwrap_or(false) {
                continue;
            }
            if fs::copy(pack, &target).is_ok() {
                managed.push(filename.clone());
            }
        }
        managed.sort();
        let text = serde_json::to_string_pretty(&json!({"files": managed})).unwrap_or_default();
        let temp = manifest.with_file_name(format!(
            "{}.tmp",
            manifest.file_name().and_then(|n| n.to_str()).unwrap_or(".nexi-datapacks.json")
        ));
        if fs::write(&temp, text).is_ok() {
            if fs::rename(&temp, &manifest).is_err() {
                let _ = fs::remove_file(&temp);
            }
        } else {
            let _ = fs::remove_file(&temp);
        }
    }
}

// -- content kinds -----------------------------------------------------------

fn content_kind(kind: &str) -> String {
    let value = if kind.is_empty() { "mod" } else { kind };
    if ["mod", "resourcepack", "shader", "datapack", "modpack"].contains(&value) {
        value.to_string()
    } else {
        "mod".to_string()
    }
}

fn content_source(source: &str) -> String {
    if source.trim().to_lowercase() == "curseforge" {
        "curseforge".to_string()
    } else {
        "modrinth".to_string()
    }
}

pub(crate) fn content_versions(
    source: &str,
    project: &str,
    game: &str,
    loader: &str,
    kind: &str,
) -> Result<Vec<Value>, String> {
    if source == "curseforge" {
        curseforge_versions(project, game, loader, kind)
    } else {
        mod_versions(project, game, loader, kind, 45)
    }
}

pub(crate) fn search_hit(hit: &Value, kind: &str, source: &str) -> Value {
    let categories = string_list(hit.get("categories"));
    let versions = string_list(hit.get("versions"));
    let license_value = match hit.get("license") {
        Some(Value::Object(map)) => {
            let name = val_str(map.get("name"));
            if name.is_empty() {
                val_str(map.get("id"))
            } else {
                name
            }
        }
        Some(Value::String(text)) => text.clone(),
        _ => String::new(),
    };
    let (updated, published, followers) = if source == "modrinth" {
        (
            val_str(hit.get("date_modified")),
            val_str(hit.get("date_created")),
            int_of(hit.get("follows"), 0),
        )
    } else {
        (
            val_str(hit.get("updated")),
            val_str(hit.get("published")),
            0,
        )
    };
    let downloads = int_of(hit.get("downloads"), 0);
    let mut title = val_str(hit.get("title"));
    if title.is_empty() {
        title = kind.to_string();
    }
    let hit_source = {
        let value = val_str(hit.get("source"));
        if value.is_empty() {
            source.to_string()
        } else {
            value
        }
    };
    json!({
        "project_id": val_str(hit.get("project_id")),
        "slug": val_str(hit.get("slug")),
        "title": title,
        "downloads": downloads,
        "followers": followers,
        "author": val_str(hit.get("author")),
        "description": val_str(hit.get("description")),
        "icon_url": val_str(hit.get("icon_url")),
        "source": hit_source,
        "categories": categories,
        "versions": versions,
        "updated": updated,
        "published": published,
        "license": license_value,
    })
}

// -- content endpoints -------------------------------------------------------

pub fn content_search(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let kind = content_kind(&arg_str(args, 0));
    let query = arg_str(args, 1);
    let loader_arg = arg_str(args, 2);
    let offset = int_of(arg(args, 3), 0).max(0);
    let game_version: Option<String> = match arg(args, 4) {
        None | Some(Value::Null) => None,
        Some(value) => Some(util::str_of(Some(value))),
    };
    let source = content_source(&arg_str(args, 5));
    let target_slug = arg_str(args, 6);
    let template_target = target_slug.trim().starts_with("tpl:");

    let loader_display = if loader_arg.is_empty() {
        "any".to_string()
    } else {
        loader_arg.clone()
    };
    let mut game = String::new();
    if game_version.is_none() {
        if kind != "modpack" {
            let (instance, detected_game, detected) =
                instance_game(state, if template_target { &target_slug } else { "" });
            if instance.is_none() {
                return Ok(json!({
                    "hits": [],
                    "game": "",
                    "loader": loader_display,
                    "total": 0,
                    "offset": offset,
                    "error": "No profile selected.",
                }));
            }
            game = detected_game;
            if kind == "mod" && detected == "any" && !template_target {
                return Ok(json!({
                    "hits": [],
                    "game": game,
                    "loader": loader_display,
                    "kind": kind,
                    "total": 0,
                    "offset": offset,
                    "error": "This profile has no mod loader — install Fabric, Forge or NeoForge first.",
                }));
            }
        }
    } else {
        game = game_version.unwrap_or_default();
        if kind != "modpack" && !template_target {
            let has_active = {
                let core = state.core.lock().unwrap();
                core.active_instance_index().is_some()
            };
            if !has_active {
                return Ok(json!({
                    "hits": [],
                    "game": game,
                    "loader": loader_display,
                    "total": 0,
                    "offset": offset,
                    "error": "No profile selected.",
                }));
            }
        }
    }
    if template_target {
        let (instance, detected_game, _detected) = instance_game(state, &target_slug);
        if instance.is_none() {
            return Ok(json!({
                "hits": [],
                "game": "",
                "loader": loader_display,
                "total": 0,
                "offset": offset,
                "error": "Template not found.",
            }));
        }
        if game.is_empty() {
            game = detected_game;
        }
    }
    let loader = loader_display;
    let outcome = if source == "curseforge" {
        search_curseforge(&query, &game, &loader, &kind, offset)
    } else {
        search_modrinth(&query, &game, &loader, &kind, offset)
    };
    match outcome {
        Ok((hits, total)) => {
            let mapped: Vec<Value> = hits
                .iter()
                .map(|hit| search_hit(hit, &kind, &source))
                .collect();
            Ok(json!({
                "hits": mapped,
                "game": game,
                "loader": loader,
                "kind": kind,
                "source": source,
                "total": total,
                "offset": offset,
                "error": "",
            }))
        }
        Err(error) => {
            let message = if source == "curseforge" {
                error
            } else {
                format!("Search failed: {error}")
            };
            Ok(json!({
                "hits": [],
                "game": game,
                "loader": loader,
                "kind": kind,
                "source": source,
                "total": 0,
                "offset": offset,
                "error": message,
            }))
        }
    }
}

pub fn content_status(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let kind = content_kind(&arg_str(args, 0));
    let project_id = arg_str(args, 1);
    let _loader = arg_str(args, 2);
    let slug = arg_str(args, 3);
    let instance_slug = arg_str(args, 4);
    let (instance, _game, _detected) = instance_game(state, &instance_slug);
    let Some(instance) = instance else {
        return Ok(json!({"installed": false}));
    };
    let root = PathBuf::from(util::str_of(instance.get("_root")));
    let entry = if kind == "mod" {
        installed_mod_entry(&root, &project_id, &slug)
    } else if pack_dir_name(&kind).is_some() {
        installed_pack_entry(&root, &kind, &project_id, &slug)
    } else {
        None
    };
    let entry = entry.unwrap_or_else(|| json!({}));
    Ok(json!({
        "installed": !entry.as_object().map(|m| m.is_empty()).unwrap_or(true),
        "filename": val_str(entry.get("filename")),
        "version_id": val_str(entry.get("version_id")),
        "version_number": val_str(entry.get("version_number")),
    }))
}

fn modrinth_details(result: &mut Map<String, Value>, project: &str) {
    let record = match modrinth_get(&format!("/project/{project}"), &[], 30) {
        Ok(value) => value,
        Err(error) => {
            result.insert("error".into(), json!(error));
            return;
        }
    };
    if !record.is_object() {
        return;
    }
    let license_info = match record.get("license") {
        Some(Value::Object(map)) => map.clone(),
        _ => Map::new(),
    };
    let loader_names: HashSet<&str> = [
        "fabric",
        "forge",
        "quilt",
        "neoforge",
        "fabric-loader",
        "forge-loader",
        "neoforge-loader",
        "quilt-loader",
        "liteloader",
        "rift",
        "modloader",
        "minecraft",
        "paper",
        "purpur",
        "spigot",
        "bukkit",
        "folia",
        "velocity",
        "bungeecord",
        "waterfall",
    ]
    .into_iter()
    .collect();
    let mut raw_categories = record
        .get("categories")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if let Some(extra) = record.get("additional_categories").and_then(Value::as_array) {
        raw_categories.extend(extra.iter().cloned());
    }
    let mut categories: Vec<String> = Vec::new();
    for item in &raw_categories {
        let name = util::str_of(Some(item)).trim().to_string();
        if name.is_empty()
            || loader_names.contains(name.to_lowercase().as_str())
            || categories.contains(&name)
        {
            continue;
        }
        categories.push(name);
    }
    let mut versions: Vec<String> = Vec::new();
    if let Some(items) = record.get("game_versions").and_then(Value::as_array) {
        for item in items {
            let name = util::str_of(Some(item)).trim().to_string();
            if !name.is_empty() && !versions.contains(&name) {
                versions.push(name);
            }
        }
    }
    let slug = {
        let from_record = val_str(record.get("slug"));
        if from_record.is_empty() {
            val_str(result.get("slug"))
        } else {
            from_record
        }
    };
    let project_type = {
        let value = val_str(record.get("project_type"));
        if value.is_empty() {
            "mod".to_string()
        } else {
            value
        }
    };
    let mut links = Map::new();
    if !slug.is_empty() {
        links.insert(
            "site".into(),
            json!(format!("https://modrinth.com/{project_type}/{slug}")),
        );
    }
    for (key, field) in [
        ("source", "source_url"),
        ("issues", "issues_url"),
        ("wiki", "wiki_url"),
        ("discord", "discord_url"),
    ] {
        let value = val_str(record.get(field)).trim().to_string();
        if !value.is_empty() {
            links.insert(key.into(), json!(value));
        }
    }
    let mut gallery: Vec<Value> = Vec::new();
    if let Some(items) = record.get("gallery").and_then(Value::as_array) {
        for item in items {
            if !item.is_object() {
                continue;
            }
            let mut url = val_str(item.get("url")).trim().to_string();
            if url.is_empty() {
                url = val_str(item.get("raw_url")).trim().to_string();
            }
            if url.is_empty() {
                continue;
            }
            gallery.push(json!({
                "url": url,
                "title": val_str(item.get("title")),
                "description": val_str(item.get("description")),
            }));
        }
    }
    let loaders = string_list(record.get("loaders"));
    result.insert("title".into(), json!(val_str(record.get("title"))));
    result.insert("slug".into(), json!(slug));
    result.insert(
        "description".into(),
        json!(val_str(record.get("description"))),
    );
    result.insert("body".into(), json!(val_str(record.get("body"))));
    result.insert("icon_url".into(), json!(val_str(record.get("icon_url"))));
    result.insert("categories".into(), json!(categories));
    result.insert("loaders".into(), json!(loaders));
    result.insert("game_versions".into(), json!(versions));
    result.insert("downloads".into(), json!(int_of(record.get("downloads"), 0)));
    result.insert("followers".into(), json!(int_of(record.get("followers"), 0)));
    let license_name = {
        let name = val_str(license_info.get("name"));
        if name.is_empty() {
            val_str(license_info.get("id"))
        } else {
            name
        }
    };
    result.insert("license".into(), json!(license_name));
    result.insert(
        "license_url".into(),
        json!(val_str(license_info.get("url"))),
    );
    result.insert("updated".into(), json!(val_str(record.get("updated"))));
    result.insert("published".into(), json!(val_str(record.get("published"))));
    result.insert("links".into(), Value::Object(links));
    result.insert("gallery".into(), json!(gallery));
}

fn curseforge_details(
    result: &mut Map<String, Value>,
    kind: &str,
    project: &str,
    game: &str,
    loader: &str,
) {
    let record = curseforge_project(project, 30).unwrap_or_else(|_| json!({}));
    if !record.is_object() || record.as_object().map(|m| m.is_empty()).unwrap_or(true) {
        let (hits, _total) = match search_curseforge(project, game, loader, kind, 0) {
            Ok(value) => value,
            Err(error) => {
                result.insert("error".into(), json!(error));
                return;
            }
        };
        if let Some(hit) = hits.first() {
            result.insert("title".into(), json!(val_str(hit.get("title"))));
            result.insert("slug".into(), json!(val_str(hit.get("slug"))));
            result.insert(
                "description".into(),
                json!(val_str(hit.get("description"))),
            );
            result.insert("icon_url".into(), json!(val_str(hit.get("icon_url"))));
            result.insert(
                "categories".into(),
                json!(string_list(hit.get("categories"))),
            );
            result.insert(
                "game_versions".into(),
                json!(string_list(hit.get("versions"))),
            );
            result.insert("downloads".into(), json!(int_of(hit.get("downloads"), 0)));
            result.insert("updated".into(), json!(val_str(hit.get("updated"))));
            result.insert("published".into(), json!(val_str(hit.get("published"))));
            result.insert("license".into(), json!(val_str(hit.get("license"))));
        }
        return;
    }
    // The official record is unreachable without an API key; keep the result
    // fields as they are when the lookup fails.
}

pub fn content_details(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let kind = content_kind(&arg_str(args, 0));
    let project = arg_str(args, 1);
    let loader_arg = arg_str(args, 2);
    let slug = arg_str(args, 3);
    let game_version = arg_str(args, 4);
    let source = content_source(&arg_str(args, 5));
    let instance_slug = arg_str(args, 6);

    let mut result = Map::new();
    result.insert("ok".into(), json!(true));
    result.insert("project_id".into(), json!(project));
    result.insert("source".into(), json!(source));
    result.insert("title".into(), json!(""));
    result.insert("slug".into(), json!(slug));
    result.insert("author".into(), json!(""));
    result.insert("description".into(), json!(""));
    result.insert("body".into(), json!(""));
    result.insert("icon_url".into(), json!(""));
    result.insert("categories".into(), json!([]));
    result.insert("loaders".into(), json!([]));
    result.insert("game_versions".into(), json!([]));
    result.insert("downloads".into(), json!(0));
    result.insert("followers".into(), json!(0));
    result.insert("license".into(), json!(""));
    result.insert("license_url".into(), json!(""));
    result.insert("updated".into(), json!(""));
    result.insert("published".into(), json!(""));
    result.insert("links".into(), json!({}));
    result.insert("gallery".into(), json!([]));
    result.insert("version".into(), json!(""));
    result.insert("error".into(), json!(""));
    if project.is_empty() {
        result.insert("ok".into(), json!(false));
        result.insert("error".into(), json!("No project selected."));
        return Ok(Value::Object(result));
    }
    let (_instance, profile_game, _detected) = instance_game(state, &instance_slug);
    let game = if !game_version.is_empty() {
        game_version
    } else {
        profile_game
    };
    let loader = if loader_arg.is_empty() {
        "any".to_string()
    } else {
        loader_arg
    };
    if source == "curseforge" {
        curseforge_details(&mut result, &kind, &project, &game, &loader);
    } else {
        modrinth_details(&mut result, &project);
    }
    let versions = if kind == "mod" {
        versions_for_profile(&source, &project, &game, &loader).unwrap_or_default()
    } else {
        content_versions(&source, &project, &game, &loader, &kind).unwrap_or_default()
    };
    if let Some(first) = versions.first() {
        let mut version = val_str(first.get("version_number"));
        if version.is_empty() {
            version = val_str(first.get("name"));
        }
        result.insert("version".into(), json!(version));
    }
    Ok(Value::Object(result))
}

pub fn content_open_url(_state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let value = arg_str(args, 0).trim().to_string();
    let lower = value.to_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return Ok(json!({"ok": false, "error": "Only web links can be opened."}));
    }
    crate::util::open_in_system(Path::new(&value));
    Ok(json!({"ok": true}))
}

// -- mod actions used by content_install/uninstall/update --------------------

fn profile_loader(loader: &str, detected: &str) -> String {
    let value = loader.trim().to_lowercase();
    let detected = detected.trim().to_lowercase();
    let value = if value.is_empty() || value == "any" {
        detected.clone()
    } else {
        value
    };
    for (family, words) in [
        ("neoforge", &["neoforge"][..]),
        ("fabric", &["fabric"][..]),
        ("quilt", &["quilt"][..]),
        ("forge", &["forge"][..]),
    ] {
        if words.iter().any(|word| value.contains(word)) {
            return family.to_string();
        }
    }
    if !detected.is_empty() {
        detected
    } else if !value.is_empty() {
        value
    } else {
        "any".to_string()
    }
}

fn loader_family(loader: &str) -> String {
    let value = loader.trim().to_lowercase();
    if value == "quilt" {
        "fabric".to_string()
    } else {
        value
    }
}

fn versions_for_profile(
    source: &str,
    project: &str,
    game: &str,
    loader: &str,
) -> Result<Vec<Value>, String> {
    let versions = content_versions(source, project, game, loader, "mod")?;
    if !versions.is_empty() || source != "modrinth" {
        return Ok(versions);
    }
    let family = loader_family(loader);
    if family.is_empty() || family == "any" {
        return Ok(versions);
    }
    let broad = match content_versions(source, project, game, "any", "mod") {
        Ok(value) => value,
        Err(_) => return Ok(versions),
    };
    Ok(broad
        .into_iter()
        .filter(|version| {
            let loaders = version
                .get("loaders")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            loaders.is_empty()
                || loaders
                    .iter()
                    .any(|item| loader_family(&util::str_of(Some(item))) == family)
        })
        .collect())
}

fn mods_install(
    state: &Arc<AppState>,
    project_id: &str,
    loader: &str,
    slug: &str,
    game_version: &str,
    source: &str,
    instance_slug: &str,
    version_id: &str,
) -> Value {
    let source = content_source(source);
    let (instance, profile_game, detected) = instance_game(state, instance_slug);
    let Some(instance) = instance else {
        return json!({"ok": false, "error": "No profile selected."});
    };
    let is_template = instance_slug.trim().starts_with("tpl:");
    if detected == "any" && !is_template {
        return json!({
            "ok": false,
            "error": "This profile has no mod loader — install Fabric, Forge or NeoForge first.",
        });
    }
    let loader = profile_loader(loader, &detected);
    let game = if profile_game.is_empty() {
        game_version.to_string()
    } else {
        profile_game
    };
    let root = PathBuf::from(util::str_of(instance.get("_root")));
    let mods_dir = instance_mods_dir(&root);
    let where_text = if game.is_empty() {
        "this version".to_string()
    } else {
        format!("Minecraft {game}")
    };
    busy_event(state, "mods", true);
    let result: Result<Value, String> = (|| {
        let versions = versions_for_profile(&source, project_id, &game, &loader)?;
        if versions.is_empty() {
            let suffix = if loader == "any" {
                String::new()
            } else {
                format!(" ({loader})")
            };
            return Ok(json!({
                "ok": false,
                "error": format!("No files for {where_text}{suffix}."),
            }));
        }
        let selected = if version_id.is_empty() {
            versions[0].clone()
        } else {
            match versions
                .iter()
                .find(|version| val_str(version.get("id")) == version_id)
            {
                Some(found) => found.clone(),
                None => {
                    return Ok(json!({
                        "ok": false,
                        "error": "The selected version is not available for this profile.",
                    }));
                }
            }
        };
        let mut state_map = read_mods_state(&root);
        let mut pending: VecDeque<Value> = VecDeque::new();
        pending.push_back(selected);
        let mut handled: HashSet<String> = HashSet::new();
        let mut installed: Vec<String> = Vec::new();
        while !pending.is_empty() && handled.len() < 25 {
            let version = pending.pop_front().unwrap();
            let mut project = val_str(version.get("project_id"));
            if project.is_empty() {
                project = project_id.to_string();
            }
            if handled.contains(&project) {
                continue;
            }
            handled.insert(project.clone());
            let Some(file) = primary_file(&version) else {
                continue;
            };
            let raw_name = {
                let value = val_str(file.get("filename"));
                if value.is_empty() {
                    "mod.jar".to_string()
                } else {
                    value
                }
            };
            let target = mods_dir.join(safe_filename(&raw_name));
            let target_name = target
                .file_name()
                .map(|v| v.to_string_lossy().to_string())
                .unwrap_or_else(|| "mod.jar".to_string());
            match resolve_mod_file(&mods_dir, &target_name) {
                Some(existing) => {
                    let existing_name = existing
                        .file_name()
                        .map(|v| v.to_string_lossy().to_string())
                        .unwrap_or_default();
                    if existing_name != target_name {
                        fs::rename(&existing, &target).map_err(|error| error.to_string())?;
                        installed.push(format!("{target_name} (enabled)"));
                    } else {
                        installed.push(format!("{target_name} (already in mods)"));
                    }
                }
                None => {
                    status(state, "mods", &format!("Downloading {target_name}…"), false);
                    emit_busy(state, "mods", true, &format!("Downloading {target_name}"));
                    fs::create_dir_all(&mods_dir).map_err(|error| error.to_string())?;
                    let url = val_str(file.get("url"));
                    let size = file.get("size").and_then(Value::as_u64);
                    crate::net::download_file(&url, &target, size, None, 180, |_, _| {})
                        .map_err(|error| error.to_string())?;
                    installed.push(target_name);
                }
            }
            let entry_slug = if project == project_id { slug } else { "" };
            state_map.insert(
                project.clone(),
                mod_state_entry(&version, &file, &project, entry_slug, "", &source, ""),
            );
            for dep in required_dependencies(&version) {
                let dep_version = if source == "curseforge" {
                    resolve_curseforge_dependency(&dep, &game, &loader)
                } else {
                    resolve_dependency(&dep, &game, &loader)
                };
                if let Some(dep_version) = dep_version {
                    pending.push_back(dep_version);
                }
            }
        }
        if !state_map.is_empty() {
            write_mods_state(&root, &state_map);
        }
        if !installed.is_empty() {
            let message = format!("Installed: {}", installed.join(", "));
            status(state, "mods", &message, false);
            return Ok(json!({"ok": true, "message": message}));
        }
        Ok(json!({
            "ok": false,
            "error": "No downloadable files found for this mod.",
        }))
    })();
    busy_event(state, "mods", false);
    match result {
        Ok(value) => value,
        Err(error) => {
            let message = format!("Install failed: {error}");
            status(state, "mods", &message, true);
            json!({"ok": false, "error": message})
        }
    }
}

fn mods_uninstall(
    state: &Arc<AppState>,
    project_id: &str,
    filename: &str,
    instance_slug: &str,
) -> Value {
    let (instance, _game, _loader) = instance_game(state, instance_slug);
    let Some(instance) = instance else {
        return json!({"ok": false, "error": "No profile selected."});
    };
    let root = PathBuf::from(util::str_of(instance.get("_root")));
    busy_event(state, "mods", true);
    let outcome: Value = (|| {
        let mods_dir = instance_mods_dir(&root);
        let mut state_map = read_mods_state(&root);
        let project = project_id.to_string();
        let entry = match state_map.get(&project) {
            Some(Value::Object(map)) => map.clone(),
            _ => Map::new(),
        };
        let mut target_name = val_str(entry.get("filename"));
        if target_name.is_empty() {
            target_name = filename.to_string();
        }
        let target = if target_name.is_empty() {
            None
        } else {
            resolve_mod_file(&mods_dir, &target_name)
        };
        let Some(target) = target else {
            return json!({
                "ok": false,
                "error": "This mod is not installed in this profile.",
            });
        };
        let target_file_name = target
            .file_name()
            .map(|v| v.to_string_lossy().to_string())
            .unwrap_or_default();
        if let Err(error) = fs::remove_file(&target) {
            let message = format!("Could not delete {target_file_name}: {error}");
            status(state, "mods", &message, true);
            return json!({"ok": false, "error": message});
        }
        let disabled_name = format!("{target_file_name}.disabled");
        state_map.retain(|pid, value| {
            if *pid == project {
                return false;
            }
            let name = val_str(value.get("filename"));
            !(value.is_object() && (name == target_file_name || name == disabled_name))
        });
        write_mods_state(&root, &state_map);
        let message = format!("Removed {target_file_name}.");
        status(state, "mods", &message, false);
        json!({"ok": true, "message": message})
    })();
    busy_event(state, "mods", false);
    outcome
}

fn mods_update(
    state: &Arc<AppState>,
    project_id: &str,
    loader: &str,
    slug: &str,
    game_version: &str,
    source: &str,
    instance_slug: &str,
) -> Value {
    let source = content_source(source);
    let (instance, profile_game, detected) = instance_game(state, instance_slug);
    let Some(instance) = instance else {
        return json!({"ok": false, "error": "No profile selected."});
    };
    let is_template = instance_slug.trim().starts_with("tpl:");
    if detected == "any" && !is_template {
        return json!({
            "ok": false,
            "error": "This profile has no mod loader — install Fabric, Forge or NeoForge first.",
        });
    }
    let root = PathBuf::from(util::str_of(instance.get("_root")));
    let loader = profile_loader(loader, &detected);
    let game = if profile_game.is_empty() {
        game_version.to_string()
    } else {
        profile_game
    };
    let mods_dir = instance_mods_dir(&root);
    let mut project = project_id.to_string();
    let where_text = if game.is_empty() {
        "this version".to_string()
    } else {
        format!("Minecraft {game}")
    };
    busy_event(state, "mods", true);
    let result: Result<Value, String> = (|| {
        let entry = match installed_mod_entry(&root, &project, slug) {
            Some(value) => value,
            None => {
                return Ok(json!({
                    "ok": false,
                    "error": "This mod is not installed in this profile.",
                }));
            }
        };
        let name = {
            let title = val_str(entry.get("title"));
            if title.is_empty() {
                "This mod".to_string()
            } else {
                title
            }
        };
        let is_catalogue = !project.trim().is_empty() && !project.trim().to_lowercase().starts_with("file:");
        if !is_catalogue {
            return Ok(json!({
                "ok": false,
                "error": format!("{name} is not linked to Modrinth, so no update can be found for it."),
            }));
        }
        let entry_source = val_str(entry.get("source"));
        let source = content_source(if entry_source.is_empty() { &source } else { &entry_source });
        let versions = versions_for_profile(&source, &project, &game, &loader)?;
        if versions.is_empty() {
            let suffix = if loader != "any" {
                format!(" for the {loader} loader")
            } else {
                String::new()
            };
            return Ok(json!({
                "ok": false,
                "error": format!("No compatible versions of {name} for {where_text}{suffix} were found."),
            }));
        }
        let latest = versions[0].clone();
        let Some(file) = primary_file(&latest) else {
            return Ok(json!({
                "ok": false,
                "error": "This mod has no downloadable file.",
            }));
        };
        let same = val_str(entry.get("version_id")) == val_str(latest.get("id"));
        let entry_filename = val_str(entry.get("filename"));
        if same && resolve_mod_file(&mods_dir, &entry_filename).is_some() {
            let message = format!("{name} is already up to date.");
            status(state, "mods", &message, false);
            return Ok(json!({"ok": true, "unchanged": true, "message": message}));
        }
        let raw_name = {
            let value = val_str(file.get("filename"));
            if value.is_empty() {
                "mod.jar".to_string()
            } else {
                value
            }
        };
        let target = mods_dir.join(safe_filename(&raw_name));
        let target_name = target
            .file_name()
            .map(|v| v.to_string_lossy().to_string())
            .unwrap_or_else(|| "mod.jar".to_string());
        status(state, "mods", &format!("Downloading {target_name}…"), false);
        emit_busy(state, "mods", true, &format!("Downloading {target_name}"));
        fs::create_dir_all(&mods_dir).map_err(|error| error.to_string())?;
        let url = val_str(file.get("url"));
        let size = file.get("size").and_then(Value::as_u64);
        crate::net::download_file(&url, &target, size, None, 180, |_, _| {})
            .map_err(|error| error.to_string())?;
        let old_name = safe_filename(&entry_filename);
        if !old_name.is_empty() && old_name != target_name {
            if let Some(old_path) = resolve_mod_file(&mods_dir, &old_name) {
                let _ = fs::remove_file(old_path);
            }
        }
        let mut state_map = read_mods_state(&root);
        let entry_slug = {
            let value = val_str(entry.get("slug"));
            if !slug.is_empty() {
                slug.to_string()
            } else if !value.is_empty() {
                value
            } else {
                String::new()
            }
        };
        let title = val_str(entry.get("title"));
        state_map.insert(
            project.clone(),
            mod_state_entry(&latest, &file, &project, &entry_slug, &title, &source, ""),
        );
        write_mods_state(&root, &state_map);
        let mut version = val_str(latest.get("version_number"));
        if version.is_empty() {
            version = val_str(latest.get("name"));
        }
        if version.is_empty() {
            version = target_name;
        }
        let message = format!("Updated to {version}.");
        status(state, "mods", &message, false);
        project = String::new();
        Ok(json!({"ok": true, "message": message}))
    })();
    let _ = project;
    busy_event(state, "mods", false);
    match result {
        Ok(value) => value,
        Err(error) => {
            let message = format!("Update failed: {error}");
            status(state, "mods", &message, true);
            json!({"ok": false, "error": message})
        }
    }
}

// -- pack endpoints ----------------------------------------------------------

#[allow(clippy::too_many_arguments)]
fn pack_install(
    state: &Arc<AppState>,
    kind: &str,
    project_id: &str,
    loader: &str,
    slug: &str,
    game_version: &str,
    source: &str,
    instance_slug: &str,
    title: &str,
    icon_url: &str,
) -> Value {
    let source = content_source(source);
    let (instance, profile_game, _detected) = instance_game(state, instance_slug);
    let Some(instance) = instance else {
        return json!({"ok": false, "error": "No profile selected."});
    };
    if pack_dir_name(kind).is_none() {
        return json!({"ok": false, "error": "Unknown pack type."});
    }
    let loader = if loader.is_empty() { "any".to_string() } else { loader.to_string() };
    let game = if !game_version.is_empty() {
        game_version.to_string()
    } else {
        profile_game
    };
    let root = PathBuf::from(util::str_of(instance.get("_root")));
    busy_event(state, "packs", true);
    let folder = instance_pack_dir(&root, kind);
    let project = project_id.to_string();
    let label = pack_label(kind);
    let where_text = if game.is_empty() {
        "this version".to_string()
    } else {
        format!("Minecraft {game}")
    };
    let result: Result<Value, String> = (|| {
        let versions = content_versions(&source, &project, &game, &loader, kind)?;
        if versions.is_empty() {
            return Ok(json!({
                "ok": false,
                "error": format!("No {label} files for {where_text}."),
            }));
        }
        let version = versions[0].clone();
        let Some(file) = primary_file(&version) else {
            return Ok(json!({
                "ok": false,
                "error": format!("This {label} has no downloadable file."),
            }));
        };
        let raw_name = {
            let value = val_str(file.get("filename"));
            if value.is_empty() {
                "pack.zip".to_string()
            } else {
                value
            }
        };
        let target = folder.join(safe_filename(&raw_name));
        let target_name = target
            .file_name()
            .map(|v| v.to_string_lossy().to_string())
            .unwrap_or_else(|| "pack.zip".to_string());
        let message = if target.is_file() {
            format!("{target_name} is already installed.")
        } else {
            status(state, "mods", &format!("Downloading {target_name}…"), false);
            emit_busy(state, "packs", true, &format!("Downloading {target_name}"));
            fs::create_dir_all(&folder).map_err(|error| error.to_string())?;
            let url = val_str(file.get("url"));
            let size = file.get("size").and_then(Value::as_u64);
            crate::net::download_file(&url, &target, size, None, 180, |_, _| {})
                .map_err(|error| error.to_string())?;
            format!("Installed {target_name}.")
        };
        let entry_title = if title.is_empty() {
            {
                let value = val_str(version.get("name"));
                if value.is_empty() {
                    val_str(version.get("version_number"))
                } else {
                    value
                }
            }
        } else {
            title.to_string()
        };
        let mut new_entries = Map::new();
        new_entries.insert(
            project.clone(),
            mod_state_entry(&version, &file, &project, slug, &entry_title, &source, icon_url),
        );
        merge_packs_state(&root, kind, new_entries);
        if kind == "datapack" {
            sync_datapacks_to_worlds(&root);
        }
        status(state, "mods", &message, false);
        Ok(json!({"ok": true, "message": message}))
    })();
    busy_event(state, "packs", false);
    match result {
        Ok(value) => value,
        Err(error) => {
            let message = format!("Install failed: {error}");
            status(state, "mods", &message, true);
            json!({"ok": false, "error": message})
        }
    }
}

fn pack_uninstall(
    state: &Arc<AppState>,
    kind: &str,
    project_id: &str,
    filename: &str,
    instance_slug: &str,
) -> Value {
    let (instance, _game, _loader) = instance_game(state, instance_slug);
    let Some(instance) = instance else {
        return json!({"ok": false, "error": "No profile selected."});
    };
    if pack_dir_name(kind).is_none() {
        return json!({"ok": false, "error": "Unknown pack type."});
    }
    let root = PathBuf::from(util::str_of(instance.get("_root")));
    busy_event(state, "packs", true);
    let outcome: Value = (|| {
        let folder = instance_pack_dir(&root, kind);
        let project = project_id.to_string();
        let state_map = read_packs_state(&root);
        let bucket = match state_map.get(kind) {
            Some(Value::Object(map)) => map.clone(),
            _ => Map::new(),
        };
        let entry = match bucket.get(&project) {
            Some(Value::Object(map)) => map.clone(),
            _ => Map::new(),
        };
        let mut target_name = val_str(entry.get("filename"));
        if target_name.is_empty() {
            target_name = filename.to_string();
        }
        if target_name.is_empty() {
            return json!({
                "ok": false,
                "error": "This pack is not installed in this profile.",
            });
        }
        let target = folder.join(safe_filename(&target_name));
        let target_file_name = target
            .file_name()
            .map(|v| v.to_string_lossy().to_string())
            .unwrap_or_else(|| safe_filename(&target_name));
        if target.is_file() {
            if let Err(error) = fs::remove_file(&target) {
                let message = format!("Could not delete {target_file_name}: {error}");
                status(state, "mods", &message, true);
                return json!({"ok": false, "error": message});
            }
        }
        let mut latest = read_packs_state(&root);
        let mut bucket = match latest.get(kind) {
            Some(Value::Object(map)) => map.clone(),
            _ => Map::new(),
        };
        bucket.retain(|pid, value| {
            if *pid == project {
                return false;
            }
            value.is_object() && val_str(value.get("filename")) == target_file_name
        });
        latest.insert(kind.to_string(), Value::Object(bucket));
        write_packs_state(&root, &latest);
        if kind == "datapack" {
            sync_datapacks_to_worlds(&root);
        }
        let message = format!("Removed {target_file_name}.");
        status(state, "mods", &message, false);
        json!({"ok": true, "message": message})
    })();
    busy_event(state, "packs", false);
    outcome
}

fn pack_update(
    state: &Arc<AppState>,
    kind: &str,
    project_id: &str,
    loader: &str,
    slug: &str,
    game_version: &str,
    source: &str,
    instance_slug: &str,
) -> Value {
    let mut source = content_source(source);
    let (instance, profile_game, _detected) = instance_game(state, instance_slug);
    let Some(instance) = instance else {
        return json!({"ok": false, "error": "No profile selected."});
    };
    if pack_dir_name(kind).is_none() {
        return json!({"ok": false, "error": "Unknown pack type."});
    }
    let loader = if loader.is_empty() { "any".to_string() } else { loader.to_string() };
    let game = if !game_version.is_empty() {
        game_version.to_string()
    } else {
        profile_game
    };
    let root = PathBuf::from(util::str_of(instance.get("_root")));
    busy_event(state, "packs", true);
    let folder = instance_pack_dir(&root, kind);
    let project = project_id.to_string();
    let label = pack_label(kind);
    let where_text = if game.is_empty() {
        "this version".to_string()
    } else {
        format!("Minecraft {game}")
    };
    let result: Result<Value, String> = (|| {
        let entry = match installed_pack_entry(&root, kind, &project, slug) {
            Some(value) => value,
            None => {
                return Ok(json!({
                    "ok": false,
                    "error": format!("This {label} is not installed in this profile."),
                }));
            }
        };
        let entry_source = val_str(entry.get("source"));
        source = content_source(if entry_source.is_empty() { &source } else { &entry_source });
        let versions = content_versions(&source, &project, &game, &loader, kind)?;
        if versions.is_empty() {
            return Ok(json!({
                "ok": false,
                "error": format!("No {label} files for {where_text}."),
            }));
        }
        let latest = versions[0].clone();
        let Some(file) = primary_file(&latest) else {
            return Ok(json!({
                "ok": false,
                "error": format!("This {label} has no downloadable file."),
            }));
        };
        let old_name = safe_filename(&val_str(entry.get("filename")));
        let same = val_str(entry.get("version_id")) == val_str(latest.get("id"));
        if same && !old_name.is_empty() && folder.join(&old_name).is_file() {
            let message = format!("{old_name} is already up to date.");
            status(state, "mods", &message, false);
            return Ok(json!({"ok": true, "unchanged": true, "message": message}));
        }
        let raw_name = {
            let value = val_str(file.get("filename"));
            if value.is_empty() {
                "pack.zip".to_string()
            } else {
                value
            }
        };
        let target = folder.join(safe_filename(&raw_name));
        let target_name = target
            .file_name()
            .map(|v| v.to_string_lossy().to_string())
            .unwrap_or_else(|| "pack.zip".to_string());
        status(state, "mods", &format!("Downloading {target_name}…"), false);
        emit_busy(state, "packs", true, &format!("Downloading {target_name}"));
        fs::create_dir_all(&folder).map_err(|error| error.to_string())?;
        let url = val_str(file.get("url"));
        let size = file.get("size").and_then(Value::as_u64);
        crate::net::download_file(&url, &target, size, None, 180, |_, _| {})
            .map_err(|error| error.to_string())?;
        if !old_name.is_empty() && old_name != target_name {
            let _ = fs::remove_file(folder.join(&old_name));
        }
        let entry_slug = {
            let value = val_str(entry.get("slug"));
            if !slug.is_empty() {
                slug.to_string()
            } else if !value.is_empty() {
                value
            } else {
                String::new()
            }
        };
        let title = val_str(entry.get("title"));
        let icon_url = val_str(entry.get("icon_url"));
        let mut updated_entry = Map::new();
        updated_entry.insert(
            project.clone(),
            mod_state_entry(&latest, &file, &project, &entry_slug, &title, &source, &icon_url),
        );
        merge_packs_state(&root, kind, updated_entry);
        if kind == "datapack" {
            sync_datapacks_to_worlds(&root);
        }
        let mut version = val_str(latest.get("version_number"));
        if version.is_empty() {
            version = val_str(latest.get("name"));
        }
        if version.is_empty() {
            version = target_name;
        }
        let message = format!("Updated to {version}.");
        status(state, "mods", &message, false);
        Ok(json!({"ok": true, "message": message}))
    })();
    busy_event(state, "packs", false);
    match result {
        Ok(value) => value,
        Err(error) => {
            let message = format!("Update failed: {error}");
            status(state, "mods", &message, true);
            json!({"ok": false, "error": message})
        }
    }
}

// -- modpack import ----------------------------------------------------------

fn now_nanos() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_nanos())
        .unwrap_or(0)
}

pub(crate) fn create_instance(name: &str, version_id: &str, ram: i64) -> Value {
    let instances_dir = config::instances_dir();
    let _ = fs::create_dir_all(&instances_dir);
    let taken: Vec<String> = fs::read_dir(&instances_dir)
        .map(|entries| {
            entries
                .flatten()
                .filter(|entry| entry.path().is_dir())
                .map(|entry| entry.file_name().to_string_lossy().to_string())
                .collect()
        })
        .unwrap_or_default();
    let slug = crate::instances::instance_slug(name, taken);
    let root = instances_dir.join(&slug);
    let _ = fs::create_dir_all(root.join("minecraft"));
    let trimmed = name.trim();
    let mut data = Map::new();
    data.insert(
        "name".into(),
        json!(if trimmed.is_empty() { slug.clone() } else { trimmed.to_string() }),
    );
    data.insert("version".into(), json!(version_id));
    data.insert(
        "created".into(),
        json!(chrono::Local::now().format("%Y-%m-%dT%H:%M:%S").to_string()),
    );
    if ram != 0 {
        data.insert("ram".into(), json!(ram));
    }
    let value = Value::Object(data);
    crate::state::write_instance(&root, &value);
    let _ = super::create::apply_instance_template_folder(
        &crate::config::instance_template_dir(),
        &root.join("minecraft"),
    );
    let mut created = json_object(&value);
    created.insert("_root".into(), json!(root.to_string_lossy()));
    created.insert("_slug".into(), json!(slug));
    Value::Object(created)
}

fn download_profile_icon(root: &Path, url: &str) -> String {
    let url = url.trim();
    let lower = url.to_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return String::new();
    }
    let mut suffix = {
        let path_part = url
            .split_once("://")
            .map(|(_, rest)| rest)
            .unwrap_or(url)
            .split(|c| c == '?' || c == '#')
            .next()
            .unwrap_or("");
        let last = path_part.rsplit('/').next().unwrap_or("");
        match last.rsplit_once('.') {
            Some((_, ext)) if !ext.is_empty() => format!(".{}", ext.to_lowercase()),
            _ => String::new(),
        }
    };
    if !ICON_SUFFIXES.contains(&suffix.as_str()) {
        suffix = ".png".to_string();
    }
    let header = {
        let path_part = url
            .split_once("://")
            .map(|(_, rest)| rest)
            .unwrap_or(url)
            .split(|c| c == '?' || c == '#')
            .next()
            .unwrap_or("");
        let last = path_part.rsplit('/').next().unwrap_or("");
        match last.rsplit_once('.') {
            Some((_, ext)) if !ext.is_empty() => format!(".{}", ext.to_lowercase()),
            _ => String::new(),
        }
    };
    let final_suffix = if ICON_SUFFIXES.contains(&header.as_str()) {
        header
    } else {
        ".png".to_string()
    };
    let _ = suffix;
    let target = root.join(format!("icon{final_suffix}"));
    let part = root.join(format!("icon{final_suffix}.part"));
    let data = match crate::net::http_get(url, 60) {
        Ok(bytes) => bytes,
        Err(_) => return String::new(),
    };
    if data.len() as u64 > ICON_MAX_BYTES {
        return String::new();
    }
    if fs::write(&part, &data).is_err() {
        let _ = fs::remove_file(&part);
        return String::new();
    }
    if fs::rename(&part, &target).is_err() {
        let _ = fs::remove_file(&part);
        return String::new();
    }
    format!("icon{final_suffix}")
}

fn extract_zip(
    archive_path: &Path,
    base: &Path,
    prefix: &str,
    state: &Arc<AppState>,
    screen: &str,
    cancel: Option<&AtomicBool>,
    strip_top: bool,
    selected: Option<&HashSet<String>>,
) -> Result<usize, String> {
    let prefix = prefix.trim_matches('/');
    let prefix = if prefix.is_empty() {
        String::new()
    } else {
        format!("{prefix}/")
    };
    let file = fs::File::open(archive_path).map_err(|error| error.to_string())?;
    let mut archive = zip::ZipArchive::new(file).map_err(|error| error.to_string())?;
    let total_members = archive.len();
    if total_members > MAX_ARCHIVE_ENTRIES {
        return Err(format!(
            "Modpack archive has too many entries ({total_members}); maximum allowed: {MAX_ARCHIVE_ENTRIES}."
        ));
    }
    struct Item {
        index: usize,
        display_name: String,
        relative: String,
        size: u64,
    }
    let mut items: Vec<Item> = Vec::new();
    for index in 0..total_members {
        let info = archive
            .by_index(index)
            .map_err(|error| error.to_string())?;
        if info.is_dir() {
            continue;
        }
        if let Some(mode) = info.unix_mode() {
            if mode & 0o170000 == 0o120000 {
                continue;
            }
        }
        let raw_name = info.name().replace('\\', "/");
        let relative = if prefix.is_empty() {
            raw_name.clone()
        } else if let Some(rest) = raw_name.strip_prefix(&prefix) {
            rest.to_string()
        } else {
            continue;
        };
        if info.size() > MAX_EXTRACT_FILE_SIZE {
            screen_log(
                state,
                screen,
                &format!(
                    "SKIP oversized file: {} ({:.1} MB)",
                    info.name(),
                    info.size() as f64 / (1024.0 * 1024.0)
                ),
            );
            continue;
        }
        items.push(Item {
            index,
            display_name: info.name().to_string(),
            relative,
            size: info.size(),
        });
    }
    if items.is_empty() {
        return Ok(0);
    }
    let declared_total: u64 = items.iter().map(|item| item.size).sum();
    if declared_total > MAX_EXTRACT_TOTAL_SIZE {
        return Err(format!(
            "Modpack extraction stopped: declared unpacked size exceeds {:.1} GB.",
            MAX_EXTRACT_TOTAL_SIZE as f64 / (1024.0 * 1024.0 * 1024.0)
        ));
    }
    let mut strip = String::new();
    if strip_top && prefix.is_empty() {
        let tops: HashSet<&str> = items
            .iter()
            .filter_map(|item| item.relative.split('/').next())
            .collect();
        if tops.len() == 1 {
            let top = *tops.iter().next().unwrap();
            let inside = items.iter().filter(|item| item.relative.contains('/')).count();
            let seconds: HashSet<&str> = items
                .iter()
                .filter_map(|item| item.relative.split_once('/').map(|(_, rest)| rest))
                .filter_map(|rest| rest.split('/').next())
                .collect();
            let top_lower = top.to_lowercase();
            if inside == items.len()
                && !MODPACK_GAME_DIRS.contains(&top_lower.as_str())
                && seconds
                    .iter()
                    .any(|second| MODPACK_GAME_DIRS.contains(second))
            {
                strip = format!("{top}/");
            }
        }
    }
    let mut count = 0usize;
    let mut total_extracted: u64 = 0;
    let base_text = base.to_string_lossy().to_string();
    for item in items {
        if let Some(flag) = cancel {
            if flag.load(Ordering::SeqCst) {
                return Err("Cancelled".to_string());
            }
        }
        let mut relative = item.relative.clone();
        if !strip.is_empty() {
            match relative.strip_prefix(&strip) {
                Some(rest) => relative = rest.to_string(),
                None => continue,
            }
        }
        if let Some(selected) = selected {
            if !selected.contains(&relative) {
                continue;
            }
        }
        let target_text = crate::modpacks::zip_member_target(&base_text, &relative);
        if target_text.is_empty() {
            screen_log(
                state,
                screen,
                &format!("SKIP unsafe archive path: {}", item.display_name),
            );
            continue;
        }
        let target = PathBuf::from(target_text);
        if let Some(parent) = target.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let mut file_extracted: u64 = 0;
        let outcome: Result<(), String> = (|| {
            let mut member = archive
                .by_index(item.index)
                .map_err(|error| error.to_string())?;
            let mut out = fs::File::create(&target).map_err(|error| error.to_string())?;
            let mut buffer = vec![0u8; 256 * 1024];
            loop {
                let read = member.read(&mut buffer).map_err(|error| error.to_string())?;
                if read == 0 {
                    break;
                }
                file_extracted += read as u64;
                total_extracted += read as u64;
                if file_extracted > MAX_EXTRACT_FILE_SIZE {
                    return Err(format!(
                        "Archive entry exceeded the {:.0} MB extraction limit: {}",
                        MAX_EXTRACT_FILE_SIZE as f64 / (1024.0 * 1024.0),
                        item.display_name
                    ));
                }
                if total_extracted > MAX_EXTRACT_TOTAL_SIZE {
                    return Err(format!(
                        "Modpack extraction stopped: total unpacked size exceeds {:.1} GB.",
                        MAX_EXTRACT_TOTAL_SIZE as f64 / (1024.0 * 1024.0 * 1024.0)
                    ));
                }
                out.write_all(&buffer[..read])
                    .map_err(|error| error.to_string())?;
            }
            Ok(())
        })();
        if let Err(error) = outcome {
            let _ = fs::remove_file(&target);
            return Err(error);
        }
        if file_extracted != item.size {
            let _ = fs::remove_file(&target);
            return Err(format!("Archive entry size mismatch: {}", item.display_name));
        }
        count += 1;
    }
    Ok(count)
}

fn download_modpack_files(
    files: Option<&Value>,
    game_dir: &Path,
    state: &Arc<AppState>,
    screen: &str,
    cancel: Option<&AtomicBool>,
    selected: Option<&HashSet<String>>,
) -> Result<usize, String> {
    let mut jobs: Vec<Job> = Vec::new();
    let game_text = game_dir.to_string_lossy().to_string();
    if let Some(Value::Array(items)) = files {
        for item in items {
            if !item.is_object() {
                continue;
            }
            if let Some(env) = item.get("env") {
                if val_str(env.get("client")).to_lowercase() == "unsupported" {
                    continue;
                }
            }
            let urls = match item.get("downloads").and_then(Value::as_array) {
                Some(list) if !list.is_empty() => list,
                _ => continue,
            };
            let path_value = val_str(item.get("path"));
            if let Some(selected) = selected {
                let key = path_value.replace('\\', "/");
                if !selected.contains(&key) {
                    continue;
                }
            }
            let target_text = crate::modpacks::zip_member_target(&game_text, &path_value);
            if target_text.is_empty() {
                screen_log(
                    state,
                    screen,
                    &format!("SKIP unsafe modpack path: {path_value}"),
                );
                continue;
            }
            let verify = build_verify(item.get("hashes"), &path_value);
            let size = item
                .get("fileSize")
                .and_then(Value::as_u64);
            jobs.push(Job {
                url: util::str_of(Some(&urls[0])),
                target: PathBuf::from(target_text),
                size,
                verify: verify.map(|(algorithm, expected, _label)| {
                    (
                        algorithm,
                        expected,
                    )
                }),
                label: path_value,
            });
        }
    }
    download_many(state, screen, &jobs, cancel)?;
    Ok(jobs.len())
}

fn download_curseforge_manifest_files(
    files: Option<&Value>,
    game_dir: &Path,
    state: &Arc<AppState>,
    screen: &str,
    cancel: Option<&AtomicBool>,
    selected: Option<&HashSet<String>>,
) -> Result<usize, String> {
    let mut entries: Vec<(String, String)> = Vec::new();
    let mut seen: HashSet<(String, String)> = HashSet::new();
    if let Some(Value::Array(items)) = files {
        for item in items {
            if !item.is_object() {
                continue;
            }
            if item.get("required").map(|v| *v == Value::Bool(false)).unwrap_or(false) {
                continue;
            }
            let project = val_str(item.get("projectID")).trim().to_string();
            let file_id = val_str(item.get("fileID")).trim().to_string();
            if project.is_empty() || file_id.is_empty() {
                continue;
            }
            let key = (project.clone(), file_id.clone());
            if seen.contains(&key) {
                continue;
            }
            if let Some(selected) = selected {
                if !selected.contains(&format!("cf:{project}:{file_id}")) {
                    continue;
                }
            }
            seen.insert(key.clone());
            entries.push(key);
        }
    }
    if entries.is_empty() {
        return Ok(0);
    }
    screen_log(
        state,
        screen,
        &format!("Resolving {} CurseForge files…", entries.len()),
    );
    let mods_dir = game_dir.join("mods");
    let mods_text = mods_dir.to_string_lossy().to_string();
    let total = entries.len();
    let mut jobs: Vec<Job> = Vec::new();
    for (done, (project, file_id)) in entries.iter().enumerate() {
        if let Some(flag) = cancel {
            if flag.load(Ordering::SeqCst) {
                return Err("Cancelled".to_string());
            }
        }
        let info = match resolve_manifest_file(project, file_id) {
            Ok(value) => value,
            Err(error) => {
                screen_log(
                    state,
                    screen,
                    &format!("SKIP CurseForge file {project}/{file_id}: {error}"),
                );
                None
            }
        };
        match info {
            None => {
                screen_log(
                    state,
                    screen,
                    &format!(
                        "WARNING: CurseForge file {project}/{file_id} could not be resolved."
                    ),
                );
            }
            Some(info) => {
                let filename = val_str(info.get("filename"));
                let target_text = crate::modpacks::zip_member_target(&mods_text, &filename);
                if target_text.is_empty() {
                    screen_log(
                        state,
                        screen,
                        &format!("SKIP unsafe CurseForge file name: {filename}"),
                    );
                } else {
                    jobs.push(Job {
                        url: val_str(info.get("url")),
                        target: PathBuf::from(target_text),
                        size: info.get("filesize").and_then(Value::as_u64),
                        verify: None,
                        label: filename,
                    });
                }
            }
        }
        let done = done + 1;
        if done == total || done % 10 == 0 {
            progress(state, done as u64, total as u64);
        }
    }
    download_many(state, screen, &jobs, cancel)?;
    Ok(jobs.len())
}

pub fn import_modpack(
    state: &Arc<AppState>,
    path: &str,
    version_id: Option<&str>,
    loader_key: Option<&str>,
    loader_version: Option<&str>,
    icon_url: Option<&str>,
    modpack: Option<Value>,
    options: Option<Value>,
) -> Result<Value, String> {
    let source_path = PathBuf::from(path.trim().trim_matches('"'));
    if !source_path.is_file() {
        return Ok(json!({"ok": false, "error": "The selected archive was not found."}));
    }
    let suffix = util::suffix_lower(&source_path);
    if suffix != ".mrpack" && suffix != ".zip" {
        return Ok(json!({"ok": false, "error": "Pick a .mrpack or .zip file."}));
    }
    let file = match fs::File::open(&source_path) {
        Ok(file) => file,
        Err(error) => {
            return Ok(json!({
                "ok": false,
                "error": format!("Could not open the archive: {error}"),
            }));
        }
    };
    let mut archive = match zip::ZipArchive::new(file) {
        Ok(archive) => archive,
        Err(error) => {
            return Ok(json!({
                "ok": false,
                "error": format!("Could not open the archive: {error}"),
            }));
        }
    };
    let names: HashSet<String> = archive
        .file_names()
        .map(|name| name.replace('\\', "/"))
        .collect();

    let mut index: Option<Value> = None;
    let mut manifest: Option<Value> = None;
    let mut prism_pack: Option<Value> = None;
    let mut prism_prefix = String::new();

    let mut prism_candidates: Vec<&String> = names
        .iter()
        .filter(|name| name.as_str() == "mmc-pack.json" || name.ends_with("/mmc-pack.json"))
        .collect();
    prism_candidates.sort_by_key(|name| (name.matches('/').count(), (*name).clone()));
    let prism_index = prism_candidates
        .first()
        .map(|name| (*name).clone())
        .unwrap_or_default();
    let read_archive_json = |archive: &mut zip::ZipArchive<fs::File>,
                             name: &str|
     -> Result<Value, String> {
        let mut member = archive.by_name(name).map_err(|error| error.to_string())?;
        let mut text = String::new();
        member
            .read_to_string(&mut text)
            .map_err(|error| error.to_string())?;
        serde_json::from_str::<Value>(&text).map_err(|error| error.to_string())
    };
    if !prism_index.is_empty() {
        prism_prefix = prism_index[..prism_index.len() - "mmc-pack.json".len()].to_string();
        match read_archive_json(&mut archive, &prism_index) {
            Ok(value) => prism_pack = Some(value),
            Err(error) => {
                return Ok(json!({
                    "ok": false,
                    "error": format!("The Prism pack is damaged: {error}"),
                }));
            }
        }
    } else if names.contains("modrinth.index.json") {
        match read_archive_json(&mut archive, "modrinth.index.json") {
            Ok(value) => index = Some(value),
            Err(error) => {
                return Ok(json!({
                    "ok": false,
                    "error": format!("The Modrinth pack is damaged: {error}"),
                }));
            }
        }
    } else if names.contains("manifest.json") {
        if let Ok(value) = read_archive_json(&mut archive, "manifest.json") {
            manifest = Some(value);
        }
    }
    drop(archive);

    let index = index.filter(Value::is_object);
    let manifest = manifest.filter(Value::is_object);
    let prism_pack = prism_pack.filter(Value::is_object);

    let mut pack_loader = String::new();
    let mut pack_loader_version = String::new();
    let mut base = String::new();
    let stem = source_path
        .file_stem()
        .map(|v| v.to_string_lossy().to_string())
        .unwrap_or_default();
    let mut name = stem.clone();

    let mut index_files: Option<Value> = None;
    let mut manifest_files: Option<Value> = None;
    let mut manifest_overrides = "overrides".to_string();

    if let Some(prism) = &prism_pack {
        if let Some(components) = prism.get("components").and_then(Value::as_array) {
            for component in components {
                if !component.is_object() {
                    continue;
                }
                let uid = val_str(component.get("uid")).to_lowercase();
                let mut component_version = val_str(component.get("version")).trim().to_string();
                if component_version.is_empty() {
                    component_version = val_str(component.get("cachedVersion")).trim().to_string();
                }
                if component_version.is_empty() {
                    component_version = val_str(component.get("instanceVersion")).trim().to_string();
                }
                match uid.as_str() {
                    "net.minecraft" => base = component_version,
                    "net.fabricmc.fabric-loader" => {
                        pack_loader = "fabric".into();
                        pack_loader_version = component_version;
                    }
                    "net.minecraftforge" => {
                        pack_loader = "forge".into();
                        pack_loader_version = component_version;
                    }
                    "net.neoforged.neoforge" => {
                        pack_loader = "neoforge".into();
                        pack_loader_version = component_version;
                    }
                    "org.quiltmc.quilt-loader" => {
                        pack_loader = "quilt".into();
                        pack_loader_version = component_version;
                    }
                    _ => {}
                }
            }
        }
        let config_name = format!("{prism_prefix}instance.cfg");
        if names.contains(&config_name) {
            if let Ok(file) = fs::File::open(&source_path) {
                if let Ok(mut archive) = zip::ZipArchive::new(file) {
                    if let Ok(mut member) = archive.by_name(&config_name) {
                        let mut text = String::new();
                        if member.read_to_string(&mut text).is_ok() {
                            for line in text.lines() {
                                if let Some(rest) = line.strip_prefix("name=") {
                                    let value = rest.trim();
                                    if !value.is_empty() {
                                        name = value.to_string();
                                        break;
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    } else if let Some(index_value) = &index {
        let dependencies = index_value.get("dependencies").cloned().unwrap_or(json!({}));
        base = val_str(dependencies.get("minecraft")).trim().to_string();
        let parsed = crate::modpacks::modpack_loader(&dependencies.to_string());
        pack_loader = parsed.0;
        pack_loader_version = parsed.1;
        let candidate = val_str(index_value.get("name"));
        if !candidate.is_empty() {
            name = candidate;
        }
        match index_value.get("files") {
            None | Some(Value::Null) => {}
            Some(Value::Array(files)) if files.len() <= 5000 => {
                index_files = Some(Value::Array(files.clone()));
            }
            Some(_) => {
                return Ok(json!({
                    "ok": false,
                    "error": "Modrinth pack has an invalid or excessive file list (maximum 5000).",
                }));
            }
        }
    } else if let Some(manifest_value) = &manifest {
        let minecraft = manifest_value.get("minecraft").cloned().unwrap_or(json!({}));
        base = val_str(minecraft.get("version")).trim().to_string();
        let parsed = crate::modpacks::curseforge_loader(&manifest_value.to_string());
        pack_loader = parsed.0;
        pack_loader_version = parsed.1;
        let candidate = val_str(manifest_value.get("name"));
        if !candidate.is_empty() {
            name = candidate;
        }
        let overrides = val_str(manifest_value.get("overrides"));
        manifest_overrides = if overrides.is_empty() {
            "overrides".to_string()
        } else {
            overrides
        };
        match manifest_value.get("files") {
            None | Some(Value::Null) => {}
            Some(Value::Array(files)) if files.len() <= 5000 => {
                manifest_files = Some(Value::Array(files.clone()));
            }
            Some(_) => {
                return Ok(json!({
                    "ok": false,
                    "error": "CurseForge pack has an invalid or excessive file list (maximum 5000).",
                }));
            }
        }
    } else {
        base = version_id.unwrap_or("").trim().to_string();
        pack_loader = loader_key.unwrap_or("").to_string();
        pack_loader_version = loader_version.unwrap_or("").to_string();
    }

    if base.is_empty() {
        return Ok(json!({
            "ok": false,
            "error": "This archive has no pack metadata — pick a Minecraft version on the New screen first, then import it again.",
        }));
    }
    if !pack_loader.is_empty() && loader_label(&pack_loader).is_empty() {
        return Ok(json!({
            "ok": false,
            "error": format!("Unknown mod loader in the pack: {pack_loader}"),
        }));
    }
    if !pack_loader.is_empty() && pack_loader_version.is_empty() {
        return Ok(json!({
            "ok": false,
            "error": "The pack does not name a loader build.",
        }));
    }
    let trimmed: String = name.trim().chars().take(48).collect();
    let name = if !trimmed.is_empty() {
        trimmed
    } else {
        let stem_trimmed: String = stem.chars().take(48).collect();
        if !stem_trimmed.is_empty() {
            stem_trimmed
        } else {
            "Modpack".to_string()
        }
    };
    let options = options.filter(Value::is_object);
    let selected: Option<HashSet<String>> = options
        .as_ref()
        .and_then(|value| value.get("files"))
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|item| item.as_str())
                .map(|item| item.replace('\\', "/"))
                .filter(|item| !item.is_empty())
                .collect()
        });
    let mut name = name;
    if let Some(custom) = options
        .as_ref()
        .and_then(|value| value.get("name"))
        .map(|value| val_str(Some(value)).trim().to_string())
    {
        if !custom.is_empty() {
            let trimmed: String = custom.chars().take(48).collect();
            if !trimmed.is_empty() {
                name = trimmed;
            }
        }
    }
    let icon_url = icon_url.unwrap_or("").to_string();

    let cancel = cancel_begin(state, "import");
    let screen = "import";
    busy_event(state, "import", true);
    status(state, screen, &format!("Importing \"{name}\"…"), false);
    screen_log(state, screen, &format!("Importing \"{name}\" from {}…", source_path.file_name().map(|v| v.to_string_lossy().to_string()).unwrap_or_default()));

    let mut created: Option<Value> = None;
    let default_ram = state.core.lock().unwrap().default_ram;
    let outcome: Result<Value, String> = (|| {
        crate::api::loaders::content_prepare_base(
            state,
            &base,
            screen,
            Some(cancel.as_ref()),
        )?;
        if cancel.load(Ordering::SeqCst) {
            return Err("Cancelled".to_string());
        }
        match crate::api::loaders::content_ensure_java(state, &base, Some(cancel.as_ref())) {
            Ok(()) => {}
            Err(error) if error == "Cancelled" => return Err("Cancelled".to_string()),
            Err(error) => screen_log(
                state,
                screen,
                &format!("WARNING: Java could not be prepared: {error}"),
            ),
        }

        let mut instance = create_instance(&name, &base, default_ram);
        let root = PathBuf::from(util::str_of(instance.get("_root")));
        {
            let defaults = state.core.lock().unwrap().default_game_options.clone();
            if let Some(value) = defaults {
                let normalized = crate::state::normalize_defaults(Some(&value));
                if let Some(map) = instance.as_object_mut() {
                    map.insert("game_defaults".into(), normalized);
                }
                crate::state::write_instance(&root, &instance);
            }
        }
        created = Some(instance.clone());
        let game_dir = instance_game_dir(&root);
        screen_log(
            state,
            screen,
            &format!(
                "Created profile \"{}\" — {}",
                val_str(instance.get("name")),
                root.to_string_lossy()
            ),
        );

        let mut icon_file = String::new();
        if !icon_url.is_empty() {
            icon_file = download_profile_icon(&root, &icon_url);
            if icon_file.is_empty() {
                screen_log(state, screen, "WARNING: the pack icon could not be downloaded.");
            } else {
                screen_log(state, screen, "Profile icon saved.");
            }
        }

        let mut version = base.clone();
        if !pack_loader.is_empty() {
            let label = loader_label(&pack_loader);
            status(
                state,
                screen,
                &format!("Installing {label} {pack_loader_version}…"),
                false,
            );
            let mc_text = config::minecraft_dir().to_string_lossy().to_string();
            let mut profile = crate::loaders::find_loader_profile(
                &pack_loader,
                &base,
                &pack_loader_version,
                &mc_text,
                config::OS_NAME,
                config::ARCH,
            );
            if !profile.is_empty() {
                screen_log(
                    state,
                    screen,
                    &format!("Reusing existing {label} profile {profile}"),
                );
            } else {
                profile = crate::api::loaders::content_install_loader(
                    state,
                    &pack_loader,
                    &base,
                    &pack_loader_version,
                    screen,
                    Some(cancel.as_ref()),
                )?;
            }
            if profile.is_empty() {
                return Err("installer finished, but no new profile appeared".to_string());
            }
            version = profile;
        }

        let mut downloaded = 0usize;
        if index.is_some() {
            status(state, screen, "Downloading modpack files…", false);
            downloaded = download_modpack_files(
                index_files.as_ref(),
                &game_dir,
                state,
                screen,
                Some(cancel.as_ref()),
                selected.as_ref(),
            )?;
        } else if manifest.is_some() && manifest_files.is_some() {
            status(state, screen, "Downloading CurseForge files…", false);
            downloaded = download_curseforge_manifest_files(
                manifest_files.as_ref(),
                &game_dir,
                state,
                screen,
                Some(cancel.as_ref()),
                selected.as_ref(),
            )?;
        }

        let mut extracted = 0usize;
        if index.is_some() {
            for prefix in ["overrides", "client-overrides"] {
                extracted += extract_zip(
                    &source_path,
                    &game_dir,
                    prefix,
                    state,
                    screen,
                    Some(cancel.as_ref()),
                    false,
                    selected.as_ref(),
                )?;
            }
        } else if manifest.is_some() {
            for prefix in [manifest_overrides.as_str(), "client-overrides"] {
                extracted += extract_zip(
                    &source_path,
                    &game_dir,
                    prefix,
                    state,
                    screen,
                    Some(cancel.as_ref()),
                    false,
                    selected.as_ref(),
                )?;
            }
        } else if prism_pack.is_some() {
            let prism_game_dir = format!("{prism_prefix}.minecraft");
            let marker = format!("{prism_game_dir}/");
            if names.iter().any(|name| name.starts_with(&marker)) {
                extracted += extract_zip(
                    &source_path,
                    &game_dir,
                    &prism_game_dir,
                    state,
                    screen,
                    Some(cancel.as_ref()),
                    false,
                    selected.as_ref(),
                )?;
            } else {
                extracted += extract_zip(
                    &source_path,
                    &game_dir,
                    &prism_prefix,
                    state,
                    screen,
                    Some(cancel.as_ref()),
                    true,
                    selected.as_ref(),
                )?;
            }
        } else {
            extracted += extract_zip(
                &source_path,
                &game_dir,
                "",
                state,
                screen,
                Some(cancel.as_ref()),
                true,
                selected.as_ref(),
            )?;
        }
        screen_log(
            state,
            screen,
            &format!("Modpack files: {downloaded} downloaded, {extracted} extracted."),
        );

        if let Some(map) = instance.as_object_mut() {
            map.insert("version".into(), json!(version));
            if !icon_file.is_empty() {
                map.insert("icon".into(), json!(icon_file));
            }
        }
        if let Some(modpack) = &modpack {
            if modpack.is_object() && util::truthy(modpack.get("project_id")) {
                if let Some(map) = instance.as_object_mut() {
                    map.insert("modpack".into(), modpack.clone());
                }
            }
        }
        crate::state::write_instance(&root, &instance);
        let slug = val_str(instance.get("_slug"));
        {
            let mut core = state.core.lock().unwrap();
            core.refresh_instances(Some(slug.clone()));
            core.save();
        }
        let mut payload = Map::new();
        payload.insert("select".into(), json!(slug));
        emit(state, "refresh", payload);
        let mut message = format!("Imported \"{}\" — Minecraft {base}", val_str(instance.get("name")));
        if !pack_loader.is_empty() {
            message.push_str(&format!(
                " with {} {}",
                loader_label(&pack_loader),
                pack_loader_version
            ));
        }
        if downloaded > 0 || extracted > 0 {
            message.push_str(&format!(
                " ({downloaded} file(s) downloaded, {extracted} extracted)"
            ));
        }
        message.push('.');
        status(state, screen, &message, false);
        screen_log(state, screen, &message);
        let mut result = Map::new();
        result.insert("ok".into(), json!(true));
        result.insert("message".into(), json!(message));
        result.insert("state".into(), super::profiles::state(state));
        Ok(Value::Object(result))
    })();

    let outcome = match outcome {
        Ok(value) => value,
        Err(error) if error == "Cancelled" => {
            if let Some(instance) = &created {
                let root = PathBuf::from(util::str_of(instance.get("_root")));
                let _ = fs::remove_dir_all(&root);
                let mut core = state.core.lock().unwrap();
                core.refresh_instances(Some(String::new()));
                core.save();
            }
            let message = "Import cancelled — the partial profile was removed.";
            status(state, screen, message, true);
            screen_log(state, screen, message);
            json!({"ok": false, "cancelled": true, "error": message})
        }
        Err(error) => {
            if let Some(instance) = &created {
                let root = PathBuf::from(util::str_of(instance.get("_root")));
                let _ = fs::remove_dir_all(&root);
                let mut core = state.core.lock().unwrap();
                core.refresh_instances(Some(String::new()));
                core.save();
            }
            let message = format!("Could not import the modpack: {error}");
            status(state, screen, &message, true);
            screen_log(state, screen, &format!("ERROR: {message}"));
            json!({"ok": false, "error": message})
        }
    };
    cancel_finish(state);
    busy_event(state, "import", false);
    progress(state, 0, 0);
    Ok(outcome)
}

fn modpack_install(state: &Arc<AppState>, project_id: &str, _slug: &str, source: &str) -> Value {
    let source = content_source(source);
    let project = project_id.to_string();
    let result: Result<Value, String> = (|| {
        let versions = content_versions(&source, &project, "", "", "modpack")?;
        if versions.is_empty() {
            return Ok(json!({
                "ok": false,
                "error": "No downloadable modpack versions found.",
            }));
        }
        let version = versions[0].clone();
        let Some(mut file) = primary_file(&version) else {
            return Ok(json!({
                "ok": false,
                "error": "This modpack has no downloadable file.",
            }));
        };
        if source != "curseforge" && !val_str(file.get("filename")).to_lowercase().ends_with(".mrpack") {
            if let Some(files) = version.get("files").and_then(Value::as_array) {
                if let Some(candidate) = files.iter().find(|item| {
                    val_str(item.get("filename"))
                        .to_lowercase()
                        .ends_with(".mrpack")
                }) {
                    file = candidate.clone();
                }
            }
        }
        let default_name = if source == "curseforge" {
            "modpack.zip"
        } else {
            "modpack.mrpack"
        };
        let raw_name = {
            let value = val_str(file.get("filename"));
            if value.is_empty() {
                default_name.to_string()
            } else {
                value
            }
        };
        let name = safe_filename(&raw_name);
        let mut icon_url = String::new();
        if source == "curseforge" {
            icon_url = curseforge_icon(&project);
        } else if let Ok(info) = modrinth_get(&format!("/project/{project}"), &[], 30) {
            if info.is_object() {
                icon_url = val_str(info.get("icon_url"));
            }
        }
        status(state, "mods", &format!("Downloading {name}…"), false);
        emit_busy(state, "modpack", true, &format!("Downloading {name}"));
        let tmp = std::env::temp_dir().join(format!(
            "launcher-pack-{}-{}",
            std::process::id(),
            now_nanos()
        ));
        fs::create_dir_all(&tmp).map_err(|error| error.to_string())?;
        let target = tmp.join(&name);
        let outcome = (|| -> Result<Value, String> {
            let url = val_str(file.get("url"));
            let size = file.get("size").and_then(Value::as_u64);
            crate::net::download_file(&url, &target, size, None, 180, |_, _| {})
                .map_err(|error| error.to_string())?;
            let mut meta = Map::new();
            meta.insert("source".into(), json!(source));
            meta.insert("project_id".into(), json!(project));
            meta.insert("version_id".into(), json!(val_str(version.get("id"))));
            meta.insert(
                "version_number".into(),
                json!(val_str(version.get("version_number"))),
            );
            let meta_name = {
                let value = val_str(version.get("name"));
                if value.is_empty() {
                    project.clone()
                } else {
                    value
                }
            };
            meta.insert("name".into(), json!(meta_name));
            meta.insert("icon_url".into(), json!(icon_url));
            import_modpack(
                state,
                &target.to_string_lossy(),
                None,
                None,
                None,
                Some(&icon_url),
                Some(Value::Object(meta)),
                None,
            )
        })();
        let _ = fs::remove_dir_all(&tmp);
        busy_event(state, "modpack", false);
        outcome
    })();
    match result {
        Ok(value) => {
            if !util::truthy(value.get("ok")) {
                busy_event(state, "modpack", false);
            }
            value
        }
        Err(error) => {
            busy_event(state, "modpack", false);
            let message = format!("Could not install the modpack: {error}");
            status(state, "mods", &message, true);
            json!({"ok": false, "error": message})
        }
    }
}

// -- public endpoints --------------------------------------------------------

pub fn content_install(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let kind = content_kind(&arg_str(args, 0));
    let project_id = arg_str(args, 1);
    let loader = arg_str(args, 2);
    let slug = arg_str(args, 3);
    let game_version = arg_str(args, 4);
    let source = arg_str(args, 5);
    let instance_slug = arg_str(args, 6);
    let title = arg_str(args, 7);
    let icon_url = arg_str(args, 8);
    let version_id = arg_str(args, 9);
    if kind == "mod" {
        return Ok(mods_install(
            state,
            &project_id,
            &loader,
            &slug,
            &game_version,
            &source,
            &instance_slug,
            &version_id,
        ));
    }
    if kind == "modpack" {
        return Ok(modpack_install(state, &project_id, &slug, &source));
    }
    Ok(pack_install(
        state,
        &kind,
        &project_id,
        &loader,
        &slug,
        &game_version,
        &source,
        &instance_slug,
        &title,
        &icon_url,
    ))
}

pub fn content_uninstall(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let kind = content_kind(&arg_str(args, 0));
    let project_id = arg_str(args, 1);
    let filename = arg_str(args, 2);
    let instance_slug = arg_str(args, 3);
    if kind == "mod" {
        return Ok(mods_uninstall(state, &project_id, &filename, &instance_slug));
    }
    if pack_dir_name(&kind).is_some() {
        return Ok(pack_uninstall(
            state,
            &kind,
            &project_id,
            &filename,
            &instance_slug,
        ));
    }
    Ok(json!({
        "ok": false,
        "error": "Modpacks are profiles — remove the profile instead.",
    }))
}

pub fn content_update(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let kind = content_kind(&arg_str(args, 0));
    let project_id = arg_str(args, 1);
    let loader = arg_str(args, 2);
    let slug = arg_str(args, 3);
    let game_version = arg_str(args, 4);
    let source = arg_str(args, 5);
    let instance_slug = arg_str(args, 6);
    if kind == "mod" {
        return Ok(mods_update(
            state,
            &project_id,
            &loader,
            &slug,
            &game_version,
            &source,
            &instance_slug,
        ));
    }
    if pack_dir_name(&kind).is_some() {
        return Ok(pack_update(
            state,
            &kind,
            &project_id,
            &loader,
            &slug,
            &game_version,
            &source,
            &instance_slug,
        ));
    }
    Ok(json!({"ok": false, "error": "Modpacks are installed as profiles."}))
}

pub fn pack_install_api(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let kind = arg_str(args, 0);
    let kind = if pack_dir_name(&kind).is_some() {
        kind
    } else {
        "mod".to_string()
    };
    let title = arg_str(args, 7);
    let icon_url = arg_str(args, 8);
    Ok(pack_install(
        state,
        &kind,
        &arg_str(args, 1),
        &arg_str(args, 2),
        &arg_str(args, 3),
        &arg_str(args, 4),
        &arg_str(args, 5),
        &arg_str(args, 6),
        &title,
        &icon_url,
    ))
}

pub fn pack_uninstall_api(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    Ok(pack_uninstall(
        state,
        &arg_str(args, 0),
        &arg_str(args, 1),
        &arg_str(args, 2),
        &arg_str(args, 3),
    ))
}

pub fn pack_update_api(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    Ok(pack_update(
        state,
        &arg_str(args, 0),
        &arg_str(args, 1),
        &arg_str(args, 2),
        &arg_str(args, 3),
        &arg_str(args, 4),
        &arg_str(args, 5),
        &arg_str(args, 6),
    ))
}

pub fn modpack_install_api(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    Ok(modpack_install(
        state,
        &arg_str(args, 0),
        &arg_str(args, 1),
        &arg_str(args, 2),
    ))
}

fn push_pack_file(
    files: &mut Vec<Value>,
    seen: &mut HashSet<String>,
    relative: &str,
    size: u64,
    source: &str,
    display: Option<&str>,
) {
    let normalized = relative.replace('\\', "/");
    let normalized = normalized.trim_start_matches('/').to_string();
    if normalized.is_empty() || normalized.ends_with('/') || seen.contains(&normalized) {
        return;
    }
    seen.insert(normalized.clone());
    let name = display
        .map(|value| value.to_string())
        .unwrap_or_else(|| {
            normalized
                .rsplit('/')
                .next()
                .unwrap_or(&normalized)
                .to_string()
        });
    let group = if normalized.starts_with("cf:") {
        "mods"
    } else {
        normalized.split_once('/').map(|(top, _)| top).unwrap_or("")
    };
    files.push(json!({
        "path": normalized,
        "name": name,
        "group": group,
        "size": size,
        "source": source,
    }));
}

fn scan_zip_plan(
    archive_path: &Path,
    prefix: &str,
    strip_top: bool,
) -> Result<Vec<(String, u64)>, String> {
    let prefix = prefix.trim_matches('/');
    let prefix = if prefix.is_empty() {
        String::new()
    } else {
        format!("{prefix}/")
    };
    let file = fs::File::open(archive_path).map_err(|error| error.to_string())?;
    let mut archive = zip::ZipArchive::new(file).map_err(|error| error.to_string())?;
    let total_members = archive.len();
    if total_members > MAX_ARCHIVE_ENTRIES {
        return Err(format!(
            "Modpack archive has too many entries ({total_members}); maximum allowed: {MAX_ARCHIVE_ENTRIES}."
        ));
    }
    let mut items: Vec<(String, u64)> = Vec::new();
    for index in 0..total_members {
        let info = archive
            .by_index(index)
            .map_err(|error| error.to_string())?;
        if info.is_dir() {
            continue;
        }
        if let Some(mode) = info.unix_mode() {
            if mode & 0o170000 == 0o120000 {
                continue;
            }
        }
        let raw_name = info.name().replace('\\', "/");
        let relative = if prefix.is_empty() {
            raw_name.clone()
        } else if let Some(rest) = raw_name.strip_prefix(&prefix) {
            rest.to_string()
        } else {
            continue;
        };
        if info.size() > MAX_EXTRACT_FILE_SIZE {
            continue;
        }
        items.push((relative, info.size()));
    }
    if items.is_empty() {
        return Ok(Vec::new());
    }
    let mut strip = String::new();
    if strip_top && prefix.is_empty() {
        let tops: HashSet<&str> = items
            .iter()
            .filter_map(|(relative, _)| relative.split('/').next())
            .collect();
        if tops.len() == 1 {
            let top = *tops.iter().next().unwrap();
            let inside = items
                .iter()
                .filter(|(relative, _)| relative.contains('/'))
                .count();
            let seconds: HashSet<&str> = items
                .iter()
                .filter_map(|(relative, _)| relative.split_once('/').map(|(_, rest)| rest))
                .filter_map(|rest| rest.split('/').next())
                .collect();
            let top_lower = top.to_lowercase();
            if inside == items.len()
                && !MODPACK_GAME_DIRS.contains(&top_lower.as_str())
                && seconds
                    .iter()
                    .any(|second| MODPACK_GAME_DIRS.contains(second))
            {
                strip = format!("{top}/");
            }
        }
    }
    if strip.is_empty() {
        return Ok(items);
    }
    Ok(items
        .into_iter()
        .filter_map(|(relative, size)| {
            relative
                .strip_prefix(&strip)
                .map(|rest| (rest.to_string(), size))
        })
        .collect())
}

pub fn scan_modpack(state: &Arc<AppState>, path: &str) -> Result<Value, String> {
    let _ = state;
    let source_path = PathBuf::from(path.trim().trim_matches('"'));
    if !source_path.is_file() {
        return Ok(json!({"ok": false, "error": "The selected archive was not found."}));
    }
    let suffix = util::suffix_lower(&source_path);
    if suffix != ".mrpack" && suffix != ".zip" {
        return Ok(json!({"ok": false, "error": "Pick a .mrpack or .zip file."}));
    }
    let file = match fs::File::open(&source_path) {
        Ok(file) => file,
        Err(error) => {
            return Ok(json!({
                "ok": false,
                "error": format!("Could not open the archive: {error}"),
            }));
        }
    };
    let mut archive = match zip::ZipArchive::new(file) {
        Ok(archive) => archive,
        Err(error) => {
            return Ok(json!({
                "ok": false,
                "error": format!("Could not open the archive: {error}"),
            }));
        }
    };
    let names: HashSet<String> = archive
        .file_names()
        .map(|name| name.replace('\\', "/"))
        .collect();
    let read_archive_json = |archive: &mut zip::ZipArchive<fs::File>,
                             name: &str|
     -> Result<Value, String> {
        let mut member = archive.by_name(name).map_err(|error| error.to_string())?;
        let mut text = String::new();
        member
            .read_to_string(&mut text)
            .map_err(|error| error.to_string())?;
        serde_json::from_str::<Value>(&text).map_err(|error| error.to_string())
    };

    let mut prism_pack: Option<Value> = None;
    let mut prism_prefix = String::new();
    let mut index: Option<Value> = None;
    let mut manifest: Option<Value> = None;

    let mut prism_candidates: Vec<&String> = names
        .iter()
        .filter(|name| name.as_str() == "mmc-pack.json" || name.ends_with("/mmc-pack.json"))
        .collect();
    prism_candidates.sort_by_key(|name| (name.matches('/').count(), (*name).clone()));
    let prism_index = prism_candidates
        .first()
        .map(|name| (*name).clone())
        .unwrap_or_default();
    if !prism_index.is_empty() {
        prism_prefix = prism_index[..prism_index.len() - "mmc-pack.json".len()].to_string();
        match read_archive_json(&mut archive, &prism_index) {
            Ok(value) => prism_pack = Some(value),
            Err(error) => {
                return Ok(json!({
                    "ok": false,
                    "error": format!("The Prism pack is damaged: {error}"),
                }));
            }
        }
    } else if names.contains("modrinth.index.json") {
        match read_archive_json(&mut archive, "modrinth.index.json") {
            Ok(value) => index = Some(value),
            Err(error) => {
                return Ok(json!({
                    "ok": false,
                    "error": format!("The Modrinth pack is damaged: {error}"),
                }));
            }
        }
    } else if names.contains("manifest.json") {
        if let Ok(value) = read_archive_json(&mut archive, "manifest.json") {
            manifest = Some(value);
        }
    }
    let prism_pack = prism_pack.filter(Value::is_object);
    let index = index.filter(Value::is_object);
    let manifest = manifest.filter(Value::is_object);

    let stem = source_path
        .file_stem()
        .map(|value| value.to_string_lossy().to_string())
        .unwrap_or_default();
    let mut pack_format = "zip".to_string();
    let mut name = stem.clone();
    let mut base = String::new();
    let mut pack_loader = String::new();
    let mut pack_loader_version = String::new();
    let mut files: Vec<Value> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    if let Some(prism) = &prism_pack {
        pack_format = "prism".to_string();
        if let Some(components) = prism.get("components").and_then(Value::as_array) {
            for component in components {
                if !component.is_object() {
                    continue;
                }
                let uid = val_str(component.get("uid")).to_lowercase();
                let mut component_version = val_str(component.get("version")).trim().to_string();
                if component_version.is_empty() {
                    component_version = val_str(component.get("cachedVersion")).trim().to_string();
                }
                if component_version.is_empty() {
                    component_version = val_str(component.get("instanceVersion")).trim().to_string();
                }
                match uid.as_str() {
                    "net.minecraft" => base = component_version,
                    "net.fabricmc.fabric-loader" => {
                        pack_loader = "fabric".into();
                        pack_loader_version = component_version;
                    }
                    "net.minecraftforge" => {
                        pack_loader = "forge".into();
                        pack_loader_version = component_version;
                    }
                    "net.neoforged.neoforge" => {
                        pack_loader = "neoforge".into();
                        pack_loader_version = component_version;
                    }
                    "org.quiltmc.quilt-loader" => {
                        pack_loader = "quilt".into();
                        pack_loader_version = component_version;
                    }
                    _ => {}
                }
            }
        }
        let config_name = format!("{prism_prefix}instance.cfg");
        if names.contains(&config_name) {
            if let Ok(mut member) = archive.by_name(&config_name) {
                let mut text = String::new();
                if member.read_to_string(&mut text).is_ok() {
                    for line in text.lines() {
                        if let Some(rest) = line.strip_prefix("name=") {
                            let value = rest.trim();
                            if !value.is_empty() {
                                name = value.to_string();
                                break;
                            }
                        }
                    }
                }
            }
        }
        let prism_game_dir = format!("{prism_prefix}.minecraft");
        let marker = format!("{prism_game_dir}/");
        let (prefix, strip) = if names.iter().any(|item| item.starts_with(&marker)) {
            (prism_game_dir, false)
        } else {
            (prism_prefix.clone(), true)
        };
        for (relative, size) in scan_zip_plan(&source_path, &prefix, strip)? {
            push_pack_file(&mut files, &mut seen, &relative, size, "bundle", None);
        }
    } else if let Some(index_value) = &index {
        pack_format = "modrinth".to_string();
        let dependencies = index_value.get("dependencies").cloned().unwrap_or(json!({}));
        base = val_str(dependencies.get("minecraft")).trim().to_string();
        let parsed = crate::modpacks::modpack_loader(&dependencies.to_string());
        pack_loader = parsed.0;
        pack_loader_version = parsed.1;
        let candidate = val_str(index_value.get("name"));
        if !candidate.is_empty() {
            name = candidate;
        }
        if let Some(Value::Array(items)) = index_value.get("files") {
            for item in items.iter().take(5000) {
                if !item.is_object() {
                    continue;
                }
                if let Some(env) = item.get("env") {
                    if val_str(env.get("client")).to_lowercase() == "unsupported" {
                        continue;
                    }
                }
                let downloads = item
                    .get("downloads")
                    .and_then(Value::as_array)
                    .map(|list| list.len())
                    .unwrap_or(0);
                if downloads == 0 {
                    continue;
                }
                let path_value = val_str(item.get("path"));
                let size = item.get("fileSize").and_then(Value::as_u64).unwrap_or(0);
                push_pack_file(&mut files, &mut seen, &path_value, size, "download", None);
            }
        }
        for prefix in ["overrides", "client-overrides"] {
            for (relative, size) in scan_zip_plan(&source_path, prefix, false)? {
                push_pack_file(&mut files, &mut seen, &relative, size, "bundle", None);
            }
        }
    } else if let Some(manifest_value) = &manifest {
        pack_format = "curseforge".to_string();
        let minecraft = manifest_value.get("minecraft").cloned().unwrap_or(json!({}));
        base = val_str(minecraft.get("version")).trim().to_string();
        let parsed = crate::modpacks::curseforge_loader(&manifest_value.to_string());
        pack_loader = parsed.0;
        pack_loader_version = parsed.1;
        let candidate = val_str(manifest_value.get("name"));
        if !candidate.is_empty() {
            name = candidate;
        }
        if let Some(Value::Array(items)) = manifest_value.get("files") {
            for item in items.iter().take(5000) {
                if !item.is_object() {
                    continue;
                }
                if item.get("required").map(|value| *value == Value::Bool(false)).unwrap_or(false) {
                    continue;
                }
                let project = val_str(item.get("projectID")).trim().to_string();
                let file_id = val_str(item.get("fileID")).trim().to_string();
                if project.is_empty() || file_id.is_empty() {
                    continue;
                }
                let key = format!("cf:{project}:{file_id}");
                let display = format!("CurseForge {project}/{file_id}");
                push_pack_file(
                    &mut files,
                    &mut seen,
                    &key,
                    0,
                    "download",
                    Some(&display),
                );
            }
        }
        let overrides = val_str(manifest_value.get("overrides"));
        let overrides = if overrides.is_empty() {
            "overrides".to_string()
        } else {
            overrides
        };
        for prefix in [overrides.as_str(), "client-overrides"] {
            for (relative, size) in scan_zip_plan(&source_path, prefix, false)? {
                push_pack_file(&mut files, &mut seen, &relative, size, "bundle", None);
            }
        }
    } else {
        for (relative, size) in scan_zip_plan(&source_path, "", true)? {
            push_pack_file(&mut files, &mut seen, &relative, size, "bundle", None);
        }
    }

    let trimmed: String = name.trim().chars().take(48).collect();
    let final_name = if !trimmed.is_empty() {
        trimmed
    } else {
        let fallback: String = stem.chars().take(48).collect();
        if fallback.is_empty() {
            "Modpack".to_string()
        } else {
            fallback
        }
    };
    Ok(json!({
        "ok": true,
        "format": pack_format,
        "name": final_name,
        "minecraft": base,
        "loader": pack_loader,
        "loader_version": pack_loader_version,
        "files": files,
    }))
}

pub fn scan_modpack_api(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    scan_modpack(state, &arg_str(args, 0))
}

pub fn import_modpack_api(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let path = arg_str(args, 0);
    let version_id = arg(args, 1).filter(|v| !v.is_null()).map(|v| util::str_of(Some(v)));
    let loader_key = arg(args, 2).filter(|v| !v.is_null()).map(|v| util::str_of(Some(v)));
    let loader_version = arg(args, 3).filter(|v| !v.is_null()).map(|v| util::str_of(Some(v)));
    let icon_url = arg(args, 4).filter(|v| !v.is_null()).map(|v| util::str_of(Some(v)));
    let modpack = arg(args, 5).filter(|v| v.is_object()).cloned();
    let options = arg(args, 6).filter(|v| v.is_object()).cloned();
    import_modpack(
        state,
        &path,
        version_id.as_deref(),
        loader_key.as_deref(),
        loader_version.as_deref(),
        icon_url.as_deref(),
        modpack,
        options,
    )
}

pub fn dispatch(
    state: &Arc<AppState>,
    method: &str,
    args: &[Value],
) -> Option<Result<Value, String>> {
    match method {
        "content_search" => Some(content_search(state, args)),
        "content_status" => Some(content_status(state, args)),
        "content_details" => Some(content_details(state, args)),
        "content_open_url" => Some(content_open_url(state, args)),
        "content_install" => Some(content_install(state, args)),
        "content_uninstall" => Some(content_uninstall(state, args)),
        "content_update" => Some(content_update(state, args)),
        "pack_install" => Some(pack_install_api(state, args)),
        "pack_uninstall" => Some(pack_uninstall_api(state, args)),
        "pack_update" => Some(pack_update_api(state, args)),
        "modpack_install" => Some(modpack_install_api(state, args)),
        "import_modpack" => Some(import_modpack_api(state, args)),
        "scan_modpack" => Some(scan_modpack_api(state, args)),
        _ => None,
    }
}

#[allow(dead_code)]
fn _keep_helpers(_state: &Arc<AppState>, _args: &[Value]) {
    let _ = arg_bool(&[], 0);
    let _ = CF_API;
    let _ = screen_log;
}
