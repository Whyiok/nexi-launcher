//! Mod install / update / uninstall / conflict actions.
//!
//! Port of ``ModsApi`` in ``nexi/api/mods.py``. The Modrinth and keyless
//! CurseForge (CFWidget) helpers mirror the ones used by ``content.rs``.

use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{json, Map, Value};

use super::{arg, arg_str, busy_event, emit, status};
use super::vcs;
use crate::config;
use crate::state::AppState;
use crate::util;

// -- constants ---------------------------------------------------------------

const CF_WIDGET: &str = "https://api.cfwidget.com";
const CF_WIDGET_CATEGORIES: [(&str, &str); 4] = [
    ("mod", "mc-mods"),
    ("resourcepack", "texture-packs"),
    ("shader", "shaders"),
    ("modpack", "modpacks"),
];

const IGNORED_CONFLICTS_FILE: &str = "ignored_conflicts.json";
const IGNORED_CONFLICTS_DIR: &str = "conflict-ignores";
const MODRINTH_CACHE_FILE: &str = "modrinth_cache.json";

/// Dependency ids that every profile already satisfies.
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

const LOADER_LABELS: [(&str, &str); 4] = [
    ("fabric", "Fabric"),
    ("quilt", "Quilt"),
    ("forge", "Forge"),
    ("neoforge", "NeoForge"),
];

// -- tiny helpers ------------------------------------------------------------

fn val_str(value: Option<&Value>) -> String {
    util::str_of(value)
}

fn truthy_str(value: Option<&Value>) -> String {
    if util::truthy(value) {
        util::str_of(value)
    } else {
        String::new()
    }
}

fn json_object(value: &Value) -> Map<String, Value> {
    value.as_object().cloned().unwrap_or_default()
}

fn array_of(value: Option<&Value>) -> Vec<Value> {
    value.and_then(Value::as_array).cloned().unwrap_or_default()
}

fn strings_of(value: Option<&Value>) -> Vec<String> {
    array_of(value)
        .iter()
        .map(|item| util::str_of(Some(item)))
        .collect()
}

fn nonempty_strings(value: Option<&Value>) -> Vec<String> {
    array_of(value)
        .iter()
        .map(|item| util::str_of(Some(item)))
        .filter(|text| !text.trim().is_empty())
        .collect()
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

fn safe_filename(name: &str) -> String {
    crate::text_utils::safe_filename(name)
}

fn fname(path: &Path) -> String {
    path.file_name()
        .map(|value| value.to_string_lossy().to_string())
        .unwrap_or_default()
}

fn instance_game_dir(root: &Path) -> PathBuf {
    root.join("minecraft")
}

fn instance_mods_dir(root: &Path) -> PathBuf {
    instance_game_dir(root).join("mods")
}

fn resolve_mod_file(mods_dir: &Path, filename: &str) -> Option<PathBuf> {
    let found = crate::instances::resolve_mod_file(&mods_dir.to_string_lossy(), filename);
    if found.is_empty() {
        None
    } else {
        Some(PathBuf::from(found))
    }
}

fn read_mods_state(root: &Path) -> Map<String, Value> {
    match util::read_json(&root.join("installed_mods.json")) {
        Some(Value::Object(map)) => map,
        _ => Map::new(),
    }
}

fn write_mods_state(root: &Path, data: &Map<String, Value>) {
    let _ = util::write_json(&root.join("installed_mods.json"), &Value::Object(data.clone()));
}

fn mods_state_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

/// Merge freshly installed entries into `installed_mods.json` under a lock.
/// Parallel downloads finish in any order, so a plain read-modify-write from
/// each worker would drop the other workers' entries.
fn merge_mods_state(root: &Path, entries: Map<String, Value>) {
    if entries.is_empty() {
        return;
    }
    let _guard = mods_state_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut state_map = read_mods_state(root);
    for (project, value) in entries {
        state_map.insert(project, value);
    }
    write_mods_state(root, &state_map);
}

fn read_modrinth_cache(root: &Path) -> Map<String, Value> {
    let mut data = match util::read_json(&root.join(MODRINTH_CACHE_FILE)) {
        Some(Value::Object(map)) => map,
        _ => Map::new(),
    };
    for key in ["projects", "files", "jars"] {
        if !data.get(key).map(Value::is_object).unwrap_or(false) {
            data.insert(key.to_string(), Value::Object(Map::new()));
        }
    }
    data
}

fn write_modrinth_cache(root: &Path, data: &Map<String, Value>) {
    if let Ok(text) = serde_json::to_string(&Value::Object(data.clone())) {
        let _ = util::atomic_write(&root.join(MODRINTH_CACHE_FILE), &text);
    }
}

fn installed_mod_entry(root: &Path, project_id: &str, slug: &str) -> Option<Value> {
    let text = crate::instances::installed_mod_entry(&root.to_string_lossy(), project_id, slug);
    match serde_json::from_str::<Value>(&text) {
        Ok(Value::Object(map)) if !map.is_empty() => Some(Value::Object(map)),
        _ => None,
    }
}

fn mod_state_entry(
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

fn instance_contents(root: &Path) -> Result<Value, String> {
    let raw = crate::instances::instance_contents(&root.to_string_lossy());
    serde_json::from_str(&raw).map_err(|error| error.to_string())
}

fn contents_mods(root: &Path) -> Vec<Value> {
    match instance_contents(root) {
        Ok(value) => array_of(value.get("mods")),
        Err(_) => Vec::new(),
    }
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

fn mod_source(source: &str) -> String {
    if source.trim().to_lowercase() == "curseforge" {
        "curseforge".to_string()
    } else {
        "modrinth".to_string()
    }
}

fn catalogue_id(project: &str) -> bool {
    let value = project.trim();
    !value.is_empty() && !value.to_lowercase().starts_with("file:")
}

fn base_mod_name(filename: &str) -> String {
    let lowered = filename.to_lowercase();
    if lowered.ends_with(".disabled") && filename.len() >= ".disabled".len() {
        filename[..filename.len() - ".disabled".len()].to_string()
    } else {
        filename.to_string()
    }
}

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

fn loader_label_or(key: &str) -> String {
    LOADER_LABELS
        .iter()
        .find(|(name, _)| *name == key)
        .map(|(_, label)| label.to_string())
        .unwrap_or_else(|| key.to_string())
}

fn mod_version_key(version: &str) -> Vec<u64> {
    version
        .split(|c: char| !c.is_ascii_digit())
        .filter(|part| !part.is_empty())
        .filter_map(|part| part.parse::<u64>().ok())
        .collect()
}

// -- Modrinth ----------------------------------------------------------------

fn modrinth_get(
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

fn search_modrinth(
    query: &str,
    game_version: &str,
    loader: &str,
) -> Result<(Vec<Value>, i64), String> {
    let mut facets: Vec<Vec<String>> = vec![vec!["project_type:mod".to_string()]];
    if !game_version.is_empty() {
        facets.push(vec![format!("versions:{game_version}")]);
    }
    if !loader.is_empty() && loader != "any" {
        facets.push(vec![format!("categories:{loader}")]);
    }
    let params: Vec<(&str, String)> = vec![
        ("query", query.to_string()),
        ("limit", "30".to_string()),
        ("index", "relevance".to_string()),
        ("facets", json!(facets).to_string()),
    ];
    let data = modrinth_get("/search", &params, 45)?;
    let hits = data
        .get("hits")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let total = int_of(data.get("total_hits"), 0);
    Ok((hits, total))
}

fn mod_versions(project_id: &str, game_version: &str, loader: &str) -> Result<Vec<Value>, String> {
    let mut params: Vec<(&str, String)> = Vec::new();
    if !game_version.is_empty() {
        params.push(("game_versions", json!([game_version]).to_string()));
    }
    if !loader.is_empty() && loader != "any" {
        params.push(("loaders", json!([loader]).to_string()));
    }
    let path = format!("/project/{project_id}/version");
    let data = modrinth_get(&path, &params, 45)?;
    let items = data.as_array().cloned().unwrap_or_default();
    let sorted = crate::misc::mod_versions_sort(&Value::Array(items).to_string());
    serde_json::from_str::<Vec<Value>>(&sorted).map_err(|error| error.to_string())
}

fn primary_file(version: &Value) -> Option<Value> {
    let text = crate::misc::modrinth_primary_file(&version.to_string());
    if text == "None" {
        None
    } else {
        serde_json::from_str(&text).ok()
    }
}

fn required_dependencies(version: &Value) -> Vec<Value> {
    let text = crate::misc::modrinth_required_dependencies(&version.to_string());
    serde_json::from_str::<Vec<Value>>(&text).unwrap_or_default()
}

fn resolve_dependency(dep: &Value, game: &str, loader: &str) -> Option<Value> {
    if let Some(version_id) = dep.get("version_id").and_then(Value::as_str) {
        if !version_id.is_empty() {
            return modrinth_get(&format!("/version/{version_id}"), &[], 45).ok();
        }
    }
    let project_id = val_str(dep.get("project_id"));
    if project_id.is_empty() {
        return None;
    }
    let versions = mod_versions(&project_id, game, loader).ok()?;
    versions.into_iter().next()
}

fn normalize_id(value: &str) -> String {
    value
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .collect()
}

/// Best-effort Modrinth project for a mod id declared inside a jar.
fn resolve_modrinth_project(mod_id: &str, game: &str, loader: &str) -> Option<Value> {
    let candidate = mod_id.trim().to_string();
    if candidate.is_empty() {
        return None;
    }
    if let Ok(project) = modrinth_get(&format!("/project/{candidate}"), &[], 45) {
        if project.is_object() && util::truthy(project.get("id")) {
            let slug = truthy_str(project.get("slug"));
            let title = truthy_str(project.get("title"));
            return Some(json!({
                "id": util::str_of(project.get("id")),
                "slug": if slug.is_empty() { candidate.clone() } else { slug },
                "title": if title.is_empty() { candidate.clone() } else { title },
            }));
        }
    }
    let hits = search_modrinth(&candidate, game, loader).ok()?.0;
    let wanted = normalize_id(&candidate);
    if wanted.is_empty() {
        return None;
    }
    let found = |hit: &Value| -> Value {
        let title = truthy_str(hit.get("title"));
        json!({
            "id": val_str(hit.get("project_id")),
            "slug": val_str(hit.get("slug")),
            "title": if title.is_empty() { candidate.clone() } else { title },
        })
    };
    for hit in &hits {
        if normalize_id(&val_str(hit.get("slug"))) == wanted {
            return Some(found(hit));
        }
    }
    for hit in &hits {
        let title = normalize_id(&val_str(hit.get("title")));
        if title.contains(&wanted) {
            return Some(found(hit));
        }
    }
    None
}

// -- CurseForge (keyless CFWidget mirror) ------------------------------------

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
        let after_scheme = with_scheme
            .split_once("://")
            .map(|(_, rest)| rest)
            .unwrap_or(&with_scheme);
        let path_part = after_scheme
            .split(|c| c == '?' || c == '#')
            .next()
            .unwrap_or("")
            .split_once('/')
            .map(|(_, rest)| rest)
            .unwrap_or("");
        let mut segments: Vec<&str> = path_part
            .split('/')
            .filter(|part| !part.is_empty())
            .collect();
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
    if !game_version.is_empty() && !versions.contains(&game_version.trim().to_lowercase()) {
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
        if raw.is_empty() {
            "release".to_string()
        } else {
            raw.to_lowercase()
        }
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

fn curseforge_versions(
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

fn resolve_manifest_file(project_id: &str, file_id: &str) -> Result<Option<Value>, String> {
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

// -- versions per profile ----------------------------------------------------

fn content_versions(
    source: &str,
    project: &str,
    game: &str,
    loader: &str,
) -> Result<Vec<Value>, String> {
    if source == "curseforge" {
        curseforge_versions(project, game, loader, "mod")
    } else {
        mod_versions(project, game, loader)
    }
}

/// Compatible versions, with a safe fallback for universal jars.
fn versions_for_profile(
    source: &str,
    project: &str,
    game: &str,
    loader: &str,
) -> Result<Vec<Value>, String> {
    let versions = content_versions(source, project, game, loader)?;
    if !versions.is_empty() || source != "modrinth" {
        return Ok(versions);
    }
    let family = loader_family(loader);
    if family.is_empty() || family == "any" {
        return Ok(versions);
    }
    let broad = match content_versions(source, project, game, "any") {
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

/// Primary downloadable file of one mod version, or None.
fn mod_file_for(source: &str, project: &str, version: &Value) -> Result<Option<Value>, String> {
    if source == "curseforge" {
        let version_id = val_str(version.get("id"));
        if version_id.is_empty() {
            return Ok(None);
        }
        let Some(resolved) = resolve_manifest_file(project, &version_id)? else {
            return Ok(None);
        };
        return Ok(Some(json!({
            "url": resolved.get("url").cloned().unwrap_or(Value::Null),
            "filename": resolved.get("filename").cloned().unwrap_or(Value::Null),
            "size": int_of(resolved.get("filesize"), 0),
        })));
    }
    Ok(primary_file(version))
}

/// Give a hand-moved or shared-build jar a real catalogue identity.
fn ensure_entry_project(
    root: &Path,
    project: &str,
    entry: &Map<String, Value>,
    game: &str,
    loader: &str,
    mods: Option<&[Value]>,
) -> (String, Map<String, Value>) {
    let project = project.to_string();
    let entry = entry.clone();
    if catalogue_id(&project) {
        return (project, entry);
    }
    let filename = val_str(entry.get("filename"));
    let base = base_mod_name(&filename);
    if base.is_empty() {
        return (project, entry);
    }
    let owned_mods: Vec<Value>;
    let mods_slice: &[Value] = match mods {
        Some(list) => list,
        None => {
            owned_mods = contents_mods(root);
            &owned_mods
        }
    };
    let Some(modv) = mods_slice
        .iter()
        .find(|item| base_mod_name(&val_str(item.get("filename"))) == base)
    else {
        return (project, entry);
    };
    let mod_id = val_str(modv.get("mod_id")).trim().to_string();
    if mod_id.is_empty() {
        return (project, entry);
    }
    let Some(found) = resolve_modrinth_project(&mod_id, game, loader) else {
        return (project, entry);
    };
    let pid = val_str(found.get("id"));
    if pid.is_empty() || pid == project {
        return (project, entry);
    }
    let mut record = entry.clone();
    record.insert("filename".into(), json!(base));
    record.insert("project_id".into(), json!(pid));
    let slug = {
        let found_slug = truthy_str(found.get("slug"));
        if found_slug.is_empty() {
            val_str(entry.get("slug"))
        } else {
            found_slug
        }
    };
    record.insert("slug".into(), json!(slug));
    let title = {
        let found_title = truthy_str(found.get("title"));
        if !found_title.is_empty() {
            found_title
        } else {
            let entry_title = truthy_str(entry.get("title"));
            if !entry_title.is_empty() {
                entry_title
            } else {
                val_str(modv.get("title"))
            }
        }
    };
    record.insert("title".into(), json!(title));
    record.insert("source".into(), json!("modrinth"));
    let version_number = {
        let existing = truthy_str(entry.get("version_number"));
        if existing.is_empty() {
            val_str(modv.get("version"))
        } else {
            existing
        }
    };
    record.insert("version_id".into(), json!(""));
    record.insert("version_number".into(), json!(version_number));
    let mut state = read_mods_state(root);
    if !project.is_empty() {
        state.remove(&project);
    }
    state.insert(pid.clone(), Value::Object(record.clone()));
    write_mods_state(root, &state);
    (pid, record)
}

// -- ignored conflicts store (launcher data dir) -----------------------------

fn ignored_conflicts_path(root: &Path) -> PathBuf {
    let name = root
        .file_name()
        .map(|value| value.to_string_lossy().to_string())
        .unwrap_or_default();
    config::data_dir()
        .join(IGNORED_CONFLICTS_DIR)
        .join(format!("{name}.json"))
}

fn read_ignored_list(path: &Path) -> Vec<String> {
    let Some(Value::Object(data)) = util::read_json(path) else {
        return Vec::new();
    };
    let Some(Value::Array(items)) = data.get("ignored") else {
        return Vec::new();
    };
    let mut seen: HashSet<String> = HashSet::new();
    for item in items {
        let text = util::str_of(Some(item)).trim().to_string();
        if !text.is_empty() {
            seen.insert(text);
        }
    }
    let mut list: Vec<String> = seen.into_iter().collect();
    list.sort();
    list
}

fn write_ignored_conflicts(root: &Path, ids: &HashSet<String>) -> Result<(), String> {
    let mut list: Vec<String> = ids
        .iter()
        .map(|item| item.trim().to_string())
        .filter(|item| !item.is_empty())
        .collect();
    list.sort();
    list.dedup();
    let payload = json!({"ignored": list});
    let path = ignored_conflicts_path(root);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let text = serde_json::to_string_pretty(&payload).map_err(|error| error.to_string())?;
    if !util::atomic_write(&path, &text) {
        return Err("could not write the file".to_string());
    }
    let _ = fs::remove_file(root.join(IGNORED_CONFLICTS_FILE));
    Ok(())
}

fn read_ignored_conflicts(root: &Path) -> HashSet<String> {
    let path = ignored_conflicts_path(root);
    let legacy = root.join(IGNORED_CONFLICTS_FILE);
    if legacy.is_file() {
        if !path.is_file() {
            let ids: HashSet<String> = read_ignored_list(&legacy).into_iter().collect();
            let _ = write_ignored_conflicts(root, &ids);
        }
        let _ = fs::remove_file(&legacy);
    }
    read_ignored_list(&path).into_iter().collect()
}

// -- endpoints: search / install / status / uninstall / update ---------------

fn mods_search(state: &Arc<AppState>, args: &[Value]) -> Value {
    let query = arg_str(args, 0);
    let (instance, game, _detected) = instance_game(state, "");
    if instance.is_none() {
        return json!({"hits": [], "error": "No profile selected."});
    }
    let raw_loader = arg_str(args, 1);
    let loader = if raw_loader.is_empty() {
        "any".to_string()
    } else {
        raw_loader
    };
    let (hits, total) = match search_modrinth(&query, &game, &loader) {
        Ok(value) => value,
        Err(exc) => {
            return json!({
                "hits": [],
                "game": game,
                "loader": loader,
                "total": 0,
                "error": format!("Search failed: {exc}"),
            });
        }
    };
    let rows: Vec<Value> = hits
        .iter()
        .map(|hit| {
            let title = {
                let value = val_str(hit.get("title"));
                if value.is_empty() {
                    "mod".to_string()
                } else {
                    value
                }
            };
            json!({
                "project_id": val_str(hit.get("project_id")),
                "slug": val_str(hit.get("slug")),
                "title": title,
                "downloads": int_of(hit.get("downloads"), 0),
                "author": truthy_str(hit.get("author")),
                "description": val_str(hit.get("description")),
                "icon_url": truthy_str(hit.get("icon_url")),
            })
        })
        .collect();
    json!({
        "hits": rows,
        "game": game,
        "loader": loader,
        "total": total,
        "error": "",
    })
}

fn mods_install_value(
    state: &Arc<AppState>,
    project_id: &str,
    loader: &str,
    slug: &str,
    game_version: &str,
    source: &str,
    instance_slug: &str,
) -> Value {
    let source = mod_source(source);
    let (instance, profile_game, detected) = instance_game(state, instance_slug);
    let Some(instance) = instance else {
        return json!({"ok": false, "error": "No profile selected."});
    };
    if detected == "any" {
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
        let mut new_entries: Map<String, Value> = Map::new();
        let mut pending: VecDeque<Value> = VecDeque::new();
        pending.push_back(versions[0].clone());
        let mut handled: HashSet<String> = HashSet::new();
        let mut installed: Vec<String> = Vec::new();
        vcs::auto_backup_quiet(
            &root,
            "mods_install",
            &format!("installing {project_id}"),
            json!({
                "project_id": project_id,
                "slug": slug,
                "source": source,
                "version_id": val_str(versions[0].get("id")),
            }),
        );
        let _pause = vcs::pause_auto_backup();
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
            let target_name = fname(&target);
            match resolve_mod_file(&mods_dir, &target_name) {
                Some(existing) => {
                    let existing_name = fname(&existing);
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
            new_entries.insert(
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
        merge_mods_state(&root, new_entries);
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

fn mods_install(state: &Arc<AppState>, args: &[Value]) -> Value {
    mods_install_value(
        state,
        &arg_str(args, 0),
        &arg_str(args, 1),
        &arg_str(args, 2),
        &arg_str(args, 3),
        &arg_str(args, 4),
        &arg_str(args, 5),
    )
}

fn mods_status(state: &Arc<AppState>, args: &[Value]) -> Value {
    let (instance, _game, _loader) = instance_game(state, "");
    let Some(instance) = instance else {
        return json!({"installed": false});
    };
    let root = PathBuf::from(util::str_of(instance.get("_root")));
    let project_id = arg_str(args, 0);
    let slug = arg_str(args, 1);
    let entry = installed_mod_entry(&root, &project_id, &slug);
    let installed = entry.is_some();
    let entry_value = entry.unwrap_or_else(|| json!({}));
    json!({
        "installed": installed,
        "filename": val_str(entry_value.get("filename")),
        "version_id": val_str(entry_value.get("version_id")),
        "version_number": val_str(entry_value.get("version_number")),
    })
}

fn mods_uninstall_value(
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
        busy_event(state, "mods", false);
        return json!({
            "ok": false,
            "error": "This mod is not installed in this profile.",
        });
    };
    let target_file_name = fname(&target);
    vcs::auto_backup_quiet(
        &root,
        "mods_uninstall",
        &format!("removing {target_file_name}"),
        json!({
            "project_id": project_id,
            "filename": target_file_name,
        }),
    );
    let _pause = vcs::pause_auto_backup();
    if let Err(error) = fs::remove_file(&target) {
        let message = format!("Could not delete {target_file_name}: {error}");
        status(state, "mods", &message, true);
        busy_event(state, "mods", false);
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
    busy_event(state, "mods", false);
    json!({"ok": true, "message": message})
}

fn mods_uninstall(state: &Arc<AppState>, args: &[Value]) -> Value {
    mods_uninstall_value(
        state,
        &arg_str(args, 0),
        &arg_str(args, 1),
        &arg_str(args, 2),
    )
}

fn mods_update_value(
    state: &Arc<AppState>,
    project_id: &str,
    loader: &str,
    slug: &str,
    game_version: &str,
    source: &str,
    instance_slug: &str,
) -> Value {
    let source = mod_source(source);
    let (instance, profile_game, detected) = instance_game(state, instance_slug);
    let Some(instance) = instance else {
        return json!({"ok": false, "error": "No profile selected."});
    };
    if detected == "any" {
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
    let where_text = if game.is_empty() {
        "this version".to_string()
    } else {
        format!("Minecraft {game}")
    };
    busy_event(state, "mods", true);
    let result: Result<Value, String> = (|| {
        let Some(entry_value) = installed_mod_entry(&root, project_id, slug) else {
            return Ok(json!({
                "ok": false,
                "error": "This mod is not installed in this profile.",
            }));
        };
        let entry_map = json_object(&entry_value);
        let (project, entry) =
            ensure_entry_project(&root, project_id, &entry_map, &game, &loader, None);
        let name = {
            let title = truthy_str(entry.get("title"));
            if title.is_empty() {
                "This mod".to_string()
            } else {
                title
            }
        };
        if util::truthy(entry.get("locked")) {
            return Ok(json!({
                "ok": false,
                "error": format!("{name} is locked to its current version. Unlock it to update."),
            }));
        }
        if !catalogue_id(&project) {
            return Ok(json!({
                "ok": false,
                "error": format!("{name} is not linked to Modrinth, so no update can be found for it."),
            }));
        }
        let entry_source = val_str(entry.get("source"));
        let source = mod_source(if entry_source.is_empty() {
            &source
        } else {
            &entry_source
        });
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
        let entry_filename = val_str(entry.get("filename"));
        let same = val_str(entry.get("version_id")) == val_str(latest.get("id"));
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
        let target_name = fname(&target);
        vcs::auto_backup_quiet(
            &root,
            "mods_update",
            &format!("updating {name}"),
            json!({
                "project_id": project,
                "source": source,
                "from_filename": entry_filename,
                "to_filename": target_name,
                "version_id": val_str(latest.get("id")),
            }),
        );
        let _pause = vcs::pause_auto_backup();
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
        let entry_slug = {
            let value = truthy_str(entry.get("slug"));
            if !slug.is_empty() {
                slug.to_string()
            } else {
                value
            }
        };
        let title = val_str(entry.get("title"));
        let mut updated_entry = Map::new();
        updated_entry.insert(
            project.clone(),
            mod_state_entry(&latest, &file, &project, &entry_slug, &title, &source, ""),
        );
        merge_mods_state(&root, updated_entry);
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

fn mods_update(state: &Arc<AppState>, args: &[Value]) -> Value {
    mods_update_value(
        state,
        &arg_str(args, 0),
        &arg_str(args, 1),
        &arg_str(args, 2),
        &arg_str(args, 3),
        &arg_str(args, 4),
        &arg_str(args, 5),
    )
}

// -- untracked jar linking & update checks -----------------------------------

fn link_untracked(
    root: &Path,
    mods: &[Value],
    game: &str,
    loader: &str,
    budget_seconds: f64,
) -> (Map<String, Value>, usize) {
    let mut state = read_mods_state(root);
    let mods_dir = instance_mods_dir(root);
    let cache = read_modrinth_cache(root);
    let mut files = match cache.get("files") {
        Some(Value::Object(map)) => map.clone(),
        _ => Map::new(),
    };
    let mut projects = match cache.get("projects") {
        Some(Value::Object(map)) => map.clone(),
        _ => Map::new(),
    };
    let mut changed = false;
    let mut cache_changed = false;
    let mut linked = 0usize;
    let mut taken: HashSet<String> = HashSet::new();
    for entry in state.values() {
        let Some(entry) = entry.as_object() else {
            continue;
        };
        let name = val_str(entry.get("filename"));
        if !name.is_empty() && resolve_mod_file(&mods_dir, &name).is_some() {
            taken.insert(name.to_lowercase());
        }
    }
    let deadline = Instant::now() + Duration::from_secs_f64(budget_seconds);
    for modv in mods {
        if util::truthy(modv.get("tracked")) {
            continue;
        }
        let filename = val_str(modv.get("filename"));
        let lowered = filename.to_lowercase();
        let base = if lowered.ends_with(".disabled") {
            base_mod_name(&filename)
        } else {
            filename.clone()
        };
        if base.is_empty() || taken.contains(&base.to_lowercase()) {
            continue;
        }
        let mut pid = truthy_str(modv.get("project_id"));
        if pid.is_empty() {
            pid = truthy_str(files.get(&filename));
        }
        if pid.is_empty() {
            pid = truthy_str(files.get(&base));
        }
        if pid.is_empty() && util::truthy(modv.get("mod_id")) && Instant::now() < deadline {
            let mod_id = val_str(modv.get("mod_id"));
            if let Some(project) = resolve_modrinth_project(&mod_id, game, loader) {
                let found_id = val_str(project.get("id"));
                if !found_id.is_empty() {
                    pid = found_id.clone();
                    if !projects.contains_key(&found_id) {
                        projects.insert(
                            found_id,
                            json!({
                                "title": val_str(project.get("title")),
                                "slug": val_str(project.get("slug")),
                                "icon_url": "",
                            }),
                        );
                    }
                    cache_changed = true;
                }
            }
        }
        if pid.is_empty() || state.contains_key(&pid) {
            continue;
        }
        let info = match projects.get(&pid) {
            Some(Value::Object(map)) => map.clone(),
            _ => Map::new(),
        };
        let slug = {
            let value = truthy_str(info.get("slug"));
            if value.is_empty() {
                val_str(modv.get("slug"))
            } else {
                value
            }
        };
        let title = {
            let value = truthy_str(info.get("title"));
            if value.is_empty() {
                val_str(modv.get("title"))
            } else {
                value
            }
        };
        state.insert(
            pid.clone(),
            mod_state_entry(
                &json!({
                    "id": "",
                    "version_number": val_str(modv.get("version")),
                    "name": val_str(modv.get("title")),
                }),
                &json!({"filename": base}),
                &pid,
                &slug,
                &title,
                "modrinth",
                "",
            ),
        );
        files.insert(filename, json!(pid));
        taken.insert(base.to_lowercase());
        changed = true;
        linked += 1;
        cache_changed = true;
    }
    if changed {
        write_mods_state(root, &state);
    }
    if cache_changed {
        let mut cache = cache;
        cache.insert("files".into(), Value::Object(files));
        cache.insert("projects".into(), Value::Object(projects));
        write_modrinth_cache(root, &cache);
    }
    (state, linked)
}

enum UpdateOutcome {
    Updated,
    Skipped,
    Failed(String),
}

fn mods_update_all(state: &Arc<AppState>, args: &[Value]) -> Value {
    let raw_loader = arg_str(args, 0);
    let instance_slug = arg_str(args, 1);
    let (instance, game, detected) = instance_game(state, &instance_slug);
    let Some(instance) = instance else {
        return json!({"ok": false, "error": "No profile selected."});
    };
    if detected == "any" {
        return json!({
            "ok": false,
            "error": "This profile has no mod loader — install Fabric, Forge or NeoForge first.",
        });
    }
    let loader = profile_loader(&raw_loader, &detected);
    let root = PathBuf::from(util::str_of(instance.get("_root")));
    busy_event(state, "mods", true);
    let outcome: Value = (|| {
        let mods_dir = instance_mods_dir(&root);
        let mods_list = contents_mods(&root);
        let (state_from_link, _linked) = link_untracked(&root, &mods_list, &game, &loader, 12.0);
        let snapshot: Vec<(String, Value)> = state_from_link
            .iter()
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect();
        for (project, entry) in snapshot {
            let Some(entry_map) = entry.as_object() else {
                continue;
            };
            if !util::truthy(entry_map.get("filename")) {
                continue;
            }
            ensure_entry_project(&root, &project, entry_map, &game, &loader, Some(&mods_list));
        }
        let mut state_map = read_mods_state(&root);
        let mut tracked: Vec<(String, Map<String, Value>)> = Vec::new();
        for (project, entry) in state_map.iter() {
            let Some(entry_map) = entry.as_object() else {
                continue;
            };
            let filename = val_str(entry_map.get("filename"));
            if filename.is_empty() {
                continue;
            }
            if resolve_mod_file(&mods_dir, &filename).is_some() {
                tracked.push((project.clone(), entry_map.clone()));
            }
        }
        if tracked.is_empty() {
            return json!({
                "ok": false,
                "error": "No tracked mods in this profile yet — install a mod first.",
            });
        }
        let mut updated: Vec<String> = Vec::new();
        let mut skipped: Vec<String> = Vec::new();
        let mut failed: Vec<String> = Vec::new();
        let mut locked: Vec<String> = Vec::new();
        let total = tracked.len();
        vcs::auto_backup_quiet(
            &root,
            "mods_update_all",
            "updating all mods",
            json!({"count": total}),
        );
        let _pause = vcs::pause_auto_backup();
        for (position, (project, entry)) in tracked.into_iter().enumerate() {
            let name = {
                let title = truthy_str(entry.get("title"));
                if title.is_empty() {
                    val_str(entry.get("filename"))
                } else {
                    title
                }
            };
            if util::truthy(entry.get("locked")) {
                locked.push(name);
                continue;
            }
            status(
                state,
                "mods",
                &format!("Checking {name} ({}/{total})…", position + 1),
                false,
            );
            let step: Result<UpdateOutcome, String> = (|| {
                if !catalogue_id(&project) {
                    return Ok(UpdateOutcome::Failed(format!(
                        "{name}: not linked to Modrinth"
                    )));
                }
                let source = mod_source(&val_str(entry.get("source")));
                let versions = versions_for_profile(&source, &project, &game, &loader)?;
                if versions.is_empty() {
                    return Ok(UpdateOutcome::Failed(format!(
                        "{name}: no compatible versions for this profile"
                    )));
                }
                let latest = &versions[0];
                let Some(file) = primary_file(latest) else {
                    return Ok(UpdateOutcome::Failed(format!("{name}: no downloadable file")));
                };
                let old_name = safe_filename(&val_str(entry.get("filename")));
                let same = val_str(entry.get("version_id")) == val_str(latest.get("id"));
                if same && resolve_mod_file(&mods_dir, &old_name).is_some() {
                    return Ok(UpdateOutcome::Skipped);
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
                let target_name = fname(&target);
                status(state, "mods", &format!("Downloading {target_name}…"), false);
                emit_busy(state, "mods", true, &format!("Downloading {target_name}"));
                fs::create_dir_all(&mods_dir).map_err(|error| error.to_string())?;
                let url = val_str(file.get("url"));
                let size = file.get("size").and_then(Value::as_u64);
                crate::net::download_file(&url, &target, size, None, 180, |_, _| {})
                    .map_err(|error| error.to_string())?;
                if !old_name.is_empty() && old_name != target_name {
                    if let Some(old_path) = resolve_mod_file(&mods_dir, &old_name) {
                        let _ = fs::remove_file(old_path);
                    }
                }
                state_map.insert(
                    project.clone(),
                    mod_state_entry(
                        latest,
                        &file,
                        &project,
                        &val_str(entry.get("slug")),
                        &val_str(entry.get("title")),
                        &source,
                        "",
                    ),
                );
                Ok(UpdateOutcome::Updated)
            })();
            match step {
                Ok(UpdateOutcome::Updated) => updated.push(name),
                Ok(UpdateOutcome::Skipped) => skipped.push(name),
                Ok(UpdateOutcome::Failed(message)) => failed.push(message),
                Err(exc) => failed.push(format!("{name}: {exc}")),
            }
        }
        merge_mods_state(&root, state_map);
        let mut parts: Vec<String> = vec![format!("Updated {} mod(s)", updated.len())];
        if !skipped.is_empty() {
            parts.push(format!("{} already up to date", skipped.len()));
        }
        if !locked.is_empty() {
            parts.push(format!("{} locked", locked.len()));
        }
        if !failed.is_empty() {
            parts.push(format!("{} failed", failed.len()));
        }
        let mut message = format!("{}.", parts.join(" — "));
        if !failed.is_empty() {
            message.push(' ');
            message.push_str(&failed[..failed.len().min(3)].join("; "));
        }
        status(state, "mods", &message, !failed.is_empty());
        json!({
            "ok": true,
            "message": message,
            "updated": updated.len(),
            "skipped": skipped.len(),
            "locked": locked.len(),
            "failed": failed.len(),
        })
    })();
    busy_event(state, "mods", false);
    outcome
}

fn mods_set_locked(state: &Arc<AppState>, args: &[Value]) -> Value {
    let project_id = arg_str(args, 0);
    let slug = arg_str(args, 1);
    let locked = util::truthy(args.get(2));
    let instance_slug = arg_str(args, 3);
    let (instance, game, detected) = instance_game(state, &instance_slug);
    let Some(instance) = instance else {
        return json!({"ok": false, "error": "No profile selected."});
    };
    let root = PathBuf::from(util::str_of(instance.get("_root")));
    let loader = profile_loader("", &detected);
    let Some(entry_value) = installed_mod_entry(&root, &project_id, &slug) else {
        return json!({
            "ok": false,
            "error": "This mod is not linked to Modrinth yet, so its updates cannot be locked.",
        });
    };
    let entry_map = json_object(&entry_value);
    let (project, entry) = ensure_entry_project(&root, &project_id, &entry_map, &game, &loader, None);
    let name = {
        let title = truthy_str(entry.get("title"));
        if title.is_empty() {
            "This mod".to_string()
        } else {
            title
        }
    };
    let mut updated = entry.clone();
    if locked {
        updated.insert("locked".into(), json!(true));
    } else {
        updated.remove("locked");
    }
    let mut entries = Map::new();
    entries.insert(project.clone(), Value::Object(updated));
    merge_mods_state(&root, entries);
    let message = if locked {
        format!("{name} is locked to its current version.")
    } else {
        format!("{name} can be updated again.")
    };
    status(state, "mods", &message, false);
    json!({"ok": true, "locked": locked, "message": message})
}

fn mods_check_updates(state: &Arc<AppState>, args: &[Value]) -> Value {
    let raw_loader = arg_str(args, 0);
    let instance_slug = arg_str(args, 1);
    let loader_arg = if raw_loader.is_empty() {
        "any".to_string()
    } else {
        raw_loader
    };
    let (instance, game, detected) = instance_game(state, &instance_slug);
    let Some(instance) = instance else {
        return json!({"ok": false, "error": "No profile selected.", "mods": []});
    };
    let root = PathBuf::from(util::str_of(instance.get("_root")));
    let mods_dir = instance_mods_dir(&root);
    let loader = profile_loader(&loader_arg, &detected);
    let mods_list = contents_mods(&root);
    let (mut state_map, mut linked) = link_untracked(&root, &mods_list, &game, &loader, 12.0);
    let snapshot: Vec<(String, Value)> = state_map
        .iter()
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect();
    for (project, entry) in snapshot {
        let Some(entry_map) = entry.as_object() else {
            continue;
        };
        if !util::truthy(entry_map.get("filename")) {
            continue;
        }
        let (pid, fixed) =
            ensure_entry_project(&root, &project, entry_map, &game, &loader, Some(&mods_list));
        if pid != project {
            linked += 1;
            state_map.remove(&project);
            state_map.insert(pid, Value::Object(fixed));
        }
    }
    let mut enabled_by_file: HashMap<String, bool> = HashMap::new();
    for modv in &mods_list {
        let key = base_mod_name(&val_str(modv.get("filename")));
        let enabled = !matches!(modv.get("enabled"), Some(Value::Bool(false)));
        enabled_by_file.insert(key, enabled);
    }
    let tracked: Vec<(String, Map<String, Value>)> = state_map
        .iter()
        .filter_map(|(project, entry)| {
            let entry_map = entry.as_object()?;
            let filename = val_str(entry_map.get("filename"));
            if filename.is_empty() {
                return None;
            }
            if resolve_mod_file(&mods_dir, &filename).is_none() {
                return None;
            }
            Some((project.clone(), entry_map.clone()))
        })
        .collect();
    let mut result: Vec<Value> = Vec::new();
    for (project, entry) in tracked {
        let name = {
            let title = truthy_str(entry.get("title"));
            if title.is_empty() {
                val_str(entry.get("filename"))
            } else {
                title
            }
        };
        let base = base_mod_name(&val_str(entry.get("filename")));
        let source = mod_source(&val_str(entry.get("source")));
        let installed_version = val_str(entry.get("version_number"));
        let installed_version_id = val_str(entry.get("version_id"));
        let enabled = enabled_by_file.get(&base).copied().unwrap_or(true);
        let mut row = json!({
            "filename": val_str(entry.get("filename")),
            "project_id": project,
            "title": name,
            "source": source,
            "slug": val_str(entry.get("slug")),
            "installed_version": installed_version,
            "installed_version_id": installed_version_id,
            "latest_version": "",
            "latest_version_id": "",
            "enabled": enabled,
            "update_available": false,
            "error": "",
        });
        if !catalogue_id(&project) {
            row["error"] = json!("This mod is not linked to a catalogue, so updates cannot be checked.");
            result.push(row);
            continue;
        }
        let check: Result<(), String> = (|| {
            let versions = versions_for_profile(&source, &project, &game, &loader)?;
            if versions.is_empty() {
                return Err("No compatible versions for this profile.".to_string());
            }
            let latest = &versions[0];
            let latest_id = val_str(latest.get("id"));
            let latest_file = primary_file(latest);
            let latest_name = base_mod_name(
                &latest_file
                    .as_ref()
                    .map(|file| val_str(file.get("filename")))
                    .unwrap_or_default(),
            );
            let installed_name = base.clone();
            row["latest_version_id"] = json!(latest_id);
            let mut latest_version = val_str(latest.get("version_number"));
            if latest_version.is_empty() {
                latest_version = val_str(latest.get("name"));
            }
            row["latest_version"] = json!(latest_version);
            let mut changed =
                !latest_id.is_empty() && !installed_version_id.is_empty() && latest_id != installed_version_id;
            if installed_version_id.is_empty() {
                let row_latest = val_str(row.get("latest_version"));
                let row_installed = val_str(row.get("installed_version"));
                changed = (!latest_name.is_empty() && latest_name != installed_name)
                    || (!row_latest.is_empty()
                        && !row_installed.is_empty()
                        && row_latest != row_installed);
            }
            row["update_available"] = json!(changed);
            Ok(())
        })();
        if let Err(exc) = check {
            row["error"] = json!(exc);
        }
        result.push(row);
    }
    let available = result
        .iter()
        .filter(|row| {
            util::truthy(row.get("update_available")) && util::truthy(row.get("enabled"))
        })
        .count();
    json!({
        "ok": true,
        "mods": result,
        "available": available,
        "linked": linked,
        "game": game,
        "loader": loader,
        "error": "",
    })
}

fn mods_versions_available(state: &Arc<AppState>, args: &[Value]) -> Value {
    let project_id = arg_str(args, 0);
    let raw_loader = arg_str(args, 1);
    let raw_source = arg_str(args, 2);
    let instance_slug = arg_str(args, 3);
    let filename = arg_str(args, 4);
    let include_all = !arg_str(args, 5).is_empty();
    let mut source = mod_source(&raw_source);
    let (instance, game, detected) = instance_game(state, &instance_slug);
    let Some(instance) = instance else {
        return json!({"ok": false, "error": "No profile selected.", "versions": []});
    };
    let loader = profile_loader(
        if raw_loader.is_empty() { "any" } else { &raw_loader },
        &detected,
    );
    let mut project = project_id;
    if !catalogue_id(&project) {
        if filename.is_empty() {
            return json!({
                "ok": false,
                "error": "This mod is not linked to a catalogue, so its versions cannot be listed.",
                "versions": [],
            });
        }
        let found = mods_find_source_value(state, &filename, &instance_slug);
        if !util::truthy(found.get("ok")) {
            let error = {
                let value = truthy_str(found.get("error"));
                if value.is_empty() {
                    "This mod is not linked to a catalogue.".to_string()
                } else {
                    value
                }
            };
            return json!({"ok": false, "error": error, "versions": []});
        }
        project = val_str(found.get("project_id"));
        let found_source = truthy_str(found.get("source"));
        source = mod_source(if found_source.is_empty() {
            &source
        } else {
            &found_source
        });
    }
    let root = PathBuf::from(util::str_of(instance.get("_root")));
    let entry = match read_mods_state(&root).get(&project) {
        Some(Value::Object(map)) => map.clone(),
        _ => Map::new(),
    };
    let (project, entry) = ensure_entry_project(&root, &project, &entry, &game, &loader, None);
    if project.is_empty() {
        return json!({
            "ok": false,
            "error": "This mod is not linked to a catalogue, so its versions cannot be listed.",
            "versions": [],
        });
    }
    let current_id = val_str(entry.get("version_id"));
    let current_name = base_mod_name(&val_str(entry.get("filename")));
    let versions = match versions_for_profile(&source, &project, &game, &loader) {
        Ok(value) => value,
        Err(exc) => {
            return json!({
                "ok": false,
                "error": exc,
                "versions": [],
                "game": game,
                "loader": loader,
            });
        }
    };
    let compatible_ids: HashSet<String> = versions
        .iter()
        .map(|version| val_str(version.get("id")))
        .filter(|id| !id.is_empty())
        .collect();
    // The install picker asks for the full catalogue list too, so it can offer
    // a "Show incompatible" toggle without a second request.
    let listed: Vec<Value> = if include_all {
        let fetched = if source == "curseforge" {
            curseforge_versions(&project, "", "", "mod")
        } else {
            mod_versions(&project, "", "")
        };
        fetched.unwrap_or_else(|_| versions.clone())
    } else {
        versions.clone()
    };
    let mut rows: Vec<Value> = Vec::new();
    for version in listed.iter().take(if include_all { 80 } else { 60 }) {
        let file = primary_file(version);
        let version_id = val_str(version.get("id"));
        let mut version_number = val_str(version.get("version_number"));
        if version_number.is_empty() {
            version_number = val_str(version.get("name"));
        }
        let file_name = file
            .as_ref()
            .map(|item| val_str(item.get("filename")))
            .unwrap_or_default();
        let installed = (!current_id.is_empty() && version_id == current_id)
            || (current_id.is_empty()
                && file.is_some()
                && file_name == current_name);
        rows.push(json!({
            "version_id": version_id,
            "version_number": version_number,
            "name": val_str(version.get("name")),
            "date_published": val_str(version.get("date_published")),
            "version_type": val_str(version.get("version_type")),
            "filename": file_name,
            "size": int_of(file.as_ref().and_then(|item| item.get("size")), 0),
            "installed": installed,
            "compatible": compatible_ids.contains(&val_str(version.get("id"))),
            "changelog": val_str(version.get("changelog")),
            "loaders": version.get("loaders").cloned().unwrap_or(json!([])),
            "game_versions": version
                .get("game_versions")
                .cloned()
                .unwrap_or(json!([])),
        }));
    }
    json!({
        "ok": true,
        "versions": rows,
        "game": game,
        "loader": loader,
        "source": source,
        "error": "",
    })
}

// -- version switching / enable-disable --------------------------------------

fn mods_change_version_value(
    state: &Arc<AppState>,
    project_id: &str,
    version_id: &str,
    loader: &str,
    slug: &str,
    source: &str,
    instance_slug: &str,
    filename: Option<&str>,
) -> Value {
    let mut source = mod_source(source);
    let (instance, game, detected) = instance_game(state, instance_slug);
    let Some(instance) = instance else {
        return json!({"ok": false, "error": "No profile selected."});
    };
    if detected == "any" {
        return json!({
            "ok": false,
            "error": "This profile has no mod loader — install Fabric, Forge or NeoForge first.",
        });
    }
    let loader = profile_loader(loader, &detected);
    let mut project = project_id.to_string();
    let version_id = version_id.to_string();
    let filename = filename.unwrap_or("").to_string();
    if version_id.is_empty() {
        return json!({"ok": false, "error": "Pick a version to install."});
    }
    if !catalogue_id(&project) {
        let found = mods_find_source_value(state, &filename, instance_slug);
        if !util::truthy(found.get("ok")) {
            let error = {
                let value = truthy_str(found.get("error"));
                if value.is_empty() {
                    "This mod is not linked to a catalogue.".to_string()
                } else {
                    value
                }
            };
            return json!({"ok": false, "error": error});
        }
        project = val_str(found.get("project_id"));
        let found_source = truthy_str(found.get("source"));
        source = mod_source(if found_source.is_empty() {
            &source
        } else {
            &found_source
        });
    }
    if project.is_empty() {
        return json!({"ok": false, "error": "Pick a version to install."});
    }
    let root = PathBuf::from(util::str_of(instance.get("_root")));
    busy_event(state, "mods", true);
    let result: Result<Value, String> = (|| {
        let mods_dir = instance_mods_dir(&root);
        let mut state_map = read_mods_state(&root);
        let entry = match state_map.get(&project) {
            Some(Value::Object(map)) => map.clone(),
            _ => Map::new(),
        };
        let versions = versions_for_profile(&source, &project, &game, &loader)?;
        let mut version = versions
            .iter()
            .find(|item| val_str(item.get("id")) == version_id)
            .cloned();
        if version.is_none() && source == "modrinth" {
            version = Some(modrinth_get(&format!("/version/{version_id}"), &[], 45)?);
        }
        let Some(version) = version.filter(Value::is_object) else {
            return Ok(json!({
                "ok": false,
                "error": "That version is no longer available for this profile.",
            }));
        };
        let Some(file) = mod_file_for(&source, &project, &version)? else {
            return Ok(json!({
                "ok": false,
                "error": "That version has no downloadable file.",
            }));
        };
        if !util::truthy(file.get("filename")) {
            return Ok(json!({
                "ok": false,
                "error": "That version has no downloadable file.",
            }));
        }
        let raw_name = val_str(file.get("filename"));
        let target = mods_dir.join(safe_filename(&raw_name));
        let target_name = fname(&target);
        let old_name = safe_filename(&{
            let entry_name = val_str(entry.get("filename"));
            if entry_name.is_empty() {
                filename.clone()
            } else {
                entry_name
            }
        });
        let old_path = if old_name.is_empty() {
            None
        } else {
            resolve_mod_file(&mods_dir, &old_name)
        };
        if let Some(old) = old_path.as_ref() {
            let old_file_name = fname(old);
            if old_file_name == target_name || old_file_name == format!("{target_name}.disabled") {
                let mut label = val_str(version.get("version_number"));
                if label.is_empty() {
                    label = val_str(version.get("name"));
                }
                if label.is_empty() {
                    label = target_name.clone();
                }
                let message = format!("Already on {label}.");
                status(state, "mods", &message, false);
                return Ok(json!({"ok": true, "message": message, "unchanged": true}));
            }
        }
        status(state, "mods", &format!("Downloading {target_name}…"), false);
        emit_busy(state, "mods", true, &format!("Downloading {target_name}"));
        vcs::auto_backup_quiet(
            &root,
            "mods_change_version",
            &format!("switching {project} to {target_name}"),
            json!({
                "project_id": project,
                "source": source,
                "version_id": version_id,
                "from_filename": old_name,
                "to_filename": target_name,
            }),
        );
        let _pause = vcs::pause_auto_backup();
        fs::create_dir_all(&mods_dir).map_err(|error| error.to_string())?;
        let url = val_str(file.get("url"));
        let size = file.get("size").and_then(Value::as_u64);
        crate::net::download_file(&url, &target, size, None, 180, |_, _| {})
            .map_err(|error| error.to_string())?;
        if let Some(old) = old_path.as_ref() {
            if fname(old) != target_name {
                let _ = fs::remove_file(old);
            }
        }
        let entry_slug = {
            let value = truthy_str(entry.get("slug"));
            if !slug.is_empty() {
                slug.to_string()
            } else {
                value
            }
        };
        let title = val_str(entry.get("title"));
        let mut switched_entry = Map::new();
        switched_entry.insert(
            project.clone(),
            mod_state_entry(&version, &file, &project, &entry_slug, &title, &source, ""),
        );
        merge_mods_state(&root, switched_entry);
        let mut label = val_str(version.get("version_number"));
        if label.is_empty() {
            label = val_str(version.get("name"));
        }
        if label.is_empty() {
            label = target_name.clone();
        }
        let message = format!("Switched to {label}.");
        status(state, "mods", &message, false);
        Ok(json!({
            "ok": true,
            "message": message,
            "version": label,
            "filename": target_name,
        }))
    })();
    busy_event(state, "mods", false);
    match result {
        Ok(value) => value,
        Err(error) => {
            let message = format!("Could not change the version: {error}");
            status(state, "mods", &message, true);
            json!({"ok": false, "error": message})
        }
    }
}

fn mods_change_version(state: &Arc<AppState>, args: &[Value]) -> Value {
    let filename = {
        let value = arg_str(args, 6);
        if value.is_empty() {
            None
        } else {
            Some(value)
        }
    };
    mods_change_version_value(
        state,
        &arg_str(args, 0),
        &arg_str(args, 1),
        &arg_str(args, 2),
        &arg_str(args, 3),
        &arg_str(args, 4),
        &arg_str(args, 5),
        filename.as_deref(),
    )
}

/// Rename ``x.jar`` <-> ``x.jar.disabled``.
fn set_mod_enabled(mods_dir: &Path, filename: &str, enabled: bool) -> (Option<PathBuf>, String) {
    let Some(path) = resolve_mod_file(mods_dir, filename) else {
        return (None, "This mod is not installed in this profile.".to_string());
    };
    let name = fname(&path);
    let lower = name.to_lowercase();
    let target = if enabled && lower.ends_with(".jar.disabled") {
        Some(path.with_file_name(&name[..name.len() - ".disabled".len()]))
    } else if !enabled && lower.ends_with(".jar") {
        Some(path.with_file_name(format!("{name}.disabled")))
    } else {
        None
    };
    let Some(target) = target else {
        return (Some(path), "unchanged".to_string());
    };
    if target.exists() {
        return (
            None,
            format!("{} already exists in the mods folder.", fname(&target)),
        );
    }
    if let Err(error) = fs::rename(&path, &target) {
        return (None, format!("Could not rename {name}: {error}"));
    }
    (Some(target), "changed".to_string())
}

fn mods_toggle(state: &Arc<AppState>, args: &[Value]) -> Value {
    let filename = arg_str(args, 0);
    let wanted = match arg(args, 1) {
        None => true,
        Some(value) => {
            let text = util::str_of(Some(value)).trim().to_lowercase();
            !matches!(text.as_str(), "false" | "0" | "off" | "no")
        }
    };
    let instance_slug = arg_str(args, 2);
    let (instance, _game, _loader) = instance_game(state, &instance_slug);
    let Some(instance) = instance else {
        return json!({"ok": false, "error": "No profile selected."});
    };
    let root = PathBuf::from(util::str_of(instance.get("_root")));
    busy_event(state, "mods", true);
    let outcome: Value = (|| {
        let mods_dir = instance_mods_dir(&root);
        vcs::auto_backup_quiet(
            &root,
            "mods_toggle",
            &format!("{} {filename}", if wanted { "enabling" } else { "disabling" }),
            json!({"filename": filename, "enabled": wanted}),
        );
        let _pause = vcs::pause_auto_backup();
        let (path, note) = set_mod_enabled(&mods_dir, &filename, wanted);
        let Some(path) = path else {
            status(state, "mods", &note, true);
            return json!({"ok": false, "error": note});
        };
        let path_name = fname(&path);
        let mut title = path_name.clone();
        if title.to_lowercase().ends_with(".disabled") {
            title.truncate(title.len() - ".disabled".len());
        }
        let message = if note == "unchanged" {
            format!(
                "{title} is already {}.",
                if wanted { "on" } else { "off" }
            )
        } else {
            format!(
                "{} {title}.",
                if wanted { "Enabled" } else { "Disabled" }
            )
        };
        status(state, "mods", &message, false);
        json!({
            "ok": true,
            "message": message,
            "filename": path_name,
            "enabled": wanted,
            "changed": note == "changed",
        })
    })();
    busy_event(state, "mods", false);
    outcome
}

// -- conflict checks ---------------------------------------------------------

fn mod_label(modv: &Value) -> String {
    let title = truthy_str(modv.get("title"));
    if title.is_empty() {
        val_str(modv.get("filename"))
    } else {
        title
    }
}

fn duplicate_sort_key(game: &str, profile_loader: &str, modv: &Value) -> (u8, bool, Vec<u64>, i64, i64) {
    let range_score = if game
        .chars()
        .next()
        .map(|c| c.is_ascii_digit())
        .unwrap_or(false)
    {
        let ranges = strings_of(modv.get("minecraft"));
        if crate::version_range::matches_any(game, &ranges) {
            1u8
        } else {
            0u8
        }
    } else {
        1u8
    };
    let loader_match = loader_family(&val_str(modv.get("loader"))) == profile_loader;
    let version_key = mod_version_key(&val_str(modv.get("version")));
    let mtime = int_of(modv.get("mtime"), 0);
    let size = int_of(modv.get("size"), 0);
    (range_score, loader_match, version_key, mtime, size)
}

fn mods_conflicts(state: &Arc<AppState>, args: &[Value]) -> Value {
    let instance_slug = arg_str(args, 0);
    let (instance, game, detected) = instance_game(state, &instance_slug);
    let Some(instance) = instance else {
        return json!({"ok": false, "error": "No profile selected.", "problems": []});
    };
    let root = PathBuf::from(util::str_of(instance.get("_root")));
    let profile_loader = loader_family(&detected);
    let contents = match instance_contents(&root) {
        Ok(value) => value,
        Err(error) => {
            return json!({
                "ok": false,
                "error": format!("Could not read the mods folder: {error}"),
                "problems": [],
            });
        }
    };
    let all_mods = array_of(contents.get("mods"));
    let mods: Vec<Value> = all_mods
        .iter()
        .filter(|modv| !matches!(modv.get("enabled"), Some(Value::Bool(false))))
        .cloned()
        .collect();
    let mut problems: Vec<Value> = Vec::new();
    let loader_key = detected.trim().to_lowercase();
    let loader_version = crate::instances::profile_loader_version(
        &val_str(instance.get("version")),
        &loader_key,
        &game,
    );

    // 1. Two jars claiming the same mod id.
    let mut by_id: std::collections::BTreeMap<String, Vec<Value>> = std::collections::BTreeMap::new();
    for modv in &mods {
        let mod_id = val_str(modv.get("mod_id")).trim().to_lowercase();
        if mod_id.is_empty() {
            continue;
        }
        by_id.entry(mod_id).or_default().push(modv.clone());
    }
    for (mod_id, mut group) in by_id {
        if group.len() < 2 {
            continue;
        }
        group.sort_by(|a, b| {
            let ka = duplicate_sort_key(&game, &profile_loader, a);
            let kb = duplicate_sort_key(&game, &profile_loader, b);
            kb.cmp(&ka)
        });
        let keep = group[0].clone();
        let extras: Vec<String> = group[1..]
            .iter()
            .map(|item| val_str(item.get("filename")))
            .collect();
        let label = {
            let title = truthy_str(keep.get("title"));
            if !title.is_empty() {
                title
            } else {
                let file = val_str(keep.get("filename"));
                if !file.is_empty() {
                    file
                } else {
                    mod_id.clone()
                }
            }
        };
        let files: Vec<String> = group.iter().map(|item| val_str(item.get("filename"))).collect();
        let keep_name = val_str(keep.get("filename"));
        problems.push(json!({
            "id": format!("duplicate:{mod_id}"),
            "kind": "duplicate",
            "severity": "error",
            "title": format!("{label} is installed more than once"),
            "detail": format!(
                "Several jars provide the same mod id. Minecraft loads one of them at random and usually crashes. Keeping {keep_name}."
            ),
            "files": files,
            "keep": keep_name,
            "disable": extras,
        }));
    }

    // 2. Broken jars and jars built for another loader.
    for modv in &mods {
        if !util::truthy(modv.get("broken")) {
            continue;
        }
        let filename = val_str(modv.get("filename"));
        problems.push(json!({
            "id": format!("broken:{filename}"),
            "kind": "broken",
            "severity": "warning",
            "title": format!("{} has no readable mod metadata", mod_label(modv)),
            "detail": "The jar contains no fabric.mod.json, mods.toml or neoforge.mods.toml, so no loader can start it. It may be a pack renamed to .jar, an empty download, or a broken file.",
            "files": [filename],
            "disable": [filename],
        }));
    }
    for modv in &mods {
        let jar_loader = loader_family(&val_str(modv.get("loader")));
        if jar_loader.is_empty() || profile_loader.is_empty() || profile_loader == "any" {
            continue;
        }
        let filename = val_str(modv.get("filename"));
        if jar_loader != profile_loader {
            problems.push(json!({
                "id": format!("loader:{filename}"),
                "kind": "loader",
                "severity": "error",
                "title": format!(
                    "{} is a {} mod",
                    mod_label(modv),
                    loader_label_or(&jar_loader)
                ),
                "detail": format!(
                    "This profile runs {}. The mod loader will ignore or reject this jar, and a wrong loader usually stops the game from starting.",
                    loader_label_or(&profile_loader)
                ),
                "files": [filename],
                "disable": [filename],
            }));
            continue;
        }
        let ranges = nonempty_strings(modv.get("loader_range"));
        if !ranges.is_empty()
            && !loader_version.is_empty()
            && !crate::version_range::matches_any(&loader_version, &ranges)
        {
            let label = loader_label_or(&profile_loader);
            let shown: Vec<String> = ranges.iter().take(3).cloned().collect();
            problems.push(json!({
                "id": format!("loader_version:{filename}"),
                "kind": "loader_version",
                "severity": "warning",
                "title": format!("{} needs another {label} loader", mod_label(modv)),
                "detail": format!(
                    "The jar requires {label} {}, but this profile runs {loader_version}.",
                    shown.join(" or ")
                ),
                "files": [filename],
                "disable": [filename],
            }));
        }
    }

    // 3. The jar does not list the profile's Minecraft version.
    if crate::version_range::is_release_version(&game) {
        for modv in &mods {
            let filename = val_str(modv.get("filename"));
            let ranges = nonempty_strings(modv.get("minecraft"));
            if ranges.is_empty() || crate::version_range::matches_any(&game, &ranges) {
                continue;
            }
            let shown: Vec<String> = ranges.iter().take(4).cloned().collect();
            problems.push(json!({
                "id": format!("version:{filename}"),
                "kind": "version",
                "severity": "warning",
                "title": format!("{} may not support Minecraft {game}", mod_label(modv)),
                "detail": format!(
                    "The jar's metadata declares {} while the profile runs {game}.",
                    shown.join(", ")
                ),
                "files": [filename],
                "disable": [filename],
            }));
        }
    }

    // 4. Dependencies: installed at all, switched on, and at a fitting version.
    let mut provided: HashSet<String> = HashSet::new();
    let mut provider_by_id: HashMap<String, Value> = HashMap::new();
    for modv in &mods {
        let mod_id = val_str(modv.get("mod_id")).trim().to_lowercase();
        if !mod_id.is_empty() {
            provided.insert(mod_id.clone());
            provider_by_id.insert(mod_id, modv.clone());
        }
    }
    for modv in &mods {
        for item in array_of(modv.get("provides")) {
            let text = util::str_of(Some(&item)).trim().to_lowercase();
            if !text.is_empty() {
                provided.insert(text);
            }
        }
    }
    for implicit in JAR_IMPLICIT_DEPENDS {
        provided.insert(implicit.to_string());
    }
    let mut disabled_providers: HashMap<String, Vec<String>> = HashMap::new();
    for modv in &all_mods {
        if !matches!(modv.get("enabled"), Some(Value::Bool(false))) {
            continue;
        }
        let mut ids: HashSet<String> = HashSet::new();
        ids.insert(val_str(modv.get("mod_id")).trim().to_lowercase());
        for item in array_of(modv.get("provides")) {
            ids.insert(util::str_of(Some(&item)).trim().to_lowercase());
        }
        for dep_id in ids {
            if !dep_id.is_empty() {
                disabled_providers
                    .entry(dep_id)
                    .or_default()
                    .push(val_str(modv.get("filename")));
            }
        }
    }
    for modv in &mods {
        if val_str(modv.get("mod_id")).trim().is_empty() {
            continue;
        }
        let filename = val_str(modv.get("filename"));
        let mut missing: Vec<String> = Vec::new();
        let mut off: Vec<String> = Vec::new();
        for dep in array_of(modv.get("depends")) {
            let dep = truthy_str(Some(&dep)).trim().to_lowercase();
            if dep.is_empty()
                || provided.contains(&dep)
                || missing.contains(&dep)
                || off.contains(&dep)
            {
                continue;
            }
            if disabled_providers.contains_key(&dep) {
                off.push(dep);
            } else {
                missing.push(dep);
            }
        }
        if !missing.is_empty() || !off.is_empty() {
            let mut enable: Vec<String> = Vec::new();
            for dep in &off {
                if let Some(names) = disabled_providers.get(dep) {
                    for name in names {
                        if !enable.contains(name) {
                            enable.push(name.clone());
                        }
                    }
                }
            }
            let mut parts: Vec<String> = Vec::new();
            if !missing.is_empty() {
                parts.push(format!(
                    "Required but not installed: {}",
                    missing[..missing.len().min(6)].join(", ")
                ));
            }
            if !off.is_empty() {
                parts.push(format!(
                    "Required but switched off: {}",
                    off[..off.len().min(6)].join(", ")
                ));
            }
            if !missing.is_empty() && !off.is_empty() {
                parts.push("Switch the installed jars back on and install the rest.".to_string());
            } else if !missing.is_empty() {
                parts.push("Install the library mods, or switch this mod off until you do.".to_string());
            } else {
                parts.push("Switch the installed library back on.".to_string());
            }
            let title = if !missing.is_empty() {
                format!("{} is missing a dependency", mod_label(modv))
            } else {
                format!("{} needs a mod that is switched off", mod_label(modv))
            };
            let disable: Vec<String> = if !missing.is_empty() {
                vec![filename.clone()]
            } else {
                Vec::new()
            };
            problems.push(json!({
                "id": format!(
                    "{}{}",
                    if !missing.is_empty() { "dependency:" } else { "dependency_off:" },
                    filename
                ),
                "kind": if !missing.is_empty() { "dependency" } else { "dependency_off" },
                "severity": "error",
                "title": title,
                "detail": parts.join(" "),
                "files": [filename],
                "missing": missing,
                "off": off,
                "enable": enable,
                "disable": disable,
            }));
        }
        // Version ranges declared on a dependency.
        if let Some(depends_versions) = modv.get("depends_versions").and_then(Value::as_object) {
            for (dep_key, ranges_value) in depends_versions {
                let dep = dep_key.trim().to_lowercase();
                let Some(provider) = provider_by_id.get(&dep) else {
                    continue;
                };
                if !util::truthy(Some(ranges_value)) {
                    continue;
                }
                let ranges: Vec<String> = match ranges_value {
                    Value::Array(items) => items.iter().map(|item| util::str_of(Some(item))).collect(),
                    other => vec![util::str_of(Some(other))],
                };
                let installed_version = {
                    let jar_version = truthy_str(provider.get("jar_version"));
                    if jar_version.is_empty() {
                        truthy_str(provider.get("version"))
                    } else {
                        jar_version
                    }
                };
                if installed_version.is_empty() {
                    continue;
                }
                let mut options = crate::version_range::version_variants(&installed_version);
                if options.is_empty() {
                    options.push(installed_version.clone());
                }
                if options
                    .iter()
                    .any(|option| crate::version_range::matches_any(option, &ranges))
                {
                    continue;
                }
                let required: Vec<String> = ranges.iter().take(4).cloned().collect();
                let provider_name = val_str(provider.get("filename"));
                problems.push(json!({
                    "id": format!("depversion:{filename}:{dep}"),
                    "kind": "dependency_version",
                    "severity": "warning",
                    "title": format!("{} needs another version of {dep}", mod_label(modv)),
                    "detail": format!(
                        "Needs {dep} {}, but {installed_version} is installed in {provider_name}.",
                        required.join(" or ")
                    ),
                    "files": [filename, provider_name],
                    "dependency": dep,
                    "required": required,
                    "installed": installed_version,
                    "provider": provider_name,
                    "disable": [],
                }));
            }
        }
    }

    // Ignored conflicts stay out of the badge but are returned for restore.
    let mut ignored_ids = read_ignored_conflicts(&root);
    let live_ids: HashSet<String> = problems
        .iter()
        .map(|item| val_str(item.get("id")))
        .collect();
    let stale: Vec<String> = ignored_ids
        .iter()
        .filter(|item| !live_ids.contains(*item))
        .cloned()
        .collect();
    if !stale.is_empty() {
        for item in &stale {
            ignored_ids.remove(item);
        }
        let _ = write_ignored_conflicts(&root, &ignored_ids);
    }
    let mut visible: Vec<Value> = Vec::new();
    let mut ignored: Vec<Value> = Vec::new();
    for item in problems {
        let id = val_str(item.get("id"));
        if ignored_ids.contains(&id) {
            ignored.push(item);
        } else {
            visible.push(item);
        }
    }
    let count_error = visible
        .iter()
        .filter(|item| val_str(item.get("severity")) == "error")
        .count();
    let visible_count = visible.len();
    json!({
        "ok": true,
        "problems": visible,
        "ignored": ignored,
        "ignored_count": ignored.len(),
        "game": game,
        "loader": profile_loader,
        "checked": mods.len(),
        "counts": {
            "all": visible_count,
            "error": count_error,
            "warning": visible_count - count_error,
        },
        "error": "",
    })
}

fn mods_ignore_conflict(state: &Arc<AppState>, args: &[Value]) -> Value {
    let problem_id = arg_str(args, 0);
    let ignored = match arg(args, 1) {
        None => true,
        Some(value) => util::truthy(Some(value)),
    };
    let instance_slug = arg_str(args, 2);
    let (instance, _game, _loader) = instance_game(state, &instance_slug);
    let Some(instance) = instance else {
        return json!({"ok": false, "error": "No profile selected."});
    };
    let report = mods_conflicts(state, &[json!(instance_slug)]);
    if !util::truthy(report.get("ok")) {
        return report;
    }
    let wanted = problem_id.trim().to_string();
    let mut problem: Option<Value> = None;
    if !wanted.is_empty() {
        for key in ["problems", "ignored"] {
            for item in array_of(report.get(key)) {
                if val_str(item.get("id")) == wanted {
                    problem = Some(item);
                    break;
                }
            }
            if problem.is_some() {
                break;
            }
        }
    }
    let Some(problem) = problem else {
        return json!({
            "ok": false,
            "error": "This conflict is no longer in the profile.",
        });
    };
    let root = PathBuf::from(util::str_of(instance.get("_root")));
    let mut ids = read_ignored_conflicts(&root);
    if ignored {
        ids.insert(wanted.clone());
    } else {
        ids.remove(&wanted);
    }
    if let Err(error) = write_ignored_conflicts(&root, &ids) {
        return json!({
            "ok": false,
            "error": format!("Could not save the ignored conflict: {error}"),
        });
    }
    let label = {
        let title = truthy_str(problem.get("title"));
        if title.is_empty() {
            wanted.clone()
        } else {
            title
        }
    };
    let message = if ignored {
        format!("Ignoring {label}.")
    } else {
        format!("Showing {label} again.")
    };
    status(state, "mods", &message, false);
    json!({
        "ok": true,
        "message": message,
        "id": wanted,
        "ignored": ignored,
    })
}

fn kinds_set(value: Option<&Value>) -> HashSet<String> {
    array_of(value)
        .iter()
        .map(|item| util::str_of(Some(item)))
        .filter(|text| !text.is_empty())
        .map(|text| text.to_lowercase())
        .collect()
}

fn mods_fix_conflicts(state: &Arc<AppState>, args: &[Value]) -> Value {
    let kinds = arg(args, 0).cloned().unwrap_or(Value::Null);
    let instance_slug = arg_str(args, 1);
    let (instance, _game, _loader) = instance_game(state, &instance_slug);
    let Some(instance) = instance else {
        return json!({"ok": false, "error": "No profile selected."});
    };
    let report = mods_conflicts(state, &[json!(instance_slug)]);
    if !util::truthy(report.get("ok")) {
        return report;
    }
    let wanted = kinds_set(Some(&kinds));
    let todo: Vec<Value> = array_of(report.get("problems"))
        .into_iter()
        .filter(|problem| {
            let kind = val_str(problem.get("kind"));
            (wanted.is_empty() || wanted.contains(&kind)) && util::truthy(problem.get("disable"))
        })
        .collect();
    if todo.is_empty() {
        let message = "Nothing to fix automatically.".to_string();
        status(state, "mods", &message, false);
        return json!({"ok": true, "message": message, "disabled": [], "failed": []});
    }
    let root = PathBuf::from(util::str_of(instance.get("_root")));
    busy_event(state, "mods", true);
    let mods_dir = instance_mods_dir(&root);
    let mut disabled: Vec<String> = Vec::new();
    let mut failed: Vec<String> = Vec::new();
    for problem in &todo {
        for name in strings_of(problem.get("disable")) {
            let (path, note) = set_mod_enabled(&mods_dir, &name, false);
            if path.is_none() {
                failed.push(format!("{name}: {note}"));
            } else if note == "changed" {
                disabled.push(name);
            }
        }
    }
    let mut message = if !disabled.is_empty() {
        format!("Switched off: {}", disabled.join(", "))
    } else {
        "Nothing left to switch off.".to_string()
    };
    if !failed.is_empty() {
        message.push_str(" — ");
        message.push_str(&failed[..failed.len().min(3)].join("; "));
    }
    status(state, "mods", &message, !failed.is_empty());
    busy_event(state, "mods", false);
    json!({
        "ok": true,
        "message": message,
        "disabled": disabled,
        "failed": failed,
    })
}

struct FixPlanCtx {
    root: PathBuf,
    game: String,
    loader: String,
    mods: Vec<Value>,
    by_file: HashMap<String, Value>,
    actions: Vec<Value>,
    manual: Vec<String>,
    seen: HashSet<(String, String)>,
}

impl FixPlanCtx {
    fn add(
        &mut self,
        kind: &str,
        key: String,
        label: String,
        detail: String,
        problem: Option<&Value>,
        payload: Vec<(&str, Value)>,
    ) {
        if self.seen.contains(&(kind.to_string(), key.clone())) {
            return;
        }
        self.seen.insert((kind.to_string(), key.clone()));
        let severity = problem
            .map(|item| truthy_str(item.get("severity")))
            .filter(|text| !text.is_empty())
            .unwrap_or_else(|| "warning".to_string());
        let problem_id = problem
            .map(|item| truthy_str(item.get("id")))
            .unwrap_or_default();
        let mut action = Map::new();
        action.insert("kind".into(), json!(kind));
        action.insert("key".into(), json!(key));
        action.insert("label".into(), json!(label));
        action.insert("detail".into(), json!(detail));
        action.insert("severity".into(), json!(severity));
        action.insert("problem".into(), json!(problem_id));
        for (name, value) in payload {
            action.insert(name.to_string(), value);
        }
        self.actions.push(Value::Object(action));
    }

    fn find(&self, filename: &str) -> Value {
        self.by_file
            .get(filename)
            .cloned()
            .unwrap_or_else(|| json!({}))
    }

    fn project_of(&self, modv: &Value) -> String {
        let pid = val_str(modv.get("project_id"));
        if catalogue_id(&pid) {
            return pid;
        }
        let entry = json!({"filename": val_str(modv.get("filename"))});
        let (pid, _entry) = ensure_entry_project(
            &self.root,
            &pid,
            &json_object(&entry),
            &self.game,
            &self.loader,
            Some(&self.mods),
        );
        if catalogue_id(&pid) {
            pid
        } else {
            String::new()
        }
    }

    fn proposal_for(
        &self,
        modv: &Value,
        required: Option<&[String]>,
    ) -> Option<(String, String, Value, Value)> {
        let pid = self.project_of(modv);
        if pid.is_empty() {
            return None;
        }
        let source = mod_source(&val_str(modv.get("source")));
        let versions = versions_for_profile(&source, &pid, &self.game, &self.loader).ok()?;
        let current_name = base_mod_name(&val_str(modv.get("filename")));
        let current_id = val_str(modv.get("version_id"));
        for candidate in versions.iter().take(30) {
            let version_id = val_str(candidate.get("id"));
            if !version_id.is_empty() && version_id == current_id {
                continue;
            }
            let Some(file) = primary_file(candidate) else {
                continue;
            };
            if base_mod_name(&val_str(file.get("filename"))) == current_name {
                continue;
            }
            if let Some(required) = required {
                if !required.is_empty() {
                    let mut label = val_str(candidate.get("version_number"));
                    if label.is_empty() {
                        label = val_str(candidate.get("name"));
                    }
                    if label.is_empty() {
                        continue;
                    }
                    let wanted: Vec<String> = required
                        .iter()
                        .flat_map(|item| crate::version_range::version_variants(item))
                        .collect();
                    let mut options = crate::version_range::version_variants(&label);
                    if options.is_empty() {
                        options.push(label);
                    }
                    if !options
                        .iter()
                        .any(|option| crate::version_range::matches_any(option, &wanted))
                    {
                        continue;
                    }
                }
            }
            return Some((pid, source, candidate.clone(), file));
        }
        None
    }

    fn add_switch(
        &mut self,
        problem: &Value,
        modv: &Value,
        proposal: &(String, String, Value, Value),
        why: &str,
    ) {
        let (pid, source, candidate, file) = proposal;
        let mut label = val_str(candidate.get("version_number"));
        if label.is_empty() {
            label = val_str(candidate.get("name"));
        }
        if label.is_empty() {
            label = val_str(file.get("filename"));
        }
        if label.is_empty() {
            label = "a compatible version".to_string();
        }
        let mod_title = mod_label(modv);
        let key = format!("{pid}:{}", val_str(candidate.get("id")));
        self.add(
            "switch",
            key,
            format!("Switch {mod_title} to {label}"),
            why.to_string(),
            Some(problem),
            vec![
                ("project_id", json!(pid)),
                ("slug", json!(val_str(modv.get("slug")))),
                ("source", json!(source)),
                ("version_id", json!(val_str(candidate.get("id")))),
            ],
        );
    }
}

pub(crate) fn mods_fix_plan(state: &Arc<AppState>, args: &[Value]) -> Value {
    let kinds = arg(args, 0).cloned().unwrap_or(Value::Null);
    let instance_slug = arg_str(args, 1);
    let problem_ids: HashSet<String> = array_of(arg(args, 2))
        .iter()
        .map(|item| util::str_of(Some(item)))
        .filter(|text| !text.is_empty())
        .collect();
    let (instance, game, detected) = instance_game(state, &instance_slug);
    let Some(instance) = instance else {
        return json!({
            "ok": false,
            "error": "No profile selected.",
            "actions": [],
            "manual": [],
        });
    };
    let report = mods_conflicts(state, &[json!(instance_slug)]);
    if !util::truthy(report.get("ok")) {
        return report;
    }
    let root = PathBuf::from(util::str_of(instance.get("_root")));
    let mods_list = contents_mods(&root);
    let mut by_file: HashMap<String, Value> = HashMap::new();
    for modv in &mods_list {
        by_file.insert(val_str(modv.get("filename")), modv.clone());
    }
    let wanted = kinds_set(Some(&kinds));
    let loader = profile_loader(&detected, &detected);
    let mut ctx = FixPlanCtx {
        root: root.clone(),
        game: game.clone(),
        loader: loader.clone(),
        mods: mods_list,
        by_file,
        actions: Vec::new(),
        manual: Vec::new(),
        seen: HashSet::new(),
    };
    for problem in array_of(report.get("problems")) {
        let kind = val_str(problem.get("kind"));
        if !wanted.is_empty() && !wanted.contains(&kind) {
            continue;
        }
        if !problem_ids.is_empty() && !problem_ids.contains(&val_str(problem.get("id"))) {
            continue;
        }
        let files = strings_of(problem.get("files"));
        let first_file = files.first().cloned().unwrap_or_default();
        match kind.as_str() {
            "duplicate" => {
                let keep = val_str(problem.get("keep"));
                for name in strings_of(problem.get("disable")) {
                    let modv = ctx.find(&name);
                    let detail = if !keep.is_empty() {
                        format!("Another copy is kept ({keep})")
                    } else {
                        let title = truthy_str(problem.get("title"));
                        if title.is_empty() {
                            "Duplicate mod".to_string()
                        } else {
                            title
                        }
                    };
                    ctx.add(
                        "disable",
                        name.clone(),
                        format!("Switch off {}", mod_label(&modv)),
                        detail,
                        Some(&problem),
                        vec![("filename", json!(name))],
                    );
                }
            }
            "broken" => {
                for name in strings_of(problem.get("disable")) {
                    let modv = ctx.find(&name);
                    ctx.add(
                        "disable",
                        name.clone(),
                        format!("Switch off {}", mod_label(&modv)),
                        "The jar has no readable mod metadata".to_string(),
                        Some(&problem),
                        vec![("filename", json!(name))],
                    );
                }
            }
            "loader" => {
                let modv = ctx.find(&first_file);
                let profile_label = loader_label_or(&ctx.loader);
                let proposal = ctx.proposal_for(&modv, None);
                if let Some(proposal) = proposal {
                    let why = format!(
                        "A {profile_label} build was found for Minecraft {}",
                        if game.is_empty() { "this version" } else { &game }
                    );
                    ctx.add_switch(&problem, &modv, &proposal, &why);
                } else {
                    ctx.add(
                        "disable",
                        first_file.clone(),
                        format!("Switch off {}", mod_label(&modv)),
                        format!("No {profile_label} build was found in the catalogue"),
                        Some(&problem),
                        vec![("filename", json!(first_file))],
                    );
                }
            }
            "loader_version" => {
                let modv = ctx.find(&first_file);
                let profile_label = loader_label_or(&ctx.loader);
                ctx.add(
                    "disable",
                    first_file.clone(),
                    format!("Switch off {}", mod_label(&modv)),
                    format!(
                        "Update the {profile_label} loader, or switch the mod off until a version that fits is available"
                    ),
                    Some(&problem),
                    vec![("filename", json!(first_file))],
                );
                ctx.manual.push(format!(
                    "Update the {profile_label} loader for {}.",
                    mod_label(&modv)
                ));
            }
            "dependency" | "dependency_off" => {
                for name in strings_of(problem.get("enable")) {
                    let modv = ctx.find(&name);
                    ctx.add(
                        "enable",
                        name.clone(),
                        format!("Switch on {}", mod_label(&modv)),
                        "Another mod requires it".to_string(),
                        Some(&problem),
                        vec![("filename", json!(name))],
                    );
                }
                let required_by = if first_file.is_empty() {
                    "a mod".to_string()
                } else {
                    first_file.clone()
                };
                for mod_id in strings_of(problem.get("missing")) {
                    let project = resolve_modrinth_project(&mod_id, &ctx.game, &ctx.loader);
                    match project {
                        Some(project) if util::truthy(project.get("id")) => {
                            let pid = val_str(project.get("id"));
                            let title = {
                                let value = truthy_str(project.get("title"));
                                if value.is_empty() {
                                    mod_id.clone()
                                } else {
                                    value
                                }
                            };
                            ctx.add(
                                "install",
                                pid.clone(),
                                format!("Install {title}"),
                                format!("Required by {required_by}"),
                                Some(&problem),
                                vec![
                                    ("project_id", json!(pid)),
                                    ("slug", json!(val_str(project.get("slug")))),
                                    ("title", json!(title)),
                                ],
                            );
                        }
                        _ => {
                            ctx.manual.push(format!(
                                "Install {mod_id} by hand — it could not be found in the catalogue."
                            ));
                        }
                    }
                }
            }
            "version" => {
                let modv = ctx.find(&first_file);
                let proposal = ctx.proposal_for(&modv, None);
                if let Some(proposal) = proposal {
                    let why = format!(
                        "Supports Minecraft {}",
                        if game.is_empty() { "this version" } else { &game }
                    );
                    ctx.add_switch(&problem, &modv, &proposal, &why);
                } else {
                    ctx.add(
                        "disable",
                        first_file.clone(),
                        format!("Switch off {}", mod_label(&modv)),
                        "No compatible version was found".to_string(),
                        Some(&problem),
                        vec![("filename", json!(first_file))],
                    );
                }
            }
            "dependency_version" => {
                let provider_name = val_str(problem.get("provider"));
                let provider = ctx.find(&provider_name);
                let required: Vec<String> = strings_of(problem.get("required"))
                    .into_iter()
                    .filter(|item| !item.is_empty())
                    .collect();
                let mut proposal = ctx.proposal_for(
                    &provider,
                    if required.is_empty() {
                        None
                    } else {
                        Some(&required)
                    },
                );
                if proposal.is_none() {
                    proposal = ctx.proposal_for(&provider, None);
                }
                if let Some(proposal) = proposal {
                    let what = if first_file.is_empty() {
                        "another mod".to_string()
                    } else {
                        first_file.clone()
                    };
                    let why = format!("The installed version does not fit {what}");
                    ctx.add_switch(&problem, &provider, &proposal, &why);
                } else {
                    let name = if provider_name.is_empty() {
                        val_str(problem.get("dependency"))
                    } else {
                        provider_name
                    };
                    ctx.manual.push(format!(
                        "Update {name} by hand — no version that satisfies the requirement was found."
                    ));
                }
            }
            _ => {}
        }
    }
    let mut message = String::new();
    if ctx.actions.is_empty() {
        message = "Nothing to fix automatically.".to_string();
        if !ctx.manual.is_empty() {
            message = format!("No automatic changes. {}", ctx.manual.join(" "));
        }
    }
    json!({
        "ok": true,
        "actions": ctx.actions,
        "manual": ctx.manual,
        "message": message,
        "game": game,
        "loader": loader,
        "error": "",
    })
}

fn result_message(result: &Value) -> String {
    let message = truthy_str(result.get("message"));
    if message.is_empty() {
        truthy_str(result.get("error"))
    } else {
        message
    }
}

pub(crate) fn mods_fix_apply(state: &Arc<AppState>, args: &[Value]) -> Value {
    let actions = array_of(arg(args, 0));
    let instance_slug = arg_str(args, 1);
    let (instance, game, detected) = instance_game(state, &instance_slug);
    let Some(instance) = instance else {
        return json!({"ok": false, "error": "No profile selected."});
    };
    let loader = profile_loader(&detected, &detected);
    let root = PathBuf::from(util::str_of(instance.get("_root")));
    let mut results: Vec<Value> = Vec::new();
    if !actions.is_empty() {
        vcs::auto_backup_quiet(
            &root,
            "mods_fix_apply",
            "fixing mod problems",
            json!({"actions": actions.len()}),
        );
    }
    let _pause = vcs::pause_auto_backup();
    for action in &actions {
        if !action.is_object() {
            continue;
        }
        let kind = val_str(action.get("kind"));
        let key = {
            let primary = truthy_str(action.get("key"));
            if !primary.is_empty() {
                primary
            } else {
                let file = truthy_str(action.get("filename"));
                if !file.is_empty() {
                    file
                } else {
                    truthy_str(action.get("project_id"))
                }
            }
        };
        let mut ok = false;
        let mut message = "Unsupported change.".to_string();
        match kind.as_str() {
            "disable" | "enable" => {
                let name = {
                    let value = truthy_str(action.get("filename"));
                    if value.is_empty() {
                        key.clone()
                    } else {
                        value
                    }
                };
                let (path, note) =
                    set_mod_enabled(&instance_mods_dir(&root), &name, kind == "enable");
                ok = path.is_some();
                if ok {
                    let shown = path
                        .as_ref()
                        .map(|item| fname(item))
                        .unwrap_or_else(|| name.clone());
                    message = format!(
                        "{} {shown}.",
                        if kind == "enable" {
                            "Switched on"
                        } else {
                            "Switched off"
                        }
                    );
                } else {
                    message = note;
                }
            }
            "install" => {
                let result = mods_install_value(
                    state,
                    &val_str(action.get("project_id")),
                    &loader,
                    &val_str(action.get("slug")),
                    &game,
                    "modrinth",
                    &instance_slug,
                );
                ok = util::truthy(result.get("ok"));
                message = result_message(&result);
            }
            "update" => {
                let source = {
                    let value = truthy_str(action.get("source"));
                    if value.is_empty() {
                        "modrinth".to_string()
                    } else {
                        value
                    }
                };
                let result = mods_update_value(
                    state,
                    &val_str(action.get("project_id")),
                    &loader,
                    &val_str(action.get("slug")),
                    &game,
                    &source,
                    &instance_slug,
                );
                ok = util::truthy(result.get("ok"));
                message = result_message(&result);
            }
            "switch" => {
                let source = {
                    let value = truthy_str(action.get("source"));
                    if value.is_empty() {
                        "modrinth".to_string()
                    } else {
                        value
                    }
                };
                let filename = val_str(action.get("filename"));
                let result = mods_change_version_value(
                    state,
                    &val_str(action.get("project_id")),
                    &val_str(action.get("version_id")),
                    &loader,
                    &val_str(action.get("slug")),
                    &source,
                    &instance_slug,
                    if filename.is_empty() {
                        None
                    } else {
                        Some(filename.as_str())
                    },
                );
                ok = util::truthy(result.get("ok"));
                message = result_message(&result);
            }
            _ => {}
        }
        results.push(json!({
            "kind": kind,
            "key": key,
            "ok": ok,
            "message": message,
        }));
    }
    let done = results
        .iter()
        .filter(|item| util::truthy(item.get("ok")))
        .count();
    let failed: Vec<Value> = results
        .iter()
        .filter(|item| !util::truthy(item.get("ok")))
        .cloned()
        .collect();
    let mut message = format!("Applied {done} of {} change(s).", results.len());
    if !failed.is_empty() {
        let details: Vec<String> = failed
            .iter()
            .take(3)
            .map(|item| {
                format!(
                    "{}: {}",
                    val_str(item.get("key")),
                    val_str(item.get("message"))
                )
            })
            .collect();
        message.push(' ');
        message.push_str(&details.join("; "));
    }
    status(state, "mods", &message, !failed.is_empty());
    json!({
        "ok": failed.is_empty(),
        "message": message,
        "results": results,
    })
}

fn mods_find_source_value(state: &Arc<AppState>, filename: &str, instance_slug: &str) -> Value {
    let (instance, game, detected) = instance_game(state, instance_slug);
    let Some(instance) = instance else {
        return json!({"ok": false, "error": "No profile selected."});
    };
    let name = safe_filename(filename);
    if name.is_empty() {
        return json!({"ok": false, "error": "Pick a mod first."});
    }
    let root = PathBuf::from(util::str_of(instance.get("_root")));
    let contents = match instance_contents(&root) {
        Ok(value) => value,
        Err(error) => {
            return json!({
                "ok": false,
                "error": format!("Could not read the mods folder: {error}"),
            });
        }
    };
    let Some(modv) = array_of(contents.get("mods"))
        .into_iter()
        .find(|item| val_str(item.get("filename")) == name)
    else {
        return json!({
            "ok": false,
            "error": "This mod is not installed in this profile.",
        });
    };
    let mod_id = val_str(modv.get("mod_id"));
    let mut pid = val_str(modv.get("project_id"));
    let mut slug = val_str(modv.get("slug"));
    let mut title = val_str(modv.get("title"));
    let mut source = mod_source(&val_str(modv.get("source")));
    let loader = profile_loader(&detected, &detected);
    if !catalogue_id(&pid) {
        if mod_id.is_empty() {
            return json!({
                "ok": false,
                "error": "The jar does not declare a mod id, so it cannot be looked up in the catalogue.",
            });
        }
        let project = resolve_modrinth_project(&mod_id, &game, &loader);
        let Some(project) = project.filter(|item| util::truthy(item.get("id"))) else {
            return json!({
                "ok": false,
                "error": format!("Could not find \"{mod_id}\" on Modrinth."),
            });
        };
        pid = val_str(project.get("id"));
        slug = val_str(project.get("slug"));
        title = val_str(project.get("title"));
        source = "modrinth".to_string();
    }
    let mut state_map = read_mods_state(&root);
    if !state_map.contains_key(&pid) {
        let base = base_mod_name(&name);
        let old_keys: Vec<String> = state_map
            .iter()
            .filter_map(|(old, value)| {
                if value.is_object()
                    && base_mod_name(&val_str(value.get("filename"))) == base
                    && *old != pid
                {
                    Some(old.clone())
                } else {
                    None
                }
            })
            .collect();
        for old in old_keys {
            state_map.remove(&old);
        }
        let version_title = if title.is_empty() {
            val_str(modv.get("title"))
        } else {
            title.clone()
        };
        state_map.insert(
            pid.clone(),
            mod_state_entry(
                &json!({
                    "id": "",
                    "version_number": val_str(modv.get("version")),
                    "name": version_title,
                }),
                &json!({"filename": base}),
                &pid,
                &slug,
                &title,
                &source,
                "",
            ),
        );
        write_mods_state(&root, &state_map);
    }
    let final_title = if title.is_empty() {
        val_str(modv.get("title"))
    } else {
        title
    };
    json!({
        "ok": true,
        "project_id": pid,
        "slug": slug,
        "title": final_title,
        "source": source,
        "mod_id": mod_id,
        "linked": true,
    })
}

fn mods_find_source(state: &Arc<AppState>, args: &[Value]) -> Value {
    mods_find_source_value(state, &arg_str(args, 0), &arg_str(args, 1))
}

fn mods_install_missing(state: &Arc<AppState>, args: &[Value]) -> Value {
    let filename = arg_str(args, 0);
    let raw_loader = arg_str(args, 1);
    let instance_slug = arg_str(args, 2);
    let (instance, game, detected) = instance_game(state, &instance_slug);
    let Some(instance) = instance else {
        return json!({"ok": false, "error": "No profile selected."});
    };
    let name = safe_filename(&filename);
    let report = mods_conflicts(state, &[json!(instance_slug)]);
    if !util::truthy(report.get("ok")) {
        return report;
    }
    let problem = array_of(report.get("problems")).into_iter().find(|item| {
        val_str(item.get("kind")) == "dependency"
            && strings_of(item.get("files")).iter().any(|file| *file == name)
    });
    let Some(problem) = problem else {
        let message = "Nothing is missing for this mod.".to_string();
        status(state, "mods", &message, false);
        return json!({
            "ok": true,
            "message": message,
            "installed": [],
            "failed": [],
            "unresolved": [],
        });
    };
    let loader = profile_loader(
        if raw_loader.is_empty() {
            "any"
        } else {
            &raw_loader
        },
        &detected,
    );
    let mut installed: Vec<String> = Vec::new();
    let mut failed: Vec<String> = Vec::new();
    let mut unresolved: Vec<String> = Vec::new();
    let root = PathBuf::from(util::str_of(instance.get("_root")));
    let missing_mods = strings_of(problem.get("missing"));
    if !missing_mods.is_empty() {
        vcs::auto_backup_quiet(
            &root,
            "mods_install_missing",
            &format!("installing missing content for {name}"),
            json!({"filename": name, "mods": missing_mods}),
        );
    }
    let _pause = vcs::pause_auto_backup();
    for mod_id in missing_mods {
        status(state, "mods", &format!("Looking up {mod_id}..."), false);
        let project = resolve_modrinth_project(&mod_id, &game, &loader);
        let Some(project) = project.filter(|item| util::truthy(item.get("id"))) else {
            unresolved.push(mod_id);
            continue;
        };
        let result = mods_install_value(
            state,
            &val_str(project.get("id")),
            &loader,
            &val_str(project.get("slug")),
            &game,
            "modrinth",
            &instance_slug,
        );
        if util::truthy(result.get("ok")) {
            let title = truthy_str(project.get("title"));
            installed.push(if title.is_empty() { mod_id } else { title });
        } else {
            let error = {
                let value = truthy_str(result.get("error"));
                if value.is_empty() {
                    "install failed".to_string()
                } else {
                    value
                }
            };
            failed.push(format!("{mod_id}: {error}"));
        }
    }
    let mut parts: Vec<String> = Vec::new();
    if !installed.is_empty() {
        parts.push(format!("Installed dependencies: {}", installed.join(", ")));
    }
    if !unresolved.is_empty() {
        parts.push(format!("Not found on Modrinth: {}", unresolved.join(", ")));
    }
    if !failed.is_empty() {
        parts.push(format!(
            "Failed: {}",
            failed[..failed.len().min(3)].join("; ")
        ));
    }
    let message = if parts.is_empty() {
        "Nothing was installed.".to_string()
    } else {
        parts.join(". ")
    };
    status(
        state,
        "mods",
        &message,
        !failed.is_empty() || (installed.is_empty() && !unresolved.is_empty()),
    );
    json!({
        "ok": !installed.is_empty() || (unresolved.is_empty() && failed.is_empty()),
        "message": message,
        "installed": installed,
        "failed": failed,
        "unresolved": unresolved,
    })
}

// -- dispatch ----------------------------------------------------------------

pub fn dispatch(
    state: &Arc<AppState>,
    method: &str,
    args: &[Value],
) -> Option<Result<Value, String>> {
    let result = match method {
        "mods_search" => mods_search(state, args),
        "mods_install" => mods_install(state, args),
        "mods_status" => mods_status(state, args),
        "mods_uninstall" => mods_uninstall(state, args),
        "mods_update" => mods_update(state, args),
        "mods_update_all" => mods_update_all(state, args),
        "mods_check_updates" => mods_check_updates(state, args),
        "mods_versions_available" => mods_versions_available(state, args),
        "mods_change_version" => mods_change_version(state, args),
        "mods_toggle" => mods_toggle(state, args),
        "mods_set_locked" => mods_set_locked(state, args),
        "mods_conflicts" => mods_conflicts(state, args),
        "mods_ignore_conflict" => mods_ignore_conflict(state, args),
        "mods_fix_conflicts" => mods_fix_conflicts(state, args),
        "mods_fix_plan" => mods_fix_plan(state, args),
        "mods_fix_apply" => mods_fix_apply(state, args),
        "mods_find_source" => mods_find_source(state, args),
        "mods_install_missing" => mods_install_missing(state, args),
        _ => return None,
    };
    Some(Ok(result))
}
