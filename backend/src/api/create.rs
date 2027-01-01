//! Creating, editing, importing and verifying profiles
//! (port of ``CreateApi`` in ``nexi/api/create.py``).

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use base64::Engine as _;
use serde_json::{json, Map, Value};

use super::{
    arg, arg_bool, arg_str, busy_event, cancel_begin, cancel_finish, cancel_request, emit,
    log_line, progress, status,
};
use crate::config;
use crate::state::{self, AppState};
use crate::util;

const MAX_BUILDS: usize = 20;
const PRISM_NEOFORGE_INDEX: &str = "https://meta.prismlauncher.org/v1/net.neoforged/index.json";
const PRISM_CACHE_SECONDS: u64 = 600;
const FABRIC_META: &str = "https://meta.fabricmc.net/v2";
const QUILT_META: &str = "https://meta.quiltmc.org/v3";
const FORGE_PROMOTIONS: &str =
    "https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json";
const FORGE_METADATA: &str =
    "https://maven.minecraftforge.net/net/minecraftforge/forge/maven-metadata.xml";
const NEOFORGE_METADATA: &str =
    "https://maven.neoforged.net/releases/net/neoforged/neoforge/maven-metadata.xml";
const NEOFORGE_LEGACY_METADATA: &str =
    "https://maven.neoforged.net/releases/net/neoforged/forge/maven-metadata.xml";

const LOADER_LABELS: [(&str, &str); 4] = [
    ("fabric", "Fabric"),
    ("quilt", "Quilt"),
    ("forge", "Forge"),
    ("neoforge", "NeoForge"),
];

const ICON_SUFFIXES: [&str; 5] = [".png", ".jpg", ".jpeg", ".webp", ".gif"];
const BANNER_SUFFIXES: [&str; 7] = [
    ".png", ".jpg", ".jpeg", ".webp", ".gif", ".mp4", ".webm",
];
const ICON_MAX_BYTES: u64 = 4 * 1024 * 1024;
const UPLOAD_MAX_BYTES: usize = 96 * 1024 * 1024;
const INSTANCE_IMPORT_MAX_FILE: u64 = 512 * 1024 * 1024;
const INSTANCE_IMPORT_MAX_TOTAL: u64 = 2 * 1024 * 1024 * 1024;
const VERIFY_TIMEOUT_SECS: u64 = 60;

fn loader_label(key: &str) -> Option<&'static str> {
    LOADER_LABELS
        .iter()
        .find(|(k, _)| *k == key)
        .map(|(_, label)| *label)
}

fn mc_root() -> PathBuf {
    config::minecraft_dir()
}

fn mc_root_string() -> String {
    mc_root().to_string_lossy().to_string()
}

fn log(state: &Arc<AppState>, text: &str) {
    log_line(state, "create", text);
}

fn screen_log(state: &Arc<AppState>, screen: &str, text: &str) {
    log_line(state, screen, text);
}

fn emit_refresh(state: &Arc<AppState>, select: Option<&str>) {
    let mut payload = Map::new();
    if let Some(slug) = select {
        payload.insert("select".into(), json!(slug));
    }
    emit(state, "refresh", payload);
}

fn refresh_core(state: &Arc<AppState>, select: Option<&str>) {
    let mut core = state.core.lock().unwrap();
    core.refresh_instances(select.map(str::to_string));
}

fn save_core(state: &Arc<AppState>) {
    let core = state.core.lock().unwrap();
    core.save();
}

fn summarize(state: &Arc<AppState>, instance: &Value) -> Value {
    let core = state.core.lock().unwrap();
    super::profiles::summarize(&core, instance)
}

fn clone_active(state: &Arc<AppState>) -> Option<Value> {
    let core = state.core.lock().unwrap();
    core.active_instance_index()
        .map(|index| core.instances[index].clone())
}

fn instance_root(instance: &Value) -> PathBuf {
    PathBuf::from(util::str_of(instance.get("_root")))
}

fn instance_game_dir(root: &Path) -> PathBuf {
    root.join("minecraft")
}

fn version_meta(version_id: &str) -> String {
    crate::versions::version_meta(&mc_root_string(), version_id)
}

fn version_installed(version_id: &str) -> bool {
    Path::new(&version_meta(version_id)).is_file()
}

fn instance_base_version(instance: &Value) -> String {
    let version = util::str_of(instance.get("version"));
    crate::versions::game_version_of(&version_meta(&version))
}

fn row_str(value: &Value, key: &str) -> String {
    util::str_of(value.get(key))
}

// -- version sorting ---------------------------------------------------------

#[derive(PartialEq, Eq)]
enum VKeyPart {
    Num(i64),
    Str(String),
}

impl Ord for VKeyPart {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        use std::cmp::Ordering;
        match (self, other) {
            (VKeyPart::Num(a), VKeyPart::Num(b)) => a.cmp(b),
            (VKeyPart::Str(a), VKeyPart::Str(b)) => a.cmp(b),
            (VKeyPart::Num(_), VKeyPart::Str(_)) => Ordering::Less,
            (VKeyPart::Str(_), VKeyPart::Num(_)) => Ordering::Greater,
        }
    }
}

impl PartialOrd for VKeyPart {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

fn version_key(version_id: &str) -> Vec<VKeyPart> {
    version_id
        .split(|c| c == '.' || c == '-' || c == '+')
        .map(|part| match part.parse::<i64>() {
            Ok(number) => VKeyPart::Num(number),
            Err(_) => VKeyPart::Str(part.to_string()),
        })
        .collect()
}

// -- version manifest --------------------------------------------------------

fn fetch_version_manifest(force: bool) -> Result<Vec<Value>, String> {
    static CACHE: OnceLock<Mutex<Option<Vec<Value>>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(None));
    if !force {
        if let Some(items) = cache.lock().unwrap().clone() {
            return Ok(items);
        }
    }
    let urls = [
        "https://piston-meta.mojang.com/mc/game/version_manifest_v2.json",
        "https://launchermeta.mojang.com/mc/game/version_manifest_v2.json",
    ];
    let mut last_error = String::new();
    for url in urls {
        match crate::net::http_get(url, 45) {
            Ok(raw) => match serde_json::from_slice::<Value>(&raw) {
                Ok(data) => {
                    if let Some(Value::Array(versions)) = data.get("versions") {
                        if !versions.is_empty() {
                            *cache.lock().unwrap() = Some(versions.clone());
                            return Ok(versions.clone());
                        }
                    }
                }
                Err(error) => last_error = error.to_string(),
            },
            Err(error) => last_error = error,
        }
    }
    if last_error.is_empty() {
        Ok(Vec::new())
    } else {
        Err(last_error)
    }
}

pub fn versions(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let _ = state;
    let force = arg_bool(args, 0);
    let (manifest, error) = match fetch_version_manifest(force) {
        Ok(items) => (items, String::new()),
        Err(error) => (Vec::new(), error),
    };
    let mut installed = crate::loaders::vanilla_versions(&mc_root_string());
    installed.sort_by(|a, b| version_key(b).cmp(&version_key(a)));
    let mut seen: HashSet<String> = HashSet::new();
    let mut entries: Vec<Value> = Vec::new();
    for entry in &manifest {
        let version_id = row_str(entry, "id");
        if version_id.is_empty() || !seen.insert(version_id.clone()) {
            continue;
        }
        let mut kind = row_str(entry, "type");
        if kind.is_empty() {
            kind = "release".to_string();
        }
        entries.push(json!({"id": version_id, "type": kind}));
    }
    for version_id in &installed {
        if !seen.contains(version_id) {
            entries.push(json!({"id": version_id, "type": "installed"}));
        }
    }
    Ok(json!({
        "versions": entries,
        "installed": installed,
        "error": error,
    }))
}

// -- loader builds -----------------------------------------------------------

fn quote_component(value: &str) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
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

fn get_json(url: &str, timeout_secs: u64) -> Result<Value, String> {
    let raw = crate::net::http_get(url, timeout_secs)?;
    serde_json::from_slice::<Value>(&raw).map_err(|error| error.to_string())
}

fn maven_versions(url: &str) -> Result<Vec<String>, String> {
    let raw = crate::net::http_get(url, 60)?;
    let text = String::from_utf8_lossy(&raw);
    let re = regex::Regex::new(
        r"(?is)<(?:[A-Za-z0-9_]+:)?version[^>]*>\s*([^<]+?)\s*</(?:[A-Za-z0-9_]+:)?version>",
    )
    .map_err(|error| error.to_string())?;
    let mut found = Vec::new();
    for capture in re.captures_iter(&text) {
        if let Some(value) = capture.get(1) {
            let trimmed = value.as_str().trim();
            if !trimmed.is_empty() {
                found.push(trimmed.to_string());
            }
        }
    }
    Ok(found)
}

fn prism_neoforge_builds(game_version: &str) -> Result<Vec<(String, String)>, String> {
    static CACHE: OnceLock<Mutex<Option<(Instant, Vec<Value>)>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(None));
    let entries = {
        let mut guard = cache.lock().unwrap();
        let fresh = guard
            .as_ref()
            .map(|(at, _)| at.elapsed().as_secs() <= PRISM_CACHE_SECONDS)
            .unwrap_or(false);
        if !fresh {
            let data = get_json(PRISM_NEOFORGE_INDEX, 30)?;
            let items = data
                .get("versions")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            if items.is_empty() {
                return Err("the Prism NeoForge index is empty".to_string());
            }
            *guard = Some((Instant::now(), items));
        }
        guard.as_ref().map(|(_, items)| items.clone()).unwrap_or_default()
    };
    let text = Value::Array(entries).to_string();
    let mut builds = crate::loaders::prism_filter_builds(&text, game_version);
    builds.truncate(MAX_BUILDS);
    Ok(builds)
}

fn fabric_builds(game_version: &str) -> Result<Vec<(String, String)>, String> {
    let url = format!("{FABRIC_META}/versions/loader/{}", quote_component(game_version));
    let data = get_json(&url, 60)?;
    Ok(crate::loaders::fabric_parse_builds(&data.to_string()))
}

fn quilt_builds(game_version: &str) -> Result<Vec<(String, String)>, String> {
    let url = format!("{QUILT_META}/versions/loader/{}", quote_component(game_version));
    let data = get_json(&url, 60)?;
    let mut builds = crate::loaders::quilt_parse_builds(&data.to_string());
    builds.truncate(MAX_BUILDS);
    Ok(builds)
}

fn forge_builds(game_version: &str) -> Result<Vec<(String, String)>, String> {
    let promotions = get_json(FORGE_PROMOTIONS, 60).unwrap_or_else(|_| json!({}));
    let mut picks: Vec<(String, String)> = Vec::new();
    if let Some(table) = promotions.get("promos").and_then(Value::as_object) {
        for channel in ["recommended", "latest"] {
            let key = format!("{game_version}-{channel}");
            let value = table.get(&key).map(|v| util::str_of(Some(v))).unwrap_or_default();
            if !value.is_empty() && !picks.iter().any(|(v, _)| *v == value) {
                picks.push((value.clone(), format!("{value}  \u{00b7} {channel}")));
            }
        }
    }
    if !picks.is_empty() {
        return Ok(picks);
    }
    let versions = maven_versions(FORGE_METADATA)?;
    let picked = crate::loaders::versions_of_game(versions, game_version);
    Ok(picked
        .into_iter()
        .take(MAX_BUILDS)
        .map(|value| (value.clone(), value))
        .collect())
}

fn neoforge_builds(game_version: &str) -> Result<Vec<(String, String)>, String> {
    if let Ok(prism) = prism_neoforge_builds(game_version) {
        if !prism.is_empty() {
            return Ok(prism);
        }
    }
    let legacy = crate::loaders::is_legacy_neoforge(game_version);
    let result: Result<Vec<(String, String)>, String> = if legacy {
        let versions = maven_versions(NEOFORGE_LEGACY_METADATA)?;
        let picked = crate::loaders::versions_of_game(versions, game_version);
        Ok(picked
            .into_iter()
            .take(MAX_BUILDS)
            .map(|value| (value.clone(), value))
            .collect())
    } else {
        let all = maven_versions(NEOFORGE_METADATA)?;
        let text = Value::Array(all.iter().map(|v| json!(v)).collect()).to_string();
        let pairs = crate::loaders::neoforge_from_maven(&text, game_version);
        Ok(pairs)
    };
    match result {
        Ok(pairs) if !pairs.is_empty() => Ok(pairs),
        Ok(_) => Ok(Vec::new()),
        Err(error) => Err(format!(
            "maven.neoforged.net is unreachable; check the connection or the proxy in Settings \u{2192} Network. ({error})"
        )),
    }
}

fn loader_builds(loader_key: &str, game_version: &str) -> Result<Vec<(String, String)>, String> {
    match loader_key {
        "fabric" => fabric_builds(game_version),
        "quilt" => quilt_builds(game_version),
        "forge" => forge_builds(game_version),
        _ => neoforge_builds(game_version),
    }
}

pub fn builds(_state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let loader_key = arg_str(args, 0);
    let game_version = arg_str(args, 1);
    match loader_builds(&loader_key, &game_version) {
        Ok(pairs) => Ok(json!({
            "builds": pairs
                .into_iter()
                .map(|(version, label)| json!({"version": version, "label": label}))
                .collect::<Vec<_>>(),
            "error": "",
            "note": "",
        })),
        Err(error) => Ok(json!({"builds": [], "error": error, "note": ""})),
    }
}

// -- default banner artwork --------------------------------------------------

fn urljoin(base: &str, value: &str) -> String {
    let value = value.trim();
    if value.contains("://") {
        return value.to_string();
    }
    if let Some(rest) = value.strip_prefix("//") {
        let scheme = base.split("://").next().unwrap_or("https");
        return format!("{scheme}://{rest}");
    }
    let origin = match base.find("://") {
        Some(index) => {
            let after = &base[index + 3..];
            match after.find('/') {
                Some(slash) => &base[..index + 3 + slash],
                None => base,
            }
        }
        None => "",
    };
    if value.starts_with('/') {
        return format!("{origin}{value}");
    }
    if base.ends_with('/') {
        return format!("{base}{value}");
    }
    match base.rfind('/') {
        Some(index) => format!("{}{}", &base[..=index], value),
        None => format!("{base}/{value}"),
    }
}

fn html_unescape(text: &str) -> String {
    let mut out = text.to_string();
    for (entity, ch) in [
        ("&amp;", "&"),
        ("&lt;", "<"),
        ("&gt;", ">"),
        ("&quot;", "\""),
        ("&#39;", "'"),
        ("&apos;", "'"),
    ] {
        out = out.replace(entity, ch);
    }
    out
}

fn banner_cached(version: &str) -> Option<PathBuf> {
    let base = crate::misc::banners_safe_name(version);
    let folder = config::banners_dir();
    for suffix in [".jpg", ".png", ".webp", ".gif"] {
        let path = folder.join(format!("{base}{suffix}"));
        if path.is_file() && fs::metadata(&path).map(|m| m.len() > 0).unwrap_or(false) {
            return Some(path);
        }
    }
    None
}

fn patch_note_entries() -> Vec<Value> {
    static NOTES: OnceLock<Mutex<Option<Vec<Value>>>> = OnceLock::new();
    static FAILED_AT: OnceLock<Mutex<Option<Instant>>> = OnceLock::new();
    let notes = NOTES.get_or_init(|| Mutex::new(None));
    let failed = FAILED_AT.get_or_init(|| Mutex::new(None));
    if let Some(items) = notes.lock().unwrap().clone() {
        return items;
    }
    if let Some(at) = *failed.lock().unwrap() {
        if at.elapsed() < Duration::from_secs(300) {
            return Vec::new();
        }
    }
    match get_json(
        "https://launchercontent.mojang.com/v2/javaPatchNotes.json",
        12,
    ) {
        Ok(data) => {
            let entries = data
                .get("entries")
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter(|item| item.is_object())
                        .cloned()
                        .collect::<Vec<Value>>()
                })
                .unwrap_or_default();
            *notes.lock().unwrap() = Some(entries.clone());
            entries
        }
        Err(_) => {
            *failed.lock().unwrap() = Some(Instant::now());
            Vec::new()
        }
    }
}

fn note_urls(version: &str) -> (String, String) {
    let entries = patch_note_entries();
    let wanted = version.trim().to_lowercase();
    let entry = entries.iter().find(|item| {
        row_str(item, "version").trim().to_lowercase() == wanted
    });
    let Some(entry) = entry else {
        return (String::new(), String::new());
    };
    let base = "https://launchercontent.mojang.com/v2/";
    let mut wide = String::new();
    let content_path = row_str(entry, "contentPath");
    if !content_path.is_empty() {
        if let Ok(note) = get_json(&urljoin(base, &content_path), 12) {
            let body = row_str(&note, "body");
            if let Ok(re) = regex::Regex::new(r#"(?i)<img[^>]+src=["']?([^"'\s>]+)"#) {
                for capture in re.captures_iter(&body) {
                    if let Some(value) = capture.get(1) {
                        let url = urljoin(base, &html_unescape(value.as_str()));
                        if !crate::misc::banners_suffix(&url).is_empty() {
                            wide = url;
                            break;
                        }
                    }
                }
            }
        }
    }
    let mut header = String::new();
    if let Some(image) = entry.get("image").and_then(Value::as_object) {
        let url = util::str_of(image.get("url"));
        if !url.is_empty() {
            header = urljoin(base, &url);
        }
    }
    (wide, header)
}

fn wiki_url(version: &str) -> String {
    let title = crate::misc::banners_wiki_title(version);
    let query = format!(
        "action=query&titles={}&prop=pageimages&pithumbsize=1600&format=json&formatversion=2&redirects=1",
        quote_plus(&title)
    );
    let url = format!("https://minecraft.wiki/api.php?{query}");
    let Ok(data) = get_json(&url, 12) else {
        return String::new();
    };
    if let Some(pages) = data
        .get("query")
        .and_then(|q| q.get("pages"))
        .and_then(Value::as_array)
    {
        for page in pages {
            if let Some(source) = page
                .get("thumbnail")
                .and_then(|t| t.get("source"))
                .and_then(Value::as_str)
            {
                if !source.is_empty() {
                    return source.to_string();
                }
            }
        }
    }
    String::new()
}

fn download_banner(url: &str, version: &str) -> Option<PathBuf> {
    let data = crate::net::http_get(url, 12).ok()?;
    if data.len() > 12 * 1024 * 1024 {
        return None;
    }
    let suffix = crate::misc::banners_sniff_suffix(&data);
    if suffix.is_empty() {
        return None;
    }
    let folder = config::banners_dir();
    fs::create_dir_all(&folder).ok()?;
    let safe = crate::misc::banners_safe_name(version);
    let target = folder.join(format!("{safe}{suffix}"));
    let temp = folder.join(format!("{safe}{suffix}.part"));
    fs::write(&temp, &data).ok()?;
    if fs::rename(&temp, &target).is_err() {
        let _ = fs::remove_file(&temp);
        return None;
    }
    Some(target)
}

fn default_banner(version: &str, log_fn: &dyn Fn(&str)) -> Option<PathBuf> {
    static RETRY_AFTER: OnceLock<Mutex<Option<Instant>>> = OnceLock::new();
    let retry = RETRY_AFTER.get_or_init(|| Mutex::new(None));
    let version = version.trim();
    if version.is_empty() {
        return None;
    }
    if let Some(path) = banner_cached(version) {
        return Some(path);
    }
    if let Some(at) = *retry.lock().unwrap() {
        if Instant::now() < at {
            return None;
        }
    }
    let (wide, header) = note_urls(version);
    let wiki = wiki_url(version);
    let candidates: Vec<String> = [wide, wiki, header]
        .into_iter()
        .filter(|url| !url.is_empty())
        .collect();
    for url in candidates {
        match download_banner(&url, version) {
            Some(path) => {
                *retry.lock().unwrap() = None;
                let host = url
                    .split("://")
                    .nth(1)
                    .and_then(|rest| rest.split('/').next())
                    .unwrap_or("");
                log_fn(&format!("Banner: {host} artwork for {version}."));
                return Some(path);
            }
            None => continue,
        }
    }
    *retry.lock().unwrap() = Some(Instant::now() + Duration::from_secs(120));
    log_fn(&format!("No artwork found for Minecraft {version}."));
    None
}

pub(crate) fn apply_default_banner(instance: &Value, version_id: &str, log_fn: &dyn Fn(&str)) {
    let Some(source) = default_banner(version_id, log_fn) else {
        return;
    };
    let root = instance_root(instance);
    if let Err(error) = set_profile_banner_file(&root, &source) {
        log_fn(&format!("WARNING: Could not set the default banner: {error}"));
    }
}

// -- profile file helpers ----------------------------------------------------

fn remove_matching_files(root: &Path, prefix: &str, suffixes: &[&str], skip: Option<&Path>) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_lowercase();
        if !name.starts_with(prefix) {
            continue;
        }
        let suffix = util::suffix_lower(&path);
        if !suffixes.contains(&suffix.as_str()) {
            continue;
        }
        if let Some(skip_path) = skip {
            let resolved = fs::canonicalize(&path).unwrap_or_else(|_| path.clone());
            if resolved == skip_path {
                continue;
            }
        }
        let _ = fs::remove_file(&path);
    }
}

fn copy_profile_asset(
    root: &Path,
    source: &Path,
    suffixes: &[&str],
    prefix: &str,
    field: &str,
) -> Result<(), String> {
    let suffix = util::suffix_lower(source);
    if !suffixes.contains(&suffix.as_str()) {
        return Err(format!("Invalid {field} format"));
    }
    if !source.is_file() {
        return Err("Source file not found".to_string());
    }
    let target = root.join(format!("{prefix}{suffix}"));
    let source_resolved = fs::canonicalize(source).unwrap_or_else(|_| source.to_path_buf());
    let target_like = if target.exists() {
        fs::canonicalize(&target).unwrap_or_else(|_| target.clone())
    } else {
        let root_resolved = fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
        root_resolved.join(format!("{prefix}{suffix}"))
    };
    remove_matching_files(root, &format!("{prefix}."), suffixes, Some(&target_like));
    if source_resolved != target_like {
        fs::copy(source, &target).map_err(|error| error.to_string())?;
    }
    if let Some(mut data) = state::read_instance(root) {
        if let Value::Object(map) = &mut data {
            map.insert(field.into(), json!(format!("{prefix}{suffix}")));
        }
        state::write_instance(root, &data);
    }
    Ok(())
}

fn set_profile_icon_file(root: &Path, source: &Path) -> Result<(), String> {
    copy_profile_asset(root, source, &ICON_SUFFIXES, "icon", "icon")
}

fn set_profile_banner_file(root: &Path, source: &Path) -> Result<(), String> {
    copy_profile_asset(root, source, &BANNER_SUFFIXES, "banner", "banner")
}

fn create_instance(name: &str, version_id: &str, ram: Option<i64>) -> Value {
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
    if let Some(ram) = ram {
        data.insert("ram".into(), json!(ram));
    }
    let value = Value::Object(data);
    state::write_instance(&root, &value);
    let mut created = match value {
        Value::Object(map) => map,
        other => {
            let mut map = Map::new();
            map.insert("value".into(), other);
            map
        }
    };
    created.insert("_root".into(), json!(root.to_string_lossy()));
    created.insert("_slug".into(), json!(slug));
    Value::Object(created)
}

fn inherit_setup(state: &Arc<AppState>, instance: &mut Value) {
    let defaults = state.core.lock().unwrap().default_game_options.clone();
    if let Some(value @ Value::Object(_)) = defaults {
        let normalized = state::normalize_defaults(Some(&value));
        if let Some(map) = instance.as_object_mut() {
            map.insert("game_defaults".into(), normalized);
        }
        let root = instance_root(instance);
        state::write_instance(&root, instance);
    }
}

fn find_loader_profile(loader_key: &str, game_version: &str, loader_version: &str) -> String {
    crate::loaders::find_loader_profile(
        loader_key,
        game_version,
        loader_version,
        &mc_root_string(),
        config::OS_NAME,
        config::ARCH,
    )
}

// -- create / cancel ---------------------------------------------------------

enum FlowErr {
    Cancelled,
    Error(String),
}

fn classify(error: String) -> FlowErr {
    if error == "Cancelled" {
        FlowErr::Cancelled
    } else {
        FlowErr::Error(error)
    }
}

fn is_cancelled(cancel: &Arc<AtomicBool>) -> bool {
    cancel.load(Ordering::SeqCst)
}

pub fn create(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let version_id = arg_str(args, 1).trim().to_string();
    if version_id.is_empty() {
        return Ok(json!({"ok": false, "error": "Select a Minecraft version first."}));
    }
    let mut name = arg_str(args, 0).trim().to_string();
    if name.is_empty() {
        name = version_id.clone();
    }
    let raw_loader = arg_str(args, 2);
    let loader_key = if raw_loader.is_empty() {
        None
    } else {
        Some(raw_loader)
    };
    let loader_version = arg_str(args, 3).trim().to_string();
    let icon_path = arg_str(args, 4);
    let banner_path = arg_str(args, 5);
    let template_id = arg_str(args, 6).trim().to_string();
    let icon_path = icon_path.trim().trim_matches('"').to_string();
    let banner_path = banner_path.trim().trim_matches('"').to_string();

    let label = loader_key
        .as_deref()
        .and_then(loader_label)
        .unwrap_or("")
        .to_string();

    let cancel = cancel_begin(state, "create");
    busy_event(state, "create", true);
    status(state, "create", &format!("Creating \"{name}\":"), false);
    log(state, &format!("Creating \"{name}\":"));

    let outcome: Result<Value, FlowErr> = (|| {
        if !version_installed(&version_id) {
            super::loaders::content_prepare_base(
                state,
                &version_id,
                "create",
                Some(cancel.as_ref()),
            )
            .map_err(classify)?;
        }
        if is_cancelled(&cancel) {
            return Err(FlowErr::Cancelled);
        }
        match super::loaders::content_ensure_java(state, &version_id, Some(cancel.as_ref())) {
            Ok(()) => {}
            Err(error) => match classify(error) {
                FlowErr::Cancelled => return Err(FlowErr::Cancelled),
                FlowErr::Error(detail) => log(
                    state,
                    &format!("WARNING: Java could not be prepared automatically: {detail}"),
                ),
            },
        }
        if is_cancelled(&cancel) {
            return Err(FlowErr::Cancelled);
        }
        let default_ram = state.core.lock().unwrap().default_ram;
        let mut instance = create_instance(&name, &version_id, Some(default_ram));
        inherit_setup(state, &mut instance);
        let root = instance_root(&instance);
        let template_dir = state.core.lock().unwrap().instance_template_dir.clone();
        if let Err(error) =
            apply_instance_template_folder(&template_dir, &instance_game_dir(&root))
        {
            log(
                state,
                &format!("WARNING: Could not copy the instance template folder: {error}"),
            );
        }
        if !icon_path.is_empty() {
            if let Err(error) = set_profile_icon_file(&root, Path::new(&icon_path)) {
                log(state, &format!("WARNING: Could not set icon: {error}"));
            }
        }
        if !banner_path.is_empty() {
            if let Err(error) = set_profile_banner_file(&root, Path::new(&banner_path)) {
                log(state, &format!("WARNING: Could not set banner: {error}"));
            }
        } else {
            apply_default_banner(&instance, &version_id, &|text| log(state, text));
        }
        let created_name = row_str(&instance, "name");
        let slug = row_str(&instance, "_slug");
        log(
            state,
            &format!(
                "Created profile \"{created_name}\" - {}",
                root.to_string_lossy()
            ),
        );
        let Some(loader_key) = loader_key.as_deref() else {
            apply_template(&template_id, &root, &mut instance);
            let message = format!("Created \"{created_name}\".");
            refresh_core(state, Some(&slug));
            emit_refresh(state, Some(&slug));
            let instance_summary = summarize(state, &instance);
            return Ok(json!({
                "ok": true,
                "message": message,
                "instance": instance_summary,
            }));
        };
        status(
            state,
            "create",
            &format!("Installing {label} {loader_version}:"),
            false,
        );
        let profile_result = super::loaders::content_install_loader(
            state,
            loader_key,
            &version_id,
            &loader_version,
            "create",
            Some(cancel.as_ref()),
        );
        let profile = match profile_result {
            Ok(profile) => profile,
            Err(error) => {
                let message = format!(
                    "Profile \"{created_name}\" was created, but the loader did not install: {error}. You can add it later from Loaders."
                );
                status(state, "create", &message, true);
                log(state, &format!("ERROR: {error}"));
                refresh_core(state, Some(&slug));
                emit_refresh(state, Some(&slug));
                let instance_summary = summarize(state, &instance);
                return Ok(json!({
                    "ok": true,
                    "partial": true,
                    "message": message,
                    "instance": instance_summary,
                }));
            }
        };
        if profile.is_empty() {
            let message = format!(
                "Profile \"{created_name}\" was created, but {label} {loader_version} produced no new profile. You can retry from Loaders."
            );
            status(state, "create", &message, true);
            log(state, "ERROR: no new profile appeared");
            refresh_core(state, Some(&slug));
            emit_refresh(state, Some(&slug));
            let instance_summary = summarize(state, &instance);
            return Ok(json!({
                "ok": true,
                "partial": true,
                "message": message,
                "instance": instance_summary,
            }));
        }
        if let Some(map) = instance.as_object_mut() {
            map.insert("version".into(), json!(profile));
        }
        apply_template(&template_id, &root, &mut instance);
        state::write_instance(&root, &instance);
        let message = format!("Created \"{created_name}\" with {label} {loader_version}.");
        status(state, "create", &message, false);
        log(state, &message);
        refresh_core(state, Some(&slug));
        emit_refresh(state, Some(&slug));
        let instance_summary = summarize(state, &instance);
        Ok(json!({
            "ok": true,
            "message": message,
            "instance": instance_summary,
        }))
    })();

    cancel_finish(state);
    busy_event(state, "create", false);
    progress(state, 0, 0);

    match outcome {
        Ok(value) => Ok(value),
        Err(FlowErr::Cancelled) => {
            status(state, "create", "Cancelled - no profile was created.", false);
            log(state, "Cancelled.");
            emit_refresh(state, None);
            Ok(json!({"ok": false, "cancelled": true, "error": "Cancelled"}))
        }
        Err(FlowErr::Error(error)) => {
            let message = format!("Could not install Minecraft {version_id}: {error}");
            status(state, "create", &message, true);
            log(state, &format!("ERROR: {message}"));
            emit_refresh(state, None);
            Ok(json!({"ok": false, "error": message}))
        }
    }
}

pub fn cancel(state: &Arc<AppState>, _args: &[Value]) -> Result<Value, String> {
    if cancel_request(state) {
        Ok(json!({"ok": true}))
    } else {
        Ok(json!({"ok": false}))
    }
}

// -- update profile ----------------------------------------------------------

fn game_running(slug: &str) -> bool {
    super::launch::is_instance_running(slug)
}

pub fn update_instance(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let mut instance = match clone_active(state) {
        Some(instance) => instance,
        None => return Ok(json!({"ok": false, "error": "Select a profile first."})),
    };
    let slug = row_str(&instance, "_slug");
    if game_running(&slug) {
        return Ok(json!({
            "ok": false,
            "error": "Close the game before editing the profile."
        }));
    }
    let version_id = arg_str(args, 1).trim().to_string();
    if version_id.is_empty() {
        return Ok(json!({"ok": false, "error": "Select a Minecraft version first."}));
    }
    let stored_name = row_str(&instance, "name");
    let mut name = arg_str(args, 0).trim().to_string();
    if name.is_empty() {
        name = if stored_name.is_empty() {
            version_id.clone()
        } else {
            stored_name.clone()
        };
    }
    let raw_loader = arg_str(args, 2);
    let loader_key = if raw_loader.is_empty() {
        None
    } else {
        Some(raw_loader)
    };
    if let Some(key) = loader_key.as_deref() {
        if loader_label(key).is_none() {
            return Ok(json!({"ok": false, "error": "Unknown mod loader."}));
        }
    }
    let loader_version = arg_str(args, 3).trim().to_string();
    if loader_key.is_some() && loader_version.is_empty() {
        return Ok(json!({"ok": false, "error": "Pick a loader build."}));
    }

    let current_version = row_str(&instance, "version");
    let current_base = {
        let base = instance_base_version(&instance);
        if base.is_empty() {
            current_version.clone()
        } else {
            base
        }
    };
    let current_loader = {
        let meta = version_meta(&current_version);
        match crate::versions::load_version(&meta, &mc_root_string()) {
            Ok(text) => {
                let detected = crate::versions::detect_loader(&text);
                if detected.is_empty() {
                    "any".to_string()
                } else {
                    detected
                }
            }
            Err(_) => "any".to_string(),
        }
    };
    let current_build = crate::instances::profile_loader_version(
        &current_version,
        &current_loader,
        &current_base,
    );
    let unchanged = version_id == current_base
        && loader_key.as_deref().unwrap_or("any") == current_loader
        && (loader_key.is_none() || loader_version.eq_ignore_ascii_case(&current_build));
    if unchanged {
        if name != stored_name {
            if let Some(map) = instance.as_object_mut() {
                map.insert("name".into(), json!(name));
            }
            let root = instance_root(&instance);
            state::write_instance(&root, &instance);
            refresh_core(state, Some(&slug));
            save_core(state);
            emit_refresh(state, Some(&slug));
            let message = format!("Renamed to \"{name}\".");
            status(state, "create", &message, false);
            return Ok(json!({
                "ok": true,
                "message": message,
                "state": super::profiles::state(state),
            }));
        }
        let message = "Profile settings are unchanged.".to_string();
        status(state, "create", &message, false);
        return Ok(json!({
            "ok": true,
            "message": message,
            "state": super::profiles::state(state),
        }));
    }

    let cancel = cancel_begin(state, "create");
    busy_event(state, "create", true);
    let old_name = row_str(&instance, "name");
    status(state, "create", &format!("Updating \"{old_name}\":"), false);
    log(state, &format!("Updating \"{old_name}\":"));

    let outcome: Result<Value, FlowErr> = (|| {
        if !version_installed(&version_id) {
            super::loaders::content_prepare_base(
                state,
                &version_id,
                "create",
                Some(cancel.as_ref()),
            )
            .map_err(classify)?;
        }
        if is_cancelled(&cancel) {
            return Err(FlowErr::Cancelled);
        }
        match super::loaders::content_ensure_java(state, &version_id, Some(cancel.as_ref())) {
            Ok(()) => {}
            Err(error) => match classify(error) {
                FlowErr::Cancelled => return Err(FlowErr::Cancelled),
                FlowErr::Error(detail) => log(
                    state,
                    &format!("WARNING: Java could not be prepared automatically: {detail}"),
                ),
            },
        }
        if is_cancelled(&cancel) {
            return Err(FlowErr::Cancelled);
        }
        let mut version = version_id.clone();
        let mut label = String::new();
        if let Some(key) = loader_key.as_deref() {
            label = loader_label(key).unwrap_or("").to_string();
            status(
                state,
                "create",
                &format!("Installing {label} {loader_version}:"),
                false,
            );
            let mut profile = find_loader_profile(key, &version_id, &loader_version);
            if !profile.is_empty() {
                log(
                    state,
                    &format!("Reusing existing {label} profile {profile}"),
                );
            } else {
                profile = super::loaders::content_install_loader(
                    state,
                    key,
                    &version_id,
                    &loader_version,
                    "create",
                    Some(cancel.as_ref()),
                )
                .map_err(classify)?;
            }
            if profile.is_empty() {
                return Err(FlowErr::Error(
                    "installer finished, but no new profile appeared".to_string(),
                ));
            }
            version = profile;
        }
        if let Some(map) = instance.as_object_mut() {
            map.insert("name".into(), json!(name));
            map.insert("version".into(), json!(version));
        }
        let root = instance_root(&instance);
        state::write_instance(&root, &instance);
        refresh_core(state, Some(&slug));
        save_core(state);
        emit_refresh(state, Some(&slug));
        let message = if loader_key.is_some() {
            format!("\"{name}\" now runs Minecraft {version_id} with {label} {loader_version}.")
        } else {
            format!("\"{name}\" now runs Minecraft {version_id}.")
        };
        status(state, "create", &message, false);
        log(state, &message);
        Ok(json!({
            "ok": true,
            "message": message,
            "state": super::profiles::state(state),
        }))
    })();

    cancel_finish(state);
    busy_event(state, "create", false);
    progress(state, 0, 0);

    match outcome {
        Ok(value) => Ok(value),
        Err(FlowErr::Cancelled) => {
            let message = "Cancelled - the profile was not changed.";
            status(state, "create", message, true);
            log(state, "Cancelled.");
            Ok(json!({
                "ok": false,
                "cancelled": true,
                "error": message,
            }))
        }
        Err(FlowErr::Error(error)) => {
            let message = format!("Could not update the profile: {error}");
            status(state, "create", &message, true);
            log(state, &format!("ERROR: {message}"));
            Ok(json!({"ok": false, "error": message}))
        }
    }
}

// -- build templates ---------------------------------------------------------

pub(crate) fn templates_dir() -> PathBuf {
    config::data_dir().join("templates")
}

/// A synthetic instance value for the content browser when it works on a
/// template instead of a real build. `_root` is the template folder, so the
/// regular Mods page downloads into `minecraft/mods` there and keeps its
/// installed content state next to `template.json`.
pub(crate) fn template_instance_info(id: &str) -> Option<(Value, String, String)> {
    let id = id.trim();
    if id.is_empty()
        || !id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
    {
        return None;
    }
    let root = templates_dir().join(id);
    if !root.is_dir() {
        return None;
    }
    let meta = fs::read_to_string(root.join("template.json"))
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .unwrap_or_else(|| json!({}));
    let base = meta
        .get("base")
        .map(|value| util::str_of(Some(value)))
        .unwrap_or_default();
    let raw_loader = meta
        .get("loader")
        .map(|value| util::str_of(Some(value)))
        .unwrap_or_default()
        .trim()
        .to_lowercase();
    let loader = match raw_loader.as_str() {
        "fabric" | "quilt" | "forge" | "neoforge" => raw_loader.clone(),
        _ => "any".to_string(),
    };
    let label = match loader.as_str() {
        "fabric" => "Fabric",
        "quilt" => "Quilt",
        "forge" => "Forge",
        "neoforge" => "NeoForge",
        _ => "Any loader",
    };
    let name = meta
        .get("name")
        .map(|value| util::str_of(Some(value)))
        .unwrap_or_default();
    let root_text = root.to_string_lossy().to_string();
    let slug = format!("tpl:{id}");
    let instance = json!({
        "_root": root_text,
        "_slug": slug,
        "slug": slug,
        "name": name,
        "base": base,
        "version": base,
        "loader": loader,
        "loader_label": label,
        "path": root_text,
        "_template": true,
    });
    let detected = if loader == "any" {
        "any".to_string()
    } else {
        loader.clone()
    };
    Some((instance, base, detected))
}

// -- instance template folder ------------------------------------------------

fn copy_missing_tree(source: &Path, target: &Path, copied: &mut usize) {
    let Ok(entries) = fs::read_dir(source) else {
        return;
    };
    let _ = fs::create_dir_all(target);
    for entry in entries.flatten() {
        let path = entry.path();
        let destination = target.join(entry.file_name());
        // Follow symlinks: the template folder may point at shared packs.
        let Ok(meta) = fs::metadata(&path) else {
            continue;
        };
        if meta.is_dir() {
            copy_missing_tree(&path, &destination, copied);
        } else if meta.is_file() && !destination.exists() {
            if let Some(parent) = destination.parent() {
                let _ = fs::create_dir_all(parent);
            }
            if fs::copy(&path, &destination).is_ok() {
                *copied += 1;
            }
        }
    }
}

/// Copy the contents of the instance template folder into a new build's game
/// folder. Existing files are kept, only missing ones are copied. Returns the
/// number of files copied; an empty path means no template folder is set.
pub fn apply_instance_template_folder(
    template_dir: &str,
    game_dir: &Path,
) -> Result<usize, String> {
    let trimmed = template_dir.trim().trim_matches('"');
    if trimmed.is_empty() {
        return Ok(0);
    }
    let source = Path::new(trimmed);
    if !source.is_dir() {
        return Err(format!("the template folder does not exist: {trimmed}"));
    }
    let mut copied = 0;
    copy_missing_tree(source, game_dir, &mut copied);
    Ok(copied)
}

pub fn set_instance_template_dir(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let path = arg_str(args, 0).trim().trim_matches('"').to_string();
    let (mut value, snapshot) = {
        let mut core = state.core.lock().unwrap();
        if !path.is_empty() && !Path::new(&path).is_dir() {
            (
                json!({"ok": false, "error": "Folder not found. Pick an existing folder."}),
                super::profiles::build_state(&core),
            )
        } else {
            core.instance_template_dir = path.clone();
            core.save();
            let message = if path.is_empty() {
                "Instance template folder cleared.".to_string()
            } else {
                format!("Instance template folder set to {path}.")
            };
            (
                json!({"ok": true, "message": message}),
                super::profiles::build_state(&core),
            )
        }
    };
    if let Some(map) = value.as_object_mut() {
        map.insert("state".into(), snapshot);
    }
    Ok(value)
}

pub fn pick_instance_template_dir(state: &Arc<AppState>) -> Result<Value, String> {
    match crate::dialog::pick_folder("Select the instance template folder") {
        Ok(path) if !path.trim().is_empty() => {
            set_instance_template_dir(state, &[json!(path)])
        }
        Ok(_) => Ok(json!({"ok": false, "cancelled": true})),
        Err(error) => Ok(json!({
            "ok": false,
            "error": format!("Could not open the folder picker: {error}")
        })),
    }
}

/// Copy the configured template folder into the selected build's game folder,
/// without touching files that are already there.
pub fn apply_instance_template_to_build(
    state: &Arc<AppState>,
    _args: &[Value],
) -> Result<Value, String> {
    let Some(instance) = clone_active(state) else {
        return Ok(json!({"ok": false, "error": "Select a build first."}));
    };
    let template_dir = state.core.lock().unwrap().instance_template_dir.clone();
    if template_dir.trim().is_empty() {
        return Ok(json!({
            "ok": false,
            "error": "Choose an instance template folder first."
        }));
    }
    if super::launch::is_instance_running(&row_str(&instance, "_slug")) {
        return Ok(json!({
            "ok": false,
            "error": "Close the game before copying template files into this build."
        }));
    }
    let root = instance_root(&instance);
    let name = row_str(&instance, "name");
    match apply_instance_template_folder(&template_dir, &instance_game_dir(&root)) {
        Ok(copied) => {
            let message = if copied == 0 {
                format!(
                    "No new files copied to \"{name}\" - the template files are already there."
                )
            } else {
                format!("Copied {copied} file(s) from the template folder to \"{name}\".")
            };
            log(state, &message);
            Ok(json!({"ok": true, "message": message, "copied": copied}))
        }
        Err(error) => Ok(json!({
            "ok": false,
            "error": format!("Could not copy the template folder: {error}")
        })),
    }
}

fn add_instance_dir_path(state: &Arc<AppState>, raw: &str) -> Value {
    let path = raw.trim().trim_matches('"').to_string();
    let changed = {
        let mut core = state.core.lock().unwrap();
        if path.is_empty() {
            return json!({"ok": false, "error": "Choose a folder first."});
        }
        let candidate = Path::new(&path);
        if !candidate.is_dir() {
            return json!({"ok": false, "error": "Folder not found. Pick an existing folder."});
        }
        let primary = config::instances_dir().to_string_lossy().to_lowercase();
        if path.to_lowercase() == primary
            || core
                .instance_dirs
                .iter()
                .any(|item| item.to_lowercase() == path.to_lowercase())
        {
            return json!({"ok": false, "error": "This folder is already in the list."});
        }
        core.instance_dirs.push(path.clone());
        core.save();
        let keep = core.selected_slug.clone();
        core.refresh_instances(Some(keep));
        true
    };
    if changed {
        emit_refresh(state, None);
    }
    let core = state.core.lock().unwrap();
    let mut value = json!({
        "ok": true,
        "message": format!("Added build folder {path}."),
    });
    if let Some(map) = value.as_object_mut() {
        map.insert("state".into(), super::profiles::build_state(&core));
    }
    value
}

pub fn add_instance_dir(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    Ok(add_instance_dir_path(state, &arg_str(args, 0)))
}

pub fn pick_instance_dir(state: &Arc<AppState>) -> Result<Value, String> {
    match crate::dialog::pick_folder("Select a folder with builds") {
        Ok(path) if !path.trim().is_empty() => Ok(add_instance_dir_path(state, &path)),
        Ok(_) => Ok(json!({"ok": false, "cancelled": true})),
        Err(error) => Ok(json!({
            "ok": false,
            "error": format!("Could not open the folder picker: {error}")
        })),
    }
}

pub fn remove_instance_dir(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let path = arg_str(args, 0).trim().to_lowercase();
    let changed = {
        let mut core = state.core.lock().unwrap();
        let before = core.instance_dirs.len();
        core.instance_dirs
            .retain(|item| item.trim().to_lowercase() != path);
        let changed = core.instance_dirs.len() != before;
        if changed {
            core.save();
            let keep = core.selected_slug.clone();
            core.refresh_instances(Some(keep));
        }
        changed
    };
    if changed {
        emit_refresh(state, None);
    }
    let core = state.core.lock().unwrap();
    let mut value = json!({"ok": true, "message": "Folder removed from the list."});
    if let Some(map) = value.as_object_mut() {
        map.insert("state".into(), super::profiles::build_state(&core));
    }
    Ok(value)
}

fn template_skip_set() -> HashSet<String> {
    [
        "saves",
        "backups",
        "logs",
        "crash-reports",
        "screenshots",
        ".nexigit",
    ]
    .iter()
    .map(|item| item.to_string())
    .collect()
}

fn template_mod_count(dir: &Path) -> usize {
    fs::read_dir(dir.join("minecraft").join("mods"))
        .map(|entries| {
            entries
                .flatten()
                .filter(|entry| entry.path().is_file())
                .count()
        })
        .unwrap_or(0)
}

pub fn build_templates(_state: &Arc<AppState>, _args: &[Value]) -> Result<Value, String> {
    let dir = templates_dir();
    let mut items: Vec<Value> = Vec::new();
    if let Ok(entries) = fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let meta_path = entry.path().join("template.json");
            let Ok(text) = fs::read_to_string(&meta_path) else {
                continue;
            };
            let Ok(value) = serde_json::from_str::<Value>(&text) else {
                continue;
            };
            items.push(value);
        }
    }
    items.sort_by(|a, b| {
        let left = row_str(b, "created");
        let right = row_str(a, "created");
        left.cmp(&right)
    });
    Ok(json!({"ok": true, "templates": items}))
}

pub fn rename_build_template(_state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let id = arg_str(args, 0).trim().to_string();
    let name = arg_str(args, 1).trim().to_string();
    if name.is_empty() {
        return Ok(json!({"ok": false, "error": "Enter a template name."}));
    }
    if id.is_empty()
        || !id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
    {
        return Ok(json!({"ok": false, "error": "Unknown template."}));
    }
    let dir = templates_dir();
    if let Ok(entries) = fs::read_dir(&dir) {
        for entry in entries.flatten() {
            if entry.file_name().to_string_lossy() == id {
                continue;
            }
            let Ok(text) = fs::read_to_string(entry.path().join("template.json")) else {
                continue;
            };
            let Ok(value) = serde_json::from_str::<Value>(&text) else {
                continue;
            };
            if row_str(&value, "name").trim().to_lowercase() == name.to_lowercase() {
                return Ok(json!({
                    "ok": false,
                    "error": "A template with this name already exists."
                }));
            }
        }
    }
    let target = dir.join(&id);
    let meta_path = target.join("template.json");
    let Ok(text) = fs::read_to_string(&meta_path) else {
        return Ok(json!({"ok": false, "error": "Template not found."}));
    };
    let Ok(mut value) = serde_json::from_str::<Value>(&text) else {
        return Ok(json!({"ok": false, "error": "The template file is damaged."}));
    };
    if let Some(map) = value.as_object_mut() {
        map.insert("name".into(), json!(name));
    }
    if let Err(error) = fs::write(&meta_path, value.to_string()) {
        return Ok(json!({
            "ok": false,
            "error": format!("Could not rename the template: {error}")
        }));
    }
    Ok(json!({
        "ok": true,
        "message": format!("Renamed to \"{name}\"."),
        "template": value
    }))
}

pub fn delete_build_template(_state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let id = arg_str(args, 0).trim().to_string();
    if id.is_empty()
        || !id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
    {
        return Ok(json!({"ok": false, "error": "Unknown template."}));
    }
    let target = templates_dir().join(&id);
    if !target.is_dir() {
        return Ok(json!({"ok": false, "error": "Template not found."}));
    }
    match fs::remove_dir_all(&target) {
        Ok(()) => Ok(json!({"ok": true, "message": "Template removed."})),
        Err(error) => Ok(json!({
            "ok": false,
            "error": format!("Could not remove the template: {error}")
        })),
    }
}

fn template_root_of(id: &str) -> Result<PathBuf, String> {
    let id = id.trim();
    if id.is_empty()
        || !id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
    {
        return Err("Unknown template.".to_string());
    }
    let root = templates_dir().join(id);
    if !root.is_dir() {
        return Err("Template not found.".to_string());
    }
    Ok(root)
}

fn template_update_mod_count(root: &Path) {
    let meta_path = root.join("template.json");
    let Ok(text) = fs::read_to_string(&meta_path) else {
        return;
    };
    let Ok(mut value) = serde_json::from_str::<Value>(&text) else {
        return;
    };
    let count = template_mod_count(root);
    if let Some(map) = value.as_object_mut() {
        map.insert("mods".into(), json!(count));
    }
    let _ = fs::write(&meta_path, value.to_string());
}

fn template_game_subdir(root: &Path, kind: &str) -> Option<PathBuf> {
    let game = root.join("minecraft");
    match kind {
        "mods" => Some(game.join("mods")),
        "resourcepacks" => Some(game.join("resourcepacks")),
        "shaderpacks" => Some(game.join("shaderpacks")),
        "config" => Some(game.join("config")),
        _ => None,
    }
}

fn template_list_names(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(dir)
        .map(|entries| {
            entries
                .flatten()
                .map(|entry| entry.file_name().to_string_lossy().to_string())
                .collect()
        })
        .unwrap_or_default();
    names.sort_by_key(|name| name.to_lowercase());
    names
}

fn template_copy_entry(root: &Path, kind: &str, source: &Path) -> Result<String, String> {
    if kind == "options" {
        if !source.is_file() {
            return Err("Choose an options.txt file.".to_string());
        }
        let dest = root.join("minecraft").join("options.txt");
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        fs::copy(source, &dest).map_err(|error| error.to_string())?;
        return Ok("options.txt".to_string());
    }
    let Some(dir) = template_game_subdir(root, kind) else {
        return Err("Unknown template section.".to_string());
    };
    fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    let name = source
        .file_name()
        .map(|value| value.to_string_lossy().to_string())
        .unwrap_or_default();
    if name.is_empty() {
        return Err("Nothing to add.".to_string());
    }
    let dest = dir.join(&name);
    if source.is_dir() {
        copy_dir_tree(source, &dest, None)?;
    } else if source.is_file() {
        fs::copy(source, &dest).map_err(|error| error.to_string())?;
    } else {
        return Err("The selected item was not found.".to_string());
    }
    if kind == "mods" {
        template_update_mod_count(root);
    }
    Ok(name)
}

/// Create an empty build template that can be filled from the launcher:
/// mods, resource packs, shader packs, configs and options.txt.
pub fn create_build_template(_state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let name = arg_str(args, 0).trim().to_string();
    if name.is_empty() {
        return Ok(json!({"ok": false, "error": "Enter a template name."}));
    }
    if name.chars().count() > 48 {
        return Ok(json!({"ok": false, "error": "The template name is too long."}));
    }
    let dir = templates_dir();
    if let Err(error) = fs::create_dir_all(&dir) {
        return Ok(json!({"ok": false, "error": format!("Could not create templates folder: {error}")}));
    }
    if let Ok(entries) = fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let meta_path = entry.path().join("template.json");
            let Ok(text) = fs::read_to_string(&meta_path) else {
                continue;
            };
            let Ok(value) = serde_json::from_str::<Value>(&text) else {
                continue;
            };
            if row_str(&value, "name").trim().to_lowercase() == name.to_lowercase() {
                return Ok(json!({
                    "ok": false,
                    "error": "A template with this name already exists."
                }));
            }
        }
    }
    let id = format!("tpl-{}", chrono::Local::now().format("%Y%m%d%H%M%S%3f"));
    let root = dir.join(&id);
    for sub in ["mods", "resourcepacks", "shaderpacks", "config"] {
        if let Err(error) = fs::create_dir_all(root.join("minecraft").join(sub)) {
            let _ = fs::remove_dir_all(&root);
            return Ok(json!({"ok": false, "error": format!("Could not create the template: {error}")}));
        }
    }
    let meta = json!({
        "id": id,
        "name": name,
        "source": "",
        "created": chrono::Local::now().format("%Y-%m-%dT%H:%M:%S").to_string(),
        "base": "",
        "loader": "any",
        "loader_version": "",
        "loader_label": "Any loader",
        "mods": 0,
    });
    if let Err(error) = fs::write(root.join("template.json"), meta.to_string()) {
        let _ = fs::remove_dir_all(&root);
        return Ok(json!({"ok": false, "error": format!("Could not write the template: {error}")}));
    }
    Ok(json!({
        "ok": true,
        "message": format!("Created template \"{name}\"."),
        "template": meta
    }))
}

pub fn build_template_details(_state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let id = arg_str(args, 0).trim().to_string();
    let root = match template_root_of(&id) {
        Ok(root) => root,
        Err(error) => return Ok(json!({"ok": false, "error": error})),
    };
    let meta = fs::read_to_string(root.join("template.json"))
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .unwrap_or_else(|| json!({}));
    let mut files = Map::new();
    for kind in ["mods", "resourcepacks", "shaderpacks", "config"] {
        let dir = root.join("minecraft").join(kind);
        files.insert(kind.into(), json!(template_list_names(&dir)));
    }
    let options_path = root.join("minecraft").join("options.txt");
    let options = fs::read_to_string(&options_path).unwrap_or_default();
    let defaults = template_game_defaults(&root, &meta);
    Ok(json!({
        "ok": true,
        "id": id,
        "meta": meta,
        "files": files,
        "options": options,
        "options_exists": options_path.is_file(),
        "defaults": defaults,
        "path": root.to_string_lossy()
    }))
}

fn template_game_defaults(root: &Path, meta: &Value) -> Value {
    let stored = meta
        .get("game_defaults")
        .cloned()
        .or_else(|| {
            state::read_instance(root)
                .and_then(|data| data.get("game_defaults").cloned())
        });
    state::normalize_defaults(stored.as_ref())
}

/// Merge the options.txt sliders into the template's options.txt. Other
/// options already stored in the template are preserved.
pub fn template_save_defaults(_state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let id = arg_str(args, 0).trim().to_string();
    let root = match template_root_of(&id) {
        Ok(root) => root,
        Err(error) => return Ok(json!({"ok": false, "error": error})),
    };
    let data = state::normalize_defaults(arg(args, 1));
    let game_dir = root.join("minecraft");
    let options_path = game_dir.join("options.txt");
    let raw = fs::read_to_string(&options_path).unwrap_or_default();
    let (text, _changed) = crate::extras::game_options_merge_text(&raw, &data.to_string());
    if let Err(error) = fs::create_dir_all(&game_dir) {
        return Ok(json!({
            "ok": false,
            "error": format!("Could not create the template folder: {error}")
        }));
    }
    if let Err(error) = fs::write(&options_path, text.as_bytes()) {
        return Ok(json!({
            "ok": false,
            "error": format!("Could not save options.txt: {error}")
        }));
    }
    let meta_path = root.join("template.json");
    if let Ok(text) = fs::read_to_string(&meta_path) {
        if let Ok(mut value) = serde_json::from_str::<Value>(&text) {
            if let Some(map) = value.as_object_mut() {
                map.insert("game_defaults".into(), data.clone());
            }
            let _ = fs::write(&meta_path, value.to_string());
        }
    }
    Ok(json!({
        "ok": true,
        "message": "options.txt saved in the template.",
        "defaults": data
    }))
}

/// Store the Minecraft version and loader a template targets. Modrinth
/// search and downloads use these to pick compatible files.
pub fn template_set_meta(_state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let id = arg_str(args, 0).trim().to_string();
    let root = match template_root_of(&id) {
        Ok(root) => root,
        Err(error) => return Ok(json!({"ok": false, "error": error})),
    };
    let base = arg_str(args, 1).trim().to_string();
    let raw_loader = arg_str(args, 2).trim().to_lowercase();
    let loader = match raw_loader.as_str() {
        "fabric" | "quilt" | "forge" | "neoforge" | "vanilla" => raw_loader.clone(),
        _ => "any".to_string(),
    };
    let label = match loader.as_str() {
        "fabric" => "Fabric",
        "quilt" => "Quilt",
        "forge" => "Forge",
        "neoforge" => "NeoForge",
        "vanilla" => "Vanilla",
        _ => "Any loader",
    };
    let meta_path = root.join("template.json");
    let Ok(text) = fs::read_to_string(&meta_path) else {
        return Ok(json!({"ok": false, "error": "Template not found."}));
    };
    let Ok(mut value) = serde_json::from_str::<Value>(&text) else {
        return Ok(json!({"ok": false, "error": "The template file is damaged."}));
    };
    if let Some(map) = value.as_object_mut() {
        map.insert("base".into(), json!(base));
        map.insert("loader".into(), json!(loader));
        map.insert("loader_label".into(), json!(label));
    }
    if let Err(error) = fs::write(&meta_path, value.to_string()) {
        return Ok(json!({
            "ok": false,
            "error": format!("Could not save the template: {error}")
        }));
    }
    Ok(json!({
        "ok": true,
        "message": "Template version and loader saved.",
        "template": value
    }))
}

fn template_kind(raw: &str) -> &'static str {
    match raw.trim().to_lowercase().as_str() {
        "resourcepack" => "resourcepack",
        "shader" => "shader",
        _ => "mod",
    }
}

fn template_modrinth_filters(meta: &Value, kind: &str) -> (String, String) {
    let game = row_str(meta, "base").trim().to_string();
    let raw_loader = row_str(meta, "loader").trim().to_lowercase();
    let loader = if kind == "mod" && !raw_loader.is_empty()
        && raw_loader != "any" && raw_loader != "vanilla"
    {
        raw_loader
    } else {
        "any".to_string()
    };
    (game, loader)
}

/// Search Modrinth for content that can be added to a template.
pub fn template_search(_state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let id = arg_str(args, 0).trim().to_string();
    let root = match template_root_of(&id) {
        Ok(root) => root,
        Err(error) => return Ok(json!({"ok": false, "hits": [], "error": error})),
    };
    let meta = fs::read_to_string(root.join("template.json"))
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .unwrap_or_else(|| json!({}));
    let kind = template_kind(&arg_str(args, 1));
    let query = arg_str(args, 2);
    let (game, loader) = template_modrinth_filters(&meta, kind);
    match super::content::search_modrinth(&query, &game, &loader, kind, 0) {
        Ok((hits, total)) => {
            let mapped: Vec<Value> = hits
                .iter()
                .map(|hit| super::content::search_hit(hit, kind, "modrinth"))
                .collect();
            Ok(json!({
                "ok": true,
                "hits": mapped,
                "total": total,
                "kind": kind,
                "game": game,
                "loader": loader,
                "error": ""
            }))
        }
        Err(error) => Ok(json!({
            "ok": false,
            "hits": [],
            "total": 0,
            "kind": kind,
            "game": game,
            "loader": loader,
            "error": format!("Search failed: {error}")
        })),
    }
}

/// Download a Modrinth project (with required dependencies for mods) straight
/// into the template's minecraft folder.
pub fn template_install_modrinth(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let id = arg_str(args, 0).trim().to_string();
    let root = match template_root_of(&id) {
        Ok(root) => root,
        Err(error) => return Ok(json!({"ok": false, "error": error})),
    };
    let kind = template_kind(&arg_str(args, 1));
    let project_id = arg_str(args, 2);
    let slug = arg_str(args, 3);
    let title = arg_str(args, 4);
    let version_id = arg_str(args, 5);
    if project_id.trim().is_empty() {
        return Ok(json!({"ok": false, "error": "Unknown Modrinth project."}));
    }
    let meta = fs::read_to_string(root.join("template.json"))
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .unwrap_or_else(|| json!({}));
    let (game, loader) = template_modrinth_filters(&meta, kind);
    let label = if title.trim().is_empty() { slug.clone() } else { title.clone() };
    let where_text = if game.is_empty() {
        "any Minecraft version".to_string()
    } else {
        format!("Minecraft {game}")
    };
    busy_event(state, "mods", true);
    let result: Result<Value, String> = (|| {
        let versions = super::content::content_versions(
            "modrinth",
            &project_id,
            &game,
            &loader,
            kind,
        )?;
        if versions.is_empty() {
            let suffix = if kind == "mod" && loader != "any" {
                format!(" ({loader})")
            } else {
                String::new()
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
                .find(|version| row_str(version, "id") == version_id)
            {
                Some(found) => found.clone(),
                None => {
                    return Ok(json!({
                        "ok": false,
                        "error": "That file version is not available for this template.",
                    }));
                }
            }
        };
        if kind == "mod" {
            let mods_dir = root.join("minecraft").join("mods");
            fs::create_dir_all(&mods_dir).map_err(|error| error.to_string())?;
            let mut pending: std::collections::VecDeque<Value> = std::collections::VecDeque::new();
            pending.push_back(selected);
            let mut handled: HashSet<String> = HashSet::new();
            let mut installed: Vec<String> = Vec::new();
            while !pending.is_empty() && handled.len() < 25 {
                let version = pending.pop_front().unwrap();
                let mut project = row_str(&version, "project_id");
                if project.is_empty() {
                    project = project_id.clone();
                }
                if handled.contains(&project) {
                    continue;
                }
                handled.insert(project.clone());
                let Some(file) = super::content::primary_file(&version) else {
                    continue;
                };
                let raw_name = {
                    let value = row_str(&file, "filename");
                    if value.is_empty() { "mod.jar".to_string() } else { value }
                };
                let target_name = crate::text_utils::safe_filename(&raw_name);
                let target = mods_dir.join(&target_name);
                if target.is_file() {
                    installed.push(format!("{target_name} (already in mods)"));
                } else {
                    status(state, "mods", &format!("Downloading {target_name}…"), false);
                    let url = row_str(&file, "url");
                    let size = file.get("size").and_then(Value::as_u64);
                    crate::net::download_file(&url, &target, size, None, 180, |_, _| {})
                        .map_err(|error| error.to_string())?;
                    installed.push(target_name);
                }
                for dep in super::content::required_dependencies(&version) {
                    if let Some(dep_version) =
                        super::content::resolve_dependency(&dep, &game, &loader)
                    {
                        pending.push_back(dep_version);
                    }
                }
            }
            template_update_mod_count(&root);
            if !installed.is_empty() {
                let message = format!("Installed: {}", installed.join(", "));
                status(state, "mods", &message, false);
                return Ok(json!({"ok": true, "message": message}));
            }
            return Ok(json!({
                "ok": false,
                "error": "No downloadable files found for this mod.",
            }));
        }
        let folder_name = if kind == "resourcepack" { "resourcepacks" } else { "shaderpacks" };
        let folder = root.join("minecraft").join(folder_name);
        fs::create_dir_all(&folder).map_err(|error| error.to_string())?;
        let Some(file) = super::content::primary_file(&selected) else {
            return Ok(json!({
                "ok": false,
                "error": format!("This {label} has no downloadable file."),
            }));
        };
        let raw_name = {
            let value = row_str(&file, "filename");
            if value.is_empty() { "pack.zip".to_string() } else { value }
        };
        let target_name = crate::text_utils::safe_filename(&raw_name);
        let target = folder.join(&target_name);
        let message = if target.is_file() {
            format!("{target_name} is already in the template.")
        } else {
            status(state, "mods", &format!("Downloading {target_name}…"), false);
            let url = row_str(&file, "url");
            let size = file.get("size").and_then(Value::as_u64);
            crate::net::download_file(&url, &target, size, None, 180, |_, _| {})
                .map_err(|error| error.to_string())?;
            format!("Installed {target_name} into the template.")
        };
        status(state, "mods", &message, false);
        Ok(json!({"ok": true, "message": message}))
    })();
    busy_event(state, "mods", false);
    match result {
        Ok(value) => Ok(value),
        Err(error) => {
            let message = format!("Install failed: {error}");
            status(state, "mods", &message, true);
            Ok(json!({"ok": false, "error": message}))
        }
    }
}

fn template_pick_and_add(
    args: &[Value],
    title: &str,
    filters: &[(&str, &str)],
    default_ext: &str,
    kind: &str,
) -> Value {
    let id = arg_str(args, 0).trim().to_string();
    let root = match template_root_of(&id) {
        Ok(root) => root,
        Err(error) => return json!({"ok": false, "error": error}),
    };
    let picked = match crate::dialog::pick_file(title, filters, default_ext) {
        Ok(path) => path,
        Err(error) => {
            return json!({"ok": false, "error": format!("Could not open the file picker: {error}")})
        }
    };
    if picked.trim().is_empty() {
        return json!({"ok": false, "cancelled": true});
    }
    match template_copy_entry(&root, kind, Path::new(&picked)) {
        Ok(name) => json!({
            "ok": true,
            "message": format!("Added {name} to the template."),
            "file": name
        }),
        Err(error) => json!({"ok": false, "error": format!("Could not add the file: {error}")}),
    }
}

pub fn template_add_mod(_state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    Ok(template_pick_and_add(
        args,
        "Add a mod to the template",
        &[("Mod files", "*.jar"), ("All files", "*.*")],
        "jar",
        "mods",
    ))
}

pub fn template_add_pack(_state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let kind = arg_str(args, 1).trim().to_string();
    if kind != "resourcepacks" && kind != "shaderpacks" {
        return Ok(json!({"ok": false, "error": "Unknown template section."}));
    }
    let title = if kind == "resourcepacks" {
        "Add a resource pack (.zip)"
    } else {
        "Add a shader pack (.zip)"
    };
    Ok(template_pick_and_add(
        args,
        title,
        &[("Zip archives", "*.zip"), ("All files", "*.*")],
        "zip",
        &kind,
    ))
}

pub fn template_add_pack_folder(_state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let kind = arg_str(args, 1).trim().to_string();
    if kind != "resourcepacks" && kind != "shaderpacks" {
        return Ok(json!({"ok": false, "error": "Unknown template section."}));
    }
    let id = arg_str(args, 0).trim().to_string();
    let root = match template_root_of(&id) {
        Ok(root) => root,
        Err(error) => return Ok(json!({"ok": false, "error": error})),
    };
    let title = if kind == "resourcepacks" {
        "Choose a resource pack folder"
    } else {
        "Choose a shader pack folder"
    };
    let picked = match crate::dialog::pick_folder(title) {
        Ok(path) => path,
        Err(error) => {
            return Ok(json!({
                "ok": false,
                "error": format!("Could not open the folder picker: {error}")
            }))
        }
    };
    if picked.trim().is_empty() {
        return Ok(json!({"ok": false, "cancelled": true}));
    }
    match template_copy_entry(&root, &kind, Path::new(&picked)) {
        Ok(name) => Ok(json!({
            "ok": true,
            "message": format!("Added folder {name} to the template."),
            "file": name
        })),
        Err(error) => Ok(json!({"ok": false, "error": format!("Could not add the folder: {error}")})),
    }
}

pub fn template_add_config(_state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    Ok(template_pick_and_add(
        args,
        "Add a config file to the template",
        &[("Config files", "*.cfg;*.conf;*.json;*.toml;*.txt;*.yaml;*.yml;*.properties"), ("All files", "*.*")],
        "",
        "config",
    ))
}

pub fn template_import_options(_state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let result = template_pick_and_add(
        args,
        "Choose options.txt",
        &[("options.txt", "*.txt"), ("All files", "*.*")],
        "txt",
        "options",
    );
    if result.get("ok").and_then(Value::as_bool) == Some(true) {
        let id = arg_str(args, 0).trim().to_string();
        if let Ok(root) = template_root_of(&id) {
            let meta_path = root.join("template.json");
            if let Ok(text) = fs::read_to_string(&meta_path) {
                if let Ok(mut value) = serde_json::from_str::<Value>(&text) {
                    if let Some(map) = value.as_object_mut() {
                        map.remove("game_defaults");
                    }
                    let _ = fs::write(&meta_path, value.to_string());
                }
            }
        }
    }
    Ok(result)
}

pub fn template_save_options(_state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let id = arg_str(args, 0).trim().to_string();
    let root = match template_root_of(&id) {
        Ok(root) => root,
        Err(error) => return Ok(json!({"ok": false, "error": error})),
    };
    let text = arg_str(args, 1).replace("\r\n", "\n");
    let dest = root.join("minecraft").join("options.txt");
    if let Some(parent) = dest.parent() {
        if let Err(error) = fs::create_dir_all(parent) {
            return Ok(json!({"ok": false, "error": format!("Could not save options.txt: {error}")}));
        }
    }
    match fs::write(&dest, text.as_bytes()) {
        Ok(()) => Ok(json!({"ok": true, "message": "options.txt saved in the template."})),
        Err(error) => Ok(json!({"ok": false, "error": format!("Could not save options.txt: {error}")})),
    }
}

pub fn template_remove_entry(_state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let id = arg_str(args, 0).trim().to_string();
    let kind = arg_str(args, 1).trim().to_string();
    let name = arg_str(args, 2).trim().to_string();
    let root = match template_root_of(&id) {
        Ok(root) => root,
        Err(error) => return Ok(json!({"ok": false, "error": error})),
    };
    if kind == "options" {
        let target = root.join("minecraft").join("options.txt");
        if target.is_file() {
            let _ = fs::remove_file(&target);
        }
        return Ok(json!({"ok": true, "message": "options.txt removed from the template."}));
    }
    let Some(dir) = template_game_subdir(&root, &kind) else {
        return Ok(json!({"ok": false, "error": "Unknown template section."}));
    };
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.contains('/')
        || name.contains('\\')
    {
        return Ok(json!({"ok": false, "error": "Invalid file name."}));
    }
    let target = dir.join(&name);
    if !target.exists() {
        return Ok(json!({"ok": false, "error": "That file is no longer in the template."}));
    }
    let result = if target.is_dir() {
        fs::remove_dir_all(&target)
    } else {
        fs::remove_file(&target)
    };
    if let Err(error) = result {
        return Ok(json!({"ok": false, "error": format!("Could not remove {name}: {error}")}));
    }
    if kind == "mods" {
        template_update_mod_count(&root);
    }
    Ok(json!({"ok": true, "message": format!("Removed {name} from the template.")}))
}

pub fn template_open_folder(_state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let id = arg_str(args, 0).trim().to_string();
    let root = match template_root_of(&id) {
        Ok(root) => root,
        Err(error) => return Ok(json!({"ok": false, "error": error})),
    };
    let target = root.join("minecraft");
    util::open_in_system(&target);
    Ok(json!({"ok": true}))
}

pub fn save_build_template(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let Some(instance) = clone_active(state) else {
        return Ok(json!({"ok": false, "error": "Select a build first."}));
    };
    let root = instance_root(&instance);
    let source_name = row_str(&instance, "name");
    let requested = arg_str(args, 0).trim().to_string();
    let name = if requested.is_empty() {
        source_name.clone()
    } else {
        requested
    };
    let summary = {
        let core = state.core.lock().unwrap();
        super::profiles::summarize(&core, &instance)
    };
    let dir = templates_dir();
    if let Err(error) = fs::create_dir_all(&dir) {
        return Ok(json!({"ok": false, "error": format!("Could not create templates folder: {error}")}));
    }
    // Saving a template with the same name replaces the previous one.
    if let Ok(entries) = fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let meta_path = entry.path().join("template.json");
            let Ok(text) = fs::read_to_string(&meta_path) else {
                continue;
            };
            let Ok(value) = serde_json::from_str::<Value>(&text) else {
                continue;
            };
            if row_str(&value, "name").trim().to_lowercase() == name.trim().to_lowercase() {
                let _ = fs::remove_dir_all(entry.path());
            }
        }
    }
    let id = format!("tpl-{}", chrono::Local::now().format("%Y%m%d%H%M%S%3f"));
    let target = dir.join(&id);
    let skip = template_skip_set();
    if let Err(error) = copy_dir_tree(
        &instance_game_dir(&root),
        &instance_game_dir(&target),
        Some(&skip),
    ) {
        let _ = fs::remove_dir_all(&target);
        return Ok(json!({"ok": false, "error": format!("Could not save the template: {error}")}));
    }
    // Copy the profile settings and root assets (icon, banner) next to the
    // game files, but never the old instance identity fields.
    if let Ok(entries) = fs::read_dir(&root) {
        for entry in entries.flatten() {
            let item_name = entry.file_name().to_string_lossy().to_string();
            if item_name == "minecraft" || item_name == "template.json" {
                continue;
            }
            if skip.contains(&item_name.to_lowercase()) {
                continue;
            }
            let path = entry.path();
            if path.is_file() {
                let _ = fs::copy(&path, target.join(&item_name));
            }
        }
    }
    let mut meta = json!({
        "id": id,
        "name": name,
        "source": source_name,
        "created": chrono::Local::now().format("%Y-%m-%dT%H:%M:%S").to_string(),
        "base": summary.get("base").cloned().unwrap_or(json!("")),
        "loader": summary.get("loader").cloned().unwrap_or(json!("any")),
        "loader_version": summary.get("loader_version").cloned().unwrap_or(json!("")),
        "loader_label": summary.get("loader_label").cloned().unwrap_or(json!("Vanilla")),
        "mods": template_mod_count(&target),
    });
    if let Some(defaults) = instance.get("game_defaults") {
        if !defaults.is_null() {
            meta["game_defaults"] = defaults.clone();
        }
    }
    if let Err(error) = fs::write(target.join("template.json"), meta.to_string()) {
        let _ = fs::remove_dir_all(&target);
        return Ok(json!({"ok": false, "error": format!("Could not write the template: {error}")}));
    }
    let message = format!("Saved \"{name}\" as a build template.");
    Ok(json!({"ok": true, "message": message, "template": meta}))
}

/* Copy the saved template's game files (mods, configs, resource packs) and
   profile settings into a freshly created build. The new build keeps its own
   name, slug, version and playtime. */
fn apply_template(template_id: &str, root: &Path, instance: &mut Value) {
    if template_id.is_empty()
        || !template_id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
    {
        return;
    }
    let tpl_root = templates_dir().join(template_id);
    if !tpl_root.is_dir() {
        return;
    }
    let skip = template_skip_set();
    let _ = copy_dir_tree(
        &tpl_root.join("minecraft"),
        &instance_game_dir(root),
        Some(&skip),
    );
    if let Ok(entries) = fs::read_dir(&tpl_root) {
        for entry in entries.flatten() {
            let item_name = entry.file_name().to_string_lossy().to_string();
            if item_name == "instance.json" || item_name == "template.json" || item_name == "minecraft" {
                continue;
            }
            let path = entry.path();
            if path.is_file() {
                let _ = fs::copy(&path, root.join(&item_name));
            }
        }
    }
    let tpl_data = state::read_instance(&tpl_root).unwrap_or_else(|| json!({}));
    let tpl_meta = fs::read_to_string(tpl_root.join("template.json"))
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .unwrap_or_else(|| json!({}));
    if let Some(map) = instance.as_object_mut() {
        for key in [
            "ram",
            "java_args",
            "pre_commands",
            "game_defaults",
            "auto_backup",
            "account",
            "icon",
            "banner",
        ] {
            if let Some(value) = tpl_data.get(key) {
                map.insert(key.into(), value.clone());
            }
        }
        if let Some(value) = tpl_meta.get("game_defaults") {
            map.insert("game_defaults".into(), value.clone());
        }
    }
    state::write_instance(root, instance);
}

// -- duplicate profile -------------------------------------------------------

fn copy_dir_tree(
    source: &Path,
    target: &Path,
    skip_top: Option<&HashSet<String>>,
) -> Result<(), String> {
    fs::create_dir_all(target).map_err(|error| error.to_string())?;
    let entries = fs::read_dir(source).map_err(|error| error.to_string())?;
    for entry in entries {
        let entry = entry.map_err(|error| error.to_string())?;
        let name = entry.file_name().to_string_lossy().to_string();
        if let Some(skip) = skip_top {
            if skip.contains(&name.to_lowercase()) {
                continue;
            }
        }
        let path = entry.path();
        let destination = target.join(&name);
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.is_dir() {
            copy_dir_tree(&path, &destination, None)?;
        } else if meta.is_file() {
            fs::copy(&path, &destination).map_err(|error| error.to_string())?;
        }
    }
    Ok(())
}

fn duplicate_instance(root: &Path) -> Result<Value, String> {
    let data = state::read_instance(root).unwrap_or_else(|| json!({}));
    let base_name = {
        let stored = row_str(&data, "name");
        if stored.is_empty() {
            root.file_name()
                .map(|name| name.to_string_lossy().to_string())
                .unwrap_or_default()
        } else {
            stored
        }
    };
    let name = format!("{base_name} (copy)");
    let instances_dir = config::instances_dir();
    fs::create_dir_all(&instances_dir).map_err(|error| error.to_string())?;
    let taken: Vec<String> = fs::read_dir(&instances_dir)
        .map(|entries| {
            entries
                .flatten()
                .filter(|entry| entry.path().is_dir())
                .map(|entry| entry.file_name().to_string_lossy().to_string())
                .collect()
        })
        .unwrap_or_default();
    let slug = crate::instances::instance_slug(&name, taken);
    let target = instances_dir.join(&slug);
    let skip: HashSet<String> = [
        "saves",
        "backups",
        "logs",
        "crash-reports",
        "screenshots",
        ".nexigit",
    ]
    .iter()
    .map(|item| item.to_string())
    .collect();
    copy_dir_tree(
        &instance_game_dir(root),
        &instance_game_dir(&target),
        Some(&skip),
    )?;
    if let Ok(entries) = fs::read_dir(root) {
        for entry in entries.flatten() {
            let item_name = entry.file_name().to_string_lossy().to_string();
            if item_name == "instance.json" || item_name == "minecraft" {
                continue;
            }
            if skip.contains(&item_name.to_lowercase()) {
                continue;
            }
            let item = entry.path();
            let destination = target.join(&item_name);
            if item.is_dir() {
                let _ = copy_dir_tree(&item, &destination, None);
            } else if item.is_file() {
                let _ = fs::copy(&item, &destination);
            }
        }
    }
    let _ = apply_instance_template_folder(
        &config::instance_template_dir(),
        &instance_game_dir(&target),
    );
    let mut payload = Map::new();
    if let Value::Object(map) = &data {
        for (key, value) in map {
            if !key.starts_with('_') {
                payload.insert(key.clone(), value.clone());
            }
        }
    }
    payload.insert("name".into(), json!(name));
    payload.insert(
        "created".into(),
        json!(chrono::Local::now().format("%Y-%m-%dT%H:%M:%S").to_string()),
    );
    let value = Value::Object(payload);
    state::write_instance(&target, &value);
    let mut created = match value {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    created.insert("_root".into(), json!(target.to_string_lossy()));
    created.insert("_slug".into(), json!(slug));
    Ok(Value::Object(created))
}

pub fn duplicate_profile(state: &Arc<AppState>, _args: &[Value]) -> Result<Value, String> {
    let Some(instance) = clone_active(state) else {
        return Ok(json!({"ok": false, "error": "Select a profile first."}));
    };
    let root = instance_root(&instance);
    let copy = match duplicate_instance(&root) {
        Ok(copy) => copy,
        Err(error) => {
            let message = format!("Could not duplicate the profile: {error}");
            status(state, "profiles", &message, true);
            return Ok(json!({"ok": false, "error": message}));
        }
    };
    let slug = row_str(&copy, "_slug");
    refresh_core(state, Some(&slug));
    save_core(state);
    let message = format!(
        "Duplicated \"{}\" as \"{}\" - worlds and logs were not copied.",
        row_str(&instance, "name"),
        row_str(&copy, "name")
    );
    status(state, "profiles", &message, false);
    Ok(json!({
        "ok": true,
        "message": message,
        "state": super::profiles::state(state),
    }))
}

// -- worlds backup -----------------------------------------------------------

fn collect_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_files(&path, out);
        } else if path.is_file() {
            out.push(path);
        }
    }
}

pub(crate) fn backup_instance_worlds(root: &Path) -> Result<(usize, usize, PathBuf), String> {
    let saves = instance_game_dir(root).join("saves");
    if !saves.is_dir() {
        return Err("This profile has no worlds to back up yet.".to_string());
    }
    let worlds = fs::read_dir(&saves)
        .map(|entries| entries.flatten().count())
        .unwrap_or(0);
    if worlds == 0 {
        return Err("This profile has no worlds to back up yet.".to_string());
    }
    let backups = root.join("backups");
    fs::create_dir_all(&backups).map_err(|error| error.to_string())?;
    let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S").to_string();
    let target = backups.join(format!("worlds-{stamp}.zip"));
    let mut files_paths = Vec::new();
    collect_files(&saves, &mut files_paths);
    let build = (|| -> Result<usize, String> {
        let file = fs::File::create(&target).map_err(|error| error.to_string())?;
        let mut archive = zip::ZipWriter::new(file);
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        let mut count = 0usize;
        for path in &files_paths {
            let Ok(relative) = path.strip_prefix(&saves) else {
                continue;
            };
            let name = relative
                .components()
                .map(|part| part.as_os_str().to_string_lossy().to_string())
                .collect::<Vec<_>>()
                .join("/");
            if name.is_empty() {
                continue;
            }
            archive
                .start_file(format!("saves/{name}"), options)
                .map_err(|error| error.to_string())?;
            let mut source = fs::File::open(path).map_err(|error| error.to_string())?;
            std::io::copy(&mut source, &mut archive).map_err(|error| error.to_string())?;
            count += 1;
        }
        archive.finish().map_err(|error| error.to_string())?;
        Ok(count)
    })();
    let files = match build {
        Ok(count) => count,
        Err(error) => {
            let _ = fs::remove_file(&target);
            return Err(error);
        }
    };
    Ok((worlds, files, target))
}

pub fn backup_worlds(state: &Arc<AppState>, _args: &[Value]) -> Result<Value, String> {
    let Some(instance) = clone_active(state) else {
        return Ok(json!({"ok": false, "error": "Select a profile first."}));
    };
    let slug = row_str(&instance, "_slug");
    if game_running(&slug) {
        return Ok(json!({
            "ok": false,
            "error": "Close the game before backing up its worlds."
        }));
    }
    let root = instance_root(&instance);
    let (worlds, files, target) = match backup_instance_worlds(&root) {
        Ok(result) => result,
        Err(error) => {
            let message = if error.is_empty() {
                "Could not back up the worlds.".to_string()
            } else {
                error
            };
            status(state, "profiles", &message, true);
            return Ok(json!({"ok": false, "error": message}));
        }
    };
    let filename = target
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_default();
    let message = format!(
        "Backed up {worlds} world(s) to backups/{filename} ({files} file(s))."
    );
    status(state, "profiles", &message, false);
    Ok(json!({"ok": true, "message": message}))
}

// -- verify files ------------------------------------------------------------

#[derive(Clone)]
struct VerifyJob {
    url: String,
    target: PathBuf,
    size: Option<u64>,
    sha1: String,
}

fn asset_verify_jobs(data: &Value, mc: &Path) -> Vec<VerifyJob> {
    let mut jobs = Vec::new();
    let index_info = data.get("assetIndex");
    let index_id = index_info
        .map(|info| util::str_of(info.get("id")))
        .filter(|id| !id.is_empty())
        .unwrap_or_else(|| row_str(data, "assets"));
    let index_path = if index_id.is_empty() {
        None
    } else {
        Some(mc.join("assets").join("indexes").join(format!("{index_id}.json")))
    };
    let index_url = index_info
        .map(|info| util::str_of(info.get("url")))
        .unwrap_or_default();
    if let (Some(path), false) = (index_path.as_ref(), index_url.is_empty()) {
        jobs.push(VerifyJob {
            url: index_url,
            target: path.clone(),
            size: index_info
                .and_then(|info| info.get("size"))
                .and_then(Value::as_u64),
            sha1: index_info
                .map(|info| util::str_of(info.get("sha1")))
                .unwrap_or_default(),
        });
    }
    if let Some(path) = index_path {
        if path.is_file() {
            let index = util::read_json(&path).unwrap_or_else(|| json!({}));
            if let Some(objects) = index.get("objects").and_then(Value::as_object) {
                for obj in objects.values() {
                    let digest = row_str(obj, "hash");
                    if digest.len() < 2 {
                        continue;
                    }
                    let prefix = &digest[..2];
                    jobs.push(VerifyJob {
                        url: format!(
                            "https://resources.download.minecraft.net/{prefix}/{digest}"
                        ),
                        target: mc
                            .join("assets")
                            .join("objects")
                            .join(prefix)
                            .join(&digest),
                        size: obj.get("size").and_then(Value::as_u64),
                        sha1: digest,
                    });
                }
            }
        }
    }
    jobs
}

fn version_verify_jobs(version_id: &str) -> Result<(Value, Vec<VerifyJob>), String> {
    let meta = version_meta(version_id);
    let text = fs::read_to_string(&meta).map_err(|error| error.to_string())?;
    let data: Value = serde_json::from_str(&text).map_err(|error| error.to_string())?;
    let mc = mc_root();
    let mc_text = mc.to_string_lossy().to_string();
    let mut jobs = Vec::new();
    let folder = mc.join("versions").join(version_id);
    if let Some(client) = data.get("downloads").and_then(|d| d.get("client")) {
        let url = row_str(client, "url");
        if !url.is_empty() {
            jobs.push(VerifyJob {
                url,
                target: folder.join(format!("{version_id}.jar")),
                size: client.get("size").and_then(Value::as_u64),
                sha1: row_str(client, "sha1"),
            });
        }
    }
    let raw_text = serde_json::to_string(&data).unwrap_or_else(|_| "{}".into());
    for (url, target, size, sha1) in
        crate::vanilla::library_downloads(&raw_text, &mc_text, config::OS_NAME, config::ARCH)
    {
        jobs.push(VerifyJob {
            url,
            target: PathBuf::from(target),
            size: size.map(|value| value.max(0) as u64),
            sha1,
        });
    }
    jobs.extend(asset_verify_jobs(&data, &mc));
    Ok((data, jobs))
}

fn file_sha1(path: &Path) -> Option<String> {
    use sha1::Digest as _;
    let mut file = fs::File::open(path).ok()?;
    let mut hasher = sha1::Sha1::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let read = file.read(&mut buffer).ok()?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Some(
        hasher
            .finalize()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect(),
    )
}

fn verify_version_files(
    state: &Arc<AppState>,
    version_id: &str,
    cancel: &Arc<AtomicBool>,
) -> Result<(usize, usize), String> {
    if !Path::new(&version_meta(version_id)).is_file() {
        return Err(format!("Version {version_id} is not installed."));
    }
    let (data, first_jobs) = version_verify_jobs(version_id)?;
    let mut version_ids = vec![version_id.to_string()];
    let parent = row_str(&data, "inheritsFrom");
    if !parent.is_empty() && parent != version_id && Path::new(&version_meta(&parent)).is_file() {
        version_ids.push(parent);
    }
    let mut jobs: Vec<VerifyJob> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for (index, vid) in version_ids.iter().enumerate() {
        let part = if index == 0 {
            first_jobs.clone()
        } else {
            version_verify_jobs(vid)?.1
        };
        for job in part {
            let key = job.target.to_string_lossy().to_string();
            if seen.insert(key) {
                jobs.push(job);
            }
        }
    }
    let loaded = crate::versions::load_version(&version_meta(version_id), &mc_root_string())
        .unwrap_or_default();
    let runtime_paths = if loaded.is_empty() {
        Vec::new()
    } else {
        crate::versions::neoforge_runtime_paths(&loaded, &mc_root_string())
    };
    log(
        state,
        &format!(
            "Checking {} files for {version_id}:",
            jobs.len() + runtime_paths.len()
        ),
    );
    use rayon::prelude::*;
    let intact: Vec<bool> = jobs
        .par_iter()
        .map(|job| {
            if is_cancelled(cancel) {
                return false;
            }
            let Ok(meta) = fs::metadata(&job.target) else {
                return false;
            };
            if !meta.is_file() {
                return false;
            }
            if let Some(size) = job.size {
                if meta.len() != size {
                    return false;
                }
            }
            if job.sha1.is_empty() {
                return true;
            }
            file_sha1(&job.target)
                .map(|digest| digest.eq_ignore_ascii_case(&job.sha1))
                .unwrap_or(false)
        })
        .collect();
    if is_cancelled(cancel) {
        return Err("Cancelled".to_string());
    }
    let total = jobs.len();
    let mut missing: Vec<VerifyJob> = Vec::new();
    for (index, job) in jobs.iter().enumerate() {
        if is_cancelled(cancel) {
            return Err("Cancelled".to_string());
        }
        if !intact[index] {
            let _ = fs::remove_file(&job.target);
            missing.push(job.clone());
        }
        let done = index + 1;
        if done % 50 == 0 || done == total {
            progress(state, done as u64, total as u64);
        }
    }
    if !missing.is_empty() {
        log(
            state,
            &format!(
                "{} file(s) are missing or damaged - re-downloading.",
                missing.len()
            ),
        );
        for job in &missing {
            if is_cancelled(cancel) {
                return Err("Cancelled".to_string());
            }
            let st = Arc::clone(state);
            let result = crate::net::download_file(
                &job.url,
                &job.target,
                job.size,
                Some(cancel.as_ref()),
                VERIFY_TIMEOUT_SECS,
                move |done, total| progress(&st, done, total),
            );
            match result {
                Ok(_) => {}
                Err(error) if error == "Cancelled" => return Err("Cancelled".to_string()),
                Err(error) => return Err(error),
            }
        }
    } else {
        log(state, "All files are intact.");
    }

    let runtime_missing: Vec<&String> = runtime_paths
        .iter()
        .filter(|path| !Path::new(path.as_str()).is_file())
        .collect();
    if !runtime_missing.is_empty() {
        let names: Vec<String> = runtime_missing
            .iter()
            .map(|path| {
                Path::new(path.as_str())
                    .file_name()
                    .map(|name| name.to_string_lossy().to_string())
                    .unwrap_or_default()
            })
            .collect();
        log(
            state,
            &format!(
                "NeoForge runtime files are missing: {} - running the installer:",
                names.join(", ")
            ),
        );
        let java = super::loaders::console_java_for(state, version_id);
        let repaired = match super::loaders::repair_neoforge_runtime(
            state,
            version_id,
            &java,
            Some(cancel.as_ref()),
        ) {
            Ok(repaired) => repaired,
            Err(error) => {
                let message = error.message();
                if message == "Cancelled" {
                    return Err("Cancelled".to_string());
                }
                return Err(format!(
                    "NeoForge runtime files could not be restored: {message}"
                ));
            }
        };
        if !repaired {
            return Err(
                "NeoForge runtime files are still missing after running the installer.".to_string(),
            );
        }
        log(state, "NeoForge runtime files restored.");
    }
    Ok((
        jobs.len() + runtime_paths.len(),
        missing.len() + runtime_missing.len(),
    ))
}

pub fn verify_files(state: &Arc<AppState>, _args: &[Value]) -> Result<Value, String> {
    let Some(instance) = clone_active(state) else {
        return Ok(json!({"ok": false, "error": "Select a profile first."}));
    };
    let slug = row_str(&instance, "_slug");
    if game_running(&slug) {
        return Ok(json!({
            "ok": false,
            "error": "Close the game before verifying files."
        }));
    }
    let version = row_str(&instance, "version");
    let cancel = cancel_begin(state, "verify");
    busy_event(state, "verify", true);
    status(
        state,
        "profiles",
        &format!("Checking files for \"{}\":", row_str(&instance, "name")),
        false,
    );
    let outcome = verify_version_files(state, &version, &cancel);
    cancel_finish(state);
    busy_event(state, "verify", false);
    progress(state, 0, 0);
    match outcome {
        Ok((checked, fixed)) => {
            let message = if fixed > 0 {
                format!("Checked {checked} files - fixed {fixed} missing or damaged file(s).")
            } else {
                format!("Checked {checked} files - everything is intact.")
            };
            status(state, "profiles", &message, fixed > 0);
            log(state, &message);
            Ok(json!({"ok": true, "message": message}))
        }
        Err(error) if error == "Cancelled" => {
            let message = "Verification cancelled.";
            status(state, "profiles", message, false);
            Ok(json!({"ok": false, "cancelled": true, "error": message}))
        }
        Err(error) => {
            let message = format!("Could not verify the files: {error}");
            status(state, "profiles", &message, true);
            log(state, &format!("ERROR: {message}"));
            Ok(json!({"ok": false, "error": message}))
        }
    }
}

// -- minimal read-only SQLite reader for Modrinth App's ``app.db`` ----------

mod sqlite {
    use std::collections::HashMap;
    use std::path::Path;

    use serde_json::{json, Value};

    pub struct Table {
        pub columns: Vec<String>,
        pub rows: Vec<Vec<Value>>,
    }

    impl Table {
        pub fn cell(&self, row: &[Value], column: &str) -> String {
            self.columns
                .iter()
                .position(|name| name == column)
                .and_then(|index| row.get(index))
                .map(|value| match value {
                    Value::Null => String::new(),
                    Value::String(text) => text.clone(),
                    other => other.to_string(),
                })
                .unwrap_or_default()
        }
    }

    struct Db {
        data: Vec<u8>,
        page_size: usize,
        usable: usize,
        encoding: u32,
    }

    fn read_varint(data: &[u8], mut pos: usize) -> Result<(u64, usize), String> {
        let mut value: u64 = 0;
        for _ in 0..8 {
            if pos >= data.len() {
                return Err("truncated varint".into());
            }
            let byte = data[pos];
            pos += 1;
            value = (value << 7) | (byte & 0x7f) as u64;
            if byte & 0x80 == 0 {
                return Ok((value, pos));
            }
        }
        if pos >= data.len() {
            return Err("truncated varint".into());
        }
        let byte = data[pos];
        pos += 1;
        value = (value << 8) | byte as u64;
        Ok((value, pos))
    }

    impl Db {
        fn open(path: &Path) -> Result<Self, String> {
            let data = std::fs::read(path).map_err(|error| error.to_string())?;
            if data.len() < 100 || &data[0..16] != b"SQLite format 3\0" {
                return Err("not a SQLite database".into());
            }
            let raw = u16::from_be_bytes([data[16], data[17]]) as usize;
            let page_size = if raw == 1 { 65536 } else { raw };
            if page_size < 512 || page_size & (page_size - 1) != 0 {
                return Err("invalid page size".into());
            }
            let reserved = data[20] as usize;
            let usable = page_size.saturating_sub(reserved);
            let encoding = u32::from_be_bytes([data[56], data[57], data[58], data[59]]);
            Ok(Db {
                data,
                page_size,
                usable,
                encoding,
            })
        }

        fn page(&self, number: u32) -> Result<&[u8], String> {
            if number == 0 {
                return Err("page 0".into());
            }
            let start = (number as usize - 1) * self.page_size;
            let end = start + self.page_size;
            if end > self.data.len() {
                return Err("page out of range".into());
            }
            Ok(&self.data[start..end])
        }

        fn table_scan(&self, root: u32) -> Result<Vec<Vec<Value>>, String> {
            let mut rows = Vec::new();
            self.walk(root, &mut rows)?;
            Ok(rows)
        }

        fn walk(&self, page_no: u32, rows: &mut Vec<Vec<Value>>) -> Result<(), String> {
            let page = self.page(page_no)?;
            let header_offset = if page_no == 1 { 100 } else { 0 };
            if page.len() <= header_offset + 8 {
                return Err("short page".into());
            }
            let kind = page[header_offset];
            let cell_count =
                u16::from_be_bytes([page[header_offset + 3], page[header_offset + 4]]) as usize;
            let pointer_start = header_offset + if kind == 0x05 { 12 } else { 8 };
            if kind == 0x05 {
                for index in 0..cell_count {
                    let at = header_offset + 8 + 2 * index;
                    if at + 2 > page.len() {
                        return Err("cell pointer out of range".into());
                    }
                    let offset = u16::from_be_bytes([page[at], page[at + 1]]) as usize;
                    if offset + 4 > page.len() {
                        return Err("cell out of range".into());
                    }
                    let child = u32::from_be_bytes([
                        page[offset],
                        page[offset + 1],
                        page[offset + 2],
                        page[offset + 3],
                    ]);
                    self.walk(child, rows)?;
                }
                let right = u32::from_be_bytes([
                    page[header_offset + 8],
                    page[header_offset + 9],
                    page[header_offset + 10],
                    page[header_offset + 11],
                ]);
                self.walk(right, rows)?;
            } else if kind == 0x0d {
                for index in 0..cell_count {
                    let at = pointer_start + 2 * index;
                    if at + 2 > page.len() {
                        return Err("cell pointer out of range".into());
                    }
                    let offset = u16::from_be_bytes([page[at], page[at + 1]]) as usize;
                    let (payload_len, cursor) = read_varint(page, offset)?;
                    let (_rowid, data_start) = read_varint(page, cursor)?;
                    let payload =
                        self.read_payload(page, data_start, payload_len as usize)?;
                    rows.push(self.parse_record(&payload)?);
                }
            }
            Ok(())
        }

        fn read_payload(
            &self,
            page: &[u8],
            offset: usize,
            payload_len: usize,
        ) -> Result<Vec<u8>, String> {
            let max_local = self.usable.saturating_sub(35);
            let mut local = payload_len;
            if payload_len > max_local {
                let min_local = ((self.usable - 12) * 32 / 255).saturating_sub(23);
                let k = min_local + ((payload_len - min_local) % (self.usable - 4));
                local = if k <= max_local { k } else { min_local };
            }
            if offset + local > page.len() {
                return Err("payload beyond page".into());
            }
            let mut out = page[offset..offset + local].to_vec();
            if local < payload_len {
                let pointer_at = offset + local;
                if pointer_at + 4 > page.len() {
                    return Err("overflow pointer beyond page".into());
                }
                let mut next = u32::from_be_bytes([
                    page[pointer_at],
                    page[pointer_at + 1],
                    page[pointer_at + 2],
                    page[pointer_at + 3],
                ]);
                while out.len() < payload_len && next != 0 {
                    let overflow = self.page(next)?;
                    let remaining = payload_len - out.len();
                    let take = remaining.min(self.usable - 4);
                    out.extend_from_slice(&overflow[4..4 + take]);
                    next = u32::from_be_bytes([
                        overflow[0],
                        overflow[1],
                        overflow[2],
                        overflow[3],
                    ]);
                }
                if out.len() > payload_len {
                    out.truncate(payload_len);
                }
                if out.len() < payload_len {
                    return Err("incomplete overflow payload".into());
                }
            }
            Ok(out)
        }

        fn decode_text(&self, raw: &[u8]) -> String {
            match self.encoding {
                2 | 3 => {
                    let mut units = Vec::with_capacity(raw.len() / 2);
                    for pair in raw.chunks_exact(2) {
                        let value = if self.encoding == 2 {
                            u16::from_le_bytes([pair[0], pair[1]])
                        } else {
                            u16::from_be_bytes([pair[0], pair[1]])
                        };
                        units.push(value);
                    }
                    String::from_utf16_lossy(&units)
                }
                _ => String::from_utf8_lossy(raw).to_string(),
            }
        }

        fn parse_record(&self, payload: &[u8]) -> Result<Vec<Value>, String> {
            let (header_size, mut pos) = read_varint(payload, 0)?;
            let header_size = header_size as usize;
            let mut serials: Vec<u64> = Vec::new();
            while pos < header_size && pos < payload.len() {
                let (serial, next) = read_varint(payload, pos)?;
                serials.push(serial);
                pos = next;
            }
            let mut cursor = header_size.min(payload.len());
            let mut values = Vec::with_capacity(serials.len());
            for serial in serials {
                let length: usize = match serial {
                    0 | 8 | 9 => 0,
                    1 => 1,
                    2 => 2,
                    3 => 3,
                    4 => 4,
                    5 => 6,
                    6 | 7 => 8,
                    n if n >= 12 => {
                        if n % 2 == 0 {
                            ((n - 12) / 2) as usize
                        } else {
                            ((n - 13) / 2) as usize
                        }
                    }
                    _ => 0,
                };
                if cursor + length > payload.len() {
                    values.push(Value::Null);
                    cursor = payload.len();
                    continue;
                }
                let raw = &payload[cursor..cursor + length];
                cursor += length;
                let value = match serial {
                    0 => Value::Null,
                    1 => json!(raw.first().map(|byte| *byte as i8 as i64).unwrap_or(0)),
                    2 => json!(i16::from_be_bytes([raw[0], raw[1]]) as i64),
                    3 => {
                        let negative = raw[0] & 0x80 != 0;
                        let mut value: i64 = if negative { -1 } else { 0 };
                        for byte in raw {
                            value = (value << 8) | *byte as i64;
                        }
                        json!(value)
                    }
                    4 => json!(i32::from_be_bytes([raw[0], raw[1], raw[2], raw[3]]) as i64),
                    5 => {
                        let negative = raw[0] & 0x80 != 0;
                        let mut value: i64 = if negative { -1 } else { 0 };
                        for byte in raw {
                            value = (value << 8) | *byte as i64;
                        }
                        json!(value)
                    }
                    6 => json!(i64::from_be_bytes([
                        raw[0], raw[1], raw[2], raw[3], raw[4], raw[5], raw[6], raw[7]
                    ])),
                    7 => json!(f64::from_be_bytes([
                        raw[0], raw[1], raw[2], raw[3], raw[4], raw[5], raw[6], raw[7]
                    ])),
                    8 => json!(0),
                    9 => json!(1),
                    n if n >= 12 && n % 2 == 0 => Value::Null,
                    _ => json!(self.decode_text(raw)),
                };
                values.push(value);
            }
            Ok(values)
        }
    }

    fn parse_columns(sql: &str) -> Vec<String> {
        let Some(open) = sql.find('(') else {
            return Vec::new();
        };
        let Some(close) = sql.rfind(')') else {
            return Vec::new();
        };
        if close <= open {
            return Vec::new();
        }
        let body = &sql[open + 1..close];
        let mut parts = Vec::new();
        let mut current = String::new();
        let mut depth = 0i32;
        let mut quote: Option<char> = None;
        for ch in body.chars() {
            if let Some(q) = quote {
                current.push(ch);
                if ch == q {
                    quote = None;
                }
                continue;
            }
            match ch {
                '"' | '\'' | '`' => {
                    quote = Some(ch);
                    current.push(ch);
                }
                '[' => {
                    quote = Some(']');
                    current.push(ch);
                }
                '(' => {
                    depth += 1;
                    current.push(ch);
                }
                ')' => {
                    depth -= 1;
                    current.push(ch);
                }
                ',' if depth == 0 => {
                    parts.push(std::mem::take(&mut current));
                }
                _ => current.push(ch),
            }
        }
        if !current.trim().is_empty() {
            parts.push(current);
        }
        let mut columns = Vec::new();
        for part in parts {
            let trimmed = part.trim();
            if trimmed.is_empty() {
                continue;
            }
            let first = trimmed.split_whitespace().next().unwrap_or("");
            let lower = first.to_lowercase();
            if [
                "primary",
                "unique",
                "check",
                "foreign",
                "constraint",
            ]
            .contains(&lower.as_str())
            {
                continue;
            }
            let name = first
                .trim_matches(|c| c == '"' || c == '`' || c == '\'' || c == '[' || c == ']')
                .to_lowercase();
            if !name.is_empty() {
                columns.push(name);
            }
        }
        columns
    }

    pub fn read_tables(path: &Path, names: &[&str]) -> Result<HashMap<String, Table>, String> {
        let db = Db::open(path)?;
        let master = db.table_scan(1)?;
        let mut found = HashMap::new();
        for row in master {
            let text = |index: usize| -> String {
                match row.get(index) {
                    Some(Value::String(value)) => value.clone(),
                    Some(Value::Number(value)) => value.to_string(),
                    _ => String::new(),
                }
            };
            let kind = text(0);
            let name = text(1);
            if kind != "table" || !names.contains(&name.as_str()) {
                continue;
            }
            let root: u32 = text(3).parse().unwrap_or(0);
            if root == 0 {
                continue;
            }
            let sql = text(4);
            let columns = parse_columns(&sql);
            let rows = db.table_scan(root)?;
            found.insert(name, Table { columns, rows });
        }
        Ok(found)
    }
}

// -- launcher instance discovery ---------------------------------------------

fn appdata_dirs() -> (PathBuf, PathBuf) {
    let home = config::home_dir();
    let appdata = match std::env::var("APPDATA") {
        Ok(value) if !value.is_empty() => PathBuf::from(value),
        _ => home.clone(),
    };
    let local = match std::env::var("LOCALAPPDATA") {
        Ok(value) if !value.is_empty() => PathBuf::from(value),
        _ => appdata.clone(),
    };
    (appdata, local)
}

fn launcher_instance_roots() -> Vec<(String, PathBuf)> {
    let (appdata, local) = appdata_dirs();
    let mut roots: Vec<(String, Vec<PathBuf>)> = vec![
        (
            "Modrinth App".to_string(),
            vec![
                appdata.join("com.modrinth.theseus").join("profiles"),
                appdata.join("ModrinthApp").join("profiles"),
                appdata.join("Modrinth App").join("profiles"),
                local.join("ModrinthApp").join("profiles"),
            ],
        ),
        (
            "Prism Launcher".to_string(),
            vec![
                appdata.join("PrismLauncher").join("instances"),
                appdata.join("Prism Launcher").join("instances"),
                local.join("PrismLauncher").join("instances"),
            ],
        ),
    ];
    let config_paths = [
        appdata.join("PrismLauncher").join("prismlauncher.cfg"),
        appdata.join("Prism Launcher").join("prismlauncher.cfg"),
        local.join("PrismLauncher").join("prismlauncher.cfg"),
    ];
    for config in &config_paths {
        let Ok(text) = fs::read_to_string(config) else {
            continue;
        };
        for line in text.lines() {
            let Some((key, value)) = line.split_once('=') else {
                continue;
            };
            let setting = key.trim().to_lowercase();
            if setting != "instancesshareddir" && setting != "instancedir" {
                continue;
            }
            let raw_path = value.trim().trim_matches('"');
            if raw_path.is_empty() {
                continue;
            }
            let path = PathBuf::from(raw_path);
            let path = if !path.is_absolute() {
                config
                    .parent()
                    .map(|parent| parent.join(&path))
                    .unwrap_or(path)
            } else {
                path
            };
            if let Some((_, list)) = roots
                .iter_mut()
                .find(|(launcher, _)| launcher == "Prism Launcher")
            {
                list.push(path);
            }
        }
    }
    let mut found = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for (launcher, candidates) in roots {
        for candidate in candidates {
            let resolved = fs::canonicalize(&candidate).unwrap_or(candidate);
            let Key = resolved.to_string_lossy().to_lowercase();
            if seen.insert(Key) && resolved.is_dir() {
                found.push((launcher.clone(), resolved));
            }
        }
    }
    found
}

fn first_nonempty(values: &[String]) -> String {
    values
        .iter()
        .find(|value| !value.is_empty())
        .cloned()
        .unwrap_or_default()
}

fn modrinth_instances_table(
    database: &Path,
) -> Result<Vec<HashMap<String, String>>, String> {
    let tables = sqlite::read_tables(database, &["instances", "instance_content_sets"])?;
    let Some(instances) = tables.get("instances") else {
        return Ok(Vec::new());
    };
    let content_sets = tables.get("instance_content_sets");
    let mut result = Vec::new();
    for row in &instances.rows {
        let mut item = HashMap::new();
        for column in &instances.columns {
            item.insert(column.clone(), instances.cell(row, column));
        }
        let applied = item.get("applied_content_set_id").cloned().unwrap_or_default();
        if let Some(sets) = content_sets {
            for set_row in &sets.rows {
                if sets.cell(set_row, "id") == applied && !applied.is_empty() {
                    for column in &sets.columns {
                        item.entry(column.clone())
                            .or_insert_with(|| sets.cell(set_row, column));
                    }
                    break;
                }
            }
        }
        result.push(item);
    }
    Ok(result)
}

fn resolve_instance_row_path(database: &Path, raw_path: &str) -> PathBuf {
    let folder = PathBuf::from(raw_path);
    if folder.is_absolute() {
        return folder;
    }
    let parent = database.parent().unwrap_or(Path::new("."));
    let relative = parent.join("profiles").join(&folder);
    if relative.is_dir() {
        return relative;
    }
    parent.join(&folder)
}

pub fn discover_launcher_instances(_state: &Arc<AppState>, _args: &[Value]) -> Result<Value, String> {
    let mut result: Vec<Value> = Vec::new();
    let (appdata, local) = appdata_dirs();
    let db_candidates = [
        appdata.join("ModrinthApp").join("app.db"),
        appdata.join("com.modrinth.theseus").join("app.db"),
        local.join("ModrinthApp").join("app.db"),
    ];
    if let Some(database) = db_candidates.iter().find(|path| path.is_file()) {
        let rows = match modrinth_instances_table(database) {
            Ok(rows) => rows,
            Err(error) => {
                return Ok(json!({
                    "ok": false,
                    "error": format!("Could not read Modrinth App profiles: {error}"),
                }));
            }
        };
        let mut sorted = rows;
        sorted.sort_by(|a, b| {
            let left = (
                a.get("name").map(|v| v.to_lowercase()).unwrap_or_default(),
                a.get("id").cloned().unwrap_or_default(),
            );
            let right = (
                b.get("name").map(|v| v.to_lowercase()).unwrap_or_default(),
                b.get("id").cloned().unwrap_or_default(),
            );
            left.cmp(&right)
        });
        for row in sorted {
            let stage = row.get("install_stage").cloned().unwrap_or_default();
            if stage != "installed" {
                continue;
            }
            let raw_path = row.get("path").cloned().unwrap_or_default();
            let folder = resolve_instance_row_path(database, &raw_path);
            if !folder.is_dir() {
                continue;
            }
            let mut loader_label = row
                .get("loader")
                .map(|value| value.trim().to_string())
                .unwrap_or_default();
            if !loader_label.is_empty() {
                let mut chars = loader_label.chars();
                let first = chars
                    .next()
                    .map(|ch| ch.to_uppercase().to_string())
                    .unwrap_or_default();
                loader_label = format!("{first}{}", chars.as_str().to_lowercase());
            }
            if loader_label == "Neoforge" {
                loader_label = "NeoForge".to_string();
            }
            let loader_version = row.get("loader_version").cloned().unwrap_or_default();
            if !loader_label.is_empty() && !loader_version.trim().is_empty() {
                loader_label = format!("{loader_label} {}", loader_version.trim());
            }
            let name = row
                .get("name")
                .cloned()
                .filter(|value| !value.is_empty())
                .unwrap_or_else(|| {
                    folder
                        .file_name()
                        .map(|v| v.to_string_lossy().to_string())
                        .unwrap_or_default()
                });
            let game = row.get("game_version").cloned().unwrap_or_default();
            let path = fs::canonicalize(&folder).unwrap_or(folder);
            result.push(json!({
                "launcher": "Modrinth App",
                "source": "modrinth",
                "name": name,
                "game": game,
                "loader": if loader_label.is_empty() { "Vanilla".to_string() } else { loader_label },
                "path": path.to_string_lossy(),
            }));
        }
    }
    for (launcher, root) in launcher_instance_roots() {
        if launcher != "Prism Launcher" {
            continue;
        }
        let Ok(entries) = fs::read_dir(&root) else {
            continue;
        };
        let mut children: Vec<PathBuf> = entries.flatten().map(|entry| entry.path()).collect();
        children.sort_by_key(|path| {
            path.file_name()
                .map(|name| name.to_string_lossy().to_lowercase())
                .unwrap_or_default()
        });
        for folder in children {
            let Ok(meta) = fs::symlink_metadata(&folder) else {
                continue;
            };
            if !meta.is_dir() || meta.file_type().is_symlink() {
                continue;
            }
            let metadata_path = folder.join("mmc-pack.json");
            if !metadata_path.is_file() {
                continue;
            }
            let mut name = folder
                .file_name()
                .map(|value| value.to_string_lossy().to_string())
                .unwrap_or_default();
            let mut game = String::new();
            let mut loader_label = String::new();
            let Ok(text) = fs::read_to_string(&metadata_path) else {
                continue;
            };
            let Ok(pack) = serde_json::from_str::<Value>(&text) else {
                continue;
            };
            let config = folder.join("instance.cfg");
            if config.is_file() {
                if let Ok(config_text) = fs::read_to_string(&config) {
                    for line in config_text.lines() {
                        if let Some(rest) = line.strip_prefix("name=") {
                            let value = rest.trim();
                            if !value.is_empty() {
                                name = value.to_string();
                            }
                            break;
                        }
                    }
                }
            }
            if let Some(components) = pack.get("components").and_then(Value::as_array) {
                for component in components {
                    if !component.is_object() {
                        continue;
                    }
                    let uid = row_str(component, "uid").to_lowercase();
                    let version = {
                        let first = row_str(component, "version");
                        if first.is_empty() {
                            row_str(component, "cachedVersion")
                        } else {
                            first
                        }
                    };
                    match uid.as_str() {
                        "net.minecraft" => game = version,
                        "net.fabricmc.fabric-loader" => loader_label = format!("Fabric {version}"),
                        "net.minecraftforge" => loader_label = format!("Forge {version}"),
                        "net.neoforged.neoforge" => loader_label = format!("NeoForge {version}"),
                        "org.quiltmc.quilt-loader" => loader_label = format!("Quilt {version}"),
                        _ => {}
                    }
                }
            }
            let path = fs::canonicalize(&folder).unwrap_or(folder);
            result.push(json!({
                "launcher": launcher,
                "source": "prism",
                "name": name,
                "game": game,
                "loader": if loader_label.is_empty() { "Vanilla".to_string() } else { loader_label },
                "path": path.to_string_lossy(),
            }));
        }
    }
    Ok(json!({"ok": true, "instances": result}))
}

fn modrinth_path_variants(database: &Path, folder: &Path) -> Vec<String> {
    let mut variants = Vec::new();
    if let Some(name) = folder.file_name() {
        variants.push(name.to_string_lossy().to_string());
    }
    variants.push(folder.to_string_lossy().to_string());
    variants.push(
        fs::canonicalize(folder)
            .unwrap_or_else(|_| folder.to_path_buf())
            .to_string_lossy()
            .to_string(),
    );
    let profiles = database.parent().unwrap_or(Path::new(".")).join("profiles");
    if let Ok(relative) = folder.strip_prefix(&profiles) {
        variants.push(relative.to_string_lossy().to_string());
    } else {
        variants.push(String::new());
    }
    variants
}

fn find_modrinth_row(
    database: &Path,
    folder: &Path,
) -> Result<Option<HashMap<String, String>>, String> {
    let rows = modrinth_instances_table(database)?;
    let variants = modrinth_path_variants(database, folder);
    for row in rows {
        let raw = row.get("path").cloned().unwrap_or_default();
        if variants.iter().any(|variant| *variant == raw) {
            return Ok(Some(row));
        }
    }
    Ok(None)
}

fn import_launcher_instance(
    state: &Arc<AppState>,
    path: &str,
    source: &str,
) -> Result<Value, String> {
    if source != "modrinth" && source != "prism" {
        return Ok(json!({"ok": false, "error": "Unknown launcher source."}));
    }
    let folder = match fs::canonicalize(path) {
        Ok(folder) => folder,
        Err(_) => {
            return Ok(json!({
                "ok": false,
                "error": "Could not validate the selected instance.",
            }));
        }
    };
    if source == "modrinth" {
        let (appdata, _local) = appdata_dirs();
        let databases = [
            appdata.join("ModrinthApp").join("app.db"),
            appdata.join("com.modrinth.theseus").join("app.db"),
        ];
        for database in &databases {
            if !database.is_file() {
                continue;
            }
            match find_modrinth_row(database, &folder) {
                Ok(Some(_)) => {
                    return import_launcher_instance_folder(state, &folder, "modrinth");
                }
                Ok(None) => {}
                Err(_) => continue,
            }
        }
        return Ok(json!({
            "ok": false,
            "error": "This Modrinth App instance is no longer registered.",
        }));
    }
    let mut allowed: HashSet<String> = HashSet::new();
    for (launcher, root) in launcher_instance_roots() {
        if launcher != "Prism Launcher" {
            continue;
        }
        if let Ok(entries) = fs::read_dir(&root) {
            for entry in entries.flatten() {
                if entry.path().is_dir() {
                    allowed.insert(
                        root.join(entry.file_name())
                            .to_string_lossy()
                            .to_lowercase(),
                    );
                }
            }
        }
    }
    if !allowed.contains(&folder.to_string_lossy().to_lowercase()) {
        return Ok(json!({
            "ok": false,
            "error": "This instance is not in the detected Prism folders.",
        }));
    }
    import_launcher_instance_folder(state, &folder, "prism")
}

fn json_string_field(value: &Value, key: &str) -> String {
    value
        .get(key)
        .map(|item| util::str_of(Some(item)))
        .unwrap_or_default()
}

fn modrinth_profile_parts(
    root: &Path,
    app_profile: &Value,
) -> (String, String, String, String) {
    let mut name = row_str(app_profile, "name");
    if name.is_empty() {
        name = row_str(app_profile, "instanceName");
    }
    let mut game = String::new();
    let mut loader_raw = String::new();
    let mut loader_version = String::new();
    let mut game_data = app_profile.get("game").cloned().unwrap_or_else(|| json!({}));
    if !util::truthy(Some(&game_data)) || !game_data.is_object() {
        game_data = json!({});
    }
    game = first_nonempty(&[
        row_str(&game_data, "version").trim().to_string(),
        row_str(&game_data, "gameVersion").trim().to_string(),
        row_str(app_profile, "gameVersion").trim().to_string(),
    ]);
    let mut loader_data = {
        let mut found = Value::Null;
        for key in ["modLoaders", "loaders", "loader"] {
            let value = game_data.get(key).cloned().unwrap_or(Value::Null);
            if util::truthy(Some(&value)) {
                found = value;
                break;
            }
        }
        if !util::truthy(Some(&found)) {
            json!([])
        } else {
            found
        }
    };
    if loader_data.is_object() {
        loader_data = json!([loader_data]);
    }
    if let Some(first) = loader_data
        .as_array()
        .and_then(|items| items.iter().find(|item| item.is_object()))
    {
        loader_raw = first_nonempty(&[
            json_string_field(first, "id"),
            json_string_field(first, "name"),
            json_string_field(first, "type"),
        ])
        .to_lowercase();
        loader_version = json_string_field(first, "version").trim().to_string();
    }
    if game.is_empty() {
        let app_version = app_profile.get("version").cloned().unwrap_or_else(|| json!({}));
        if app_version.is_object() {
            game = first_nonempty(&[
                json_string_field(&app_version, "gameVersion").trim().to_string(),
                json_string_field(&app_version, "minecraft").trim().to_string(),
            ]);
            let mut nested = {
                let mut found = Value::Null;
                for key in ["modLoaders", "loaders", "loader"] {
                    let value = app_version.get(key).cloned().unwrap_or(Value::Null);
                    if util::truthy(Some(&value)) {
                        found = value;
                        break;
                    }
                }
                if !util::truthy(Some(&found)) {
                    json!([])
                } else {
                    found
                }
            };
            if nested.is_object() {
                nested = json!([nested]);
            }
            if let Some(first) = nested
                .as_array()
                .and_then(|items| items.iter().find(|item| item.is_object()))
            {
                loader_raw = first_nonempty(&[
                    json_string_field(first, "id"),
                    json_string_field(first, "name"),
                ])
                .to_lowercase();
                loader_version = json_string_field(first, "version").trim().to_string();
            }
        }
    }
    if game.is_empty() {
        game = first_nonempty(&[
            row_str(app_profile, "game_version").trim().to_string(),
            row_str(app_profile, "minecraftVersion").trim().to_string(),
            row_str(app_profile, "versionId").trim().to_string(),
            row_str(app_profile, "mcVersion").trim().to_string(),
        ]);
    }
    if loader_raw.is_empty() {
        let loader_value = {
            if util::truthy(app_profile.get("loader")) {
                app_profile.get("loader").cloned().unwrap_or(Value::Null)
            } else {
                app_profile.get("modLoader").cloned().unwrap_or(Value::Null)
            }
        };
        if loader_value.is_object() {
            loader_raw = first_nonempty(&[
                json_string_field(&loader_value, "id"),
                json_string_field(&loader_value, "name"),
                json_string_field(&loader_value, "type"),
            ])
            .to_lowercase();
            let candidate = json_string_field(&loader_value, "version");
            if !candidate.trim().is_empty() {
                loader_version = candidate.trim().to_string();
            }
        } else {
            let text = util::str_of(Some(&loader_value));
            let fallback = row_str(app_profile, "loaderType");
            loader_raw = if !text.is_empty() { text } else { fallback }.to_lowercase();
            let candidate = first_nonempty(&[
                row_str(app_profile, "loaderVersion"),
                row_str(app_profile, "loader_version"),
            ]);
            if !candidate.trim().is_empty() {
                loader_version = candidate.trim().to_string();
            }
        }
    }
    // Nested fallback objects (some Modrinth App versions).
    if name.is_empty() {
        name = root
            .file_name()
            .map(|value| value.to_string_lossy().to_string())
            .unwrap_or_default();
    }
    (name, game, loader_raw, loader_version)
}

fn loader_alias_uid(loader: &str) -> Option<&'static str> {
    match loader {
        "fabric" => Some("net.fabricmc.fabric-loader"),
        "forge" => Some("net.minecraftforge"),
        "neoforge" | "neo forge" => Some("net.neoforged.neoforge"),
        "quilt" => Some("org.quiltmc.quilt-loader"),
        _ => None,
    }
}

fn collect_import_files(
    dir: &Path,
    relative: &mut Vec<String>,
    is_top: bool,
    excluded: &HashSet<String>,
    metadata_files: &HashSet<String>,
    collected: &mut u64,
    out: &mut Vec<(PathBuf, String)>,
) -> Result<(), String> {
    let entries = fs::read_dir(dir).map_err(|error| error.to_string())?;
    for entry in entries {
        let entry = entry.map_err(|error| error.to_string())?;
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_symlink() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        let lower = name.to_lowercase();
        if is_top && excluded.contains(&lower) {
            continue;
        }
        if file_type.is_file() && is_top && metadata_files.contains(&lower) {
            continue;
        }
        if file_type.is_dir() {
            relative.push(name);
            collect_import_files(
                &entry.path(),
                relative,
                false,
                excluded,
                metadata_files,
                collected,
                out,
            )?;
            relative.pop();
        } else if file_type.is_file() {
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            let size = meta.len();
            if size > INSTANCE_IMPORT_MAX_FILE {
                continue;
            }
            *collected += size;
            if *collected > INSTANCE_IMPORT_MAX_TOTAL {
                return Err("Instance files exceed the 2 GB import limit.".to_string());
            }
            relative.push(name);
            out.push((entry.path(), relative.join("/")));
            relative.pop();
        }
    }
    Ok(())
}

fn import_launcher_instance_folder(
    state: &Arc<AppState>,
    root: &Path,
    launcher: &str,
) -> Result<Value, String> {
    let launcher = launcher.to_lowercase();
    let mut name = root
        .file_name()
        .map(|value| value.to_string_lossy().to_string())
        .unwrap_or_default();
    let pack: Value;
    if launcher == "prism" {
        let metadata = root.join("mmc-pack.json");
        if !metadata.is_file() {
            return Ok(json!({
                "ok": false,
                "error": "This folder is not a Prism instance (mmc-pack.json is missing).",
            }));
        }
        let text = match fs::read_to_string(&metadata) {
            Ok(text) => text,
            Err(error) => {
                return Ok(json!({
                    "ok": false,
                    "error": format!("Could not read Prism metadata: {error}"),
                }));
            }
        };
        pack = match serde_json::from_str::<Value>(&text) {
            Ok(value) => value,
            Err(error) => {
                return Ok(json!({
                    "ok": false,
                    "error": format!("Could not read Prism metadata: {error}"),
                }));
            }
        };
        let config = root.join("instance.cfg");
        if config.is_file() {
            if let Ok(config_text) = fs::read_to_string(&config) {
                for line in config_text.lines() {
                    if let Some(rest) = line.strip_prefix("name=") {
                        let value = rest.trim();
                        if !value.is_empty() {
                            name = value.to_string();
                        }
                        break;
                    }
                }
            }
        }
    } else if launcher == "modrinth" {
        let candidates = [
            root.join("profile.json"),
            root.join("instance.json"),
            root.join(".minecraft").join("profile.json"),
            root.join(".minecraft").join("instance.json"),
        ];
        let metadata = candidates.iter().find(|path| path.is_file());
        let mut app_profile: Option<Value> = None;
        if let Some(metadata) = metadata {
            let text = match fs::read_to_string(metadata) {
                Ok(text) => text,
                Err(error) => {
                    return Ok(json!({
                        "ok": false,
                        "error": format!("Could not read Modrinth App metadata: {error}"),
                    }));
                }
            };
            match serde_json::from_str::<Value>(&text) {
                Ok(value) => app_profile = Some(value),
                Err(error) => {
                    return Ok(json!({
                        "ok": false,
                        "error": format!("Could not read Modrinth App metadata: {error}"),
                    }));
                }
            }
        } else {
            let (appdata, _local) = appdata_dirs();
            let databases = [
                appdata.join("ModrinthApp").join("app.db"),
                appdata.join("com.modrinth.theseus").join("app.db"),
            ];
            for database in &databases {
                if !database.is_file() {
                    continue;
                }
                match find_modrinth_row(database, root) {
                    Ok(Some(row)) => {
                        let loader = row.get("loader").cloned().unwrap_or_default();
                        let loader_version =
                            row.get("loader_version").cloned().unwrap_or_default();
                        let game = row.get("game_version").cloned().unwrap_or_default();
                        let mod_loaders = if loader.is_empty() {
                            json!([])
                        } else {
                            json!([{"id": loader, "version": loader_version}])
                        };
                        app_profile = Some(json!({
                            "name": row.get("name").cloned().unwrap_or_default(),
                            "game": {
                                "version": game,
                                "modLoaders": mod_loaders,
                            },
                        }));
                        break;
                    }
                    Ok(None) => {}
                    Err(_) => continue,
                }
            }
            if app_profile.is_none() {
                return Ok(json!({
                    "ok": false,
                    "error": "This folder is not a detected Modrinth App instance.",
                }));
            }
        }
        let Some(app_profile) = app_profile.filter(Value::is_object) else {
            return Ok(json!({
                "ok": false,
                "error": "The Modrinth App instance metadata is invalid.",
            }));
        };
        let (profile_name, game, loader_raw, loader_version) =
            modrinth_profile_parts(root, &app_profile);
        if !profile_name.is_empty() {
            name = profile_name;
        }
        let mut components: Vec<Value> = Vec::new();
        if !game.is_empty() {
            components.push(json!({"uid": "net.minecraft", "version": game}));
        }
        if let Some(uid) = loader_alias_uid(&loader_raw) {
            if !loader_version.is_empty() {
                components.push(json!({"uid": uid, "version": loader_version}));
            }
        }
        if components.is_empty() {
            if let Some(map) = app_profile.as_object() {
                for (key, value) in map {
                    let Some(obj) = value.as_object() else {
                        continue;
                    };
                    let nested_type = {
                        let kind = row_str(value, "type");
                        if kind.is_empty() {
                            key.to_lowercase()
                        } else {
                            kind.to_lowercase()
                        }
                    };
                    let nested_version = row_str(value, "version").trim().to_string();
                    if let Some(uid) = loader_alias_uid(&nested_type) {
                        components.push(json!({"uid": uid, "version": nested_version}));
                    } else if nested_type == "minecraft" || nested_type == "net.minecraft" {
                        components.push(json!({"uid": "net.minecraft", "version": nested_version}));
                    }
                }
            }
        }
        let has_minecraft = components
            .iter()
            .any(|item| row_str(item, "uid") == "net.minecraft");
        if !has_minecraft {
            let versions_dir = root.join(".minecraft").join("versions");
            if versions_dir.is_dir() {
                if let Ok(version_dirs) = fs::read_dir(&versions_dir) {
                    'outer: for version_dir in version_dirs.flatten() {
                        let path = version_dir.path();
                        if !path.is_dir() {
                            continue;
                        }
                        if let Ok(files) = fs::read_dir(&path) {
                            for file in files.flatten() {
                                let file_path = file.path();
                                if util::suffix_lower(&file_path) != ".json" {
                                    continue;
                                }
                                let Ok(text) = fs::read_to_string(&file_path) else {
                                    continue;
                                };
                                let Ok(data) = serde_json::from_str::<Value>(&text) else {
                                    continue;
                                };
                                let parent = row_str(&data, "inheritsFrom").trim().to_string();
                                if !parent.is_empty() {
                                    components.push(json!({
                                        "uid": "net.minecraft",
                                        "version": parent,
                                    }));
                                    break 'outer;
                                }
                            }
                        }
                    }
                }
            }
        }
        let has_minecraft = components
            .iter()
            .any(|item| row_str(item, "uid") == "net.minecraft");
        if !has_minecraft {
            return Ok(json!({
                "ok": false,
                "error": "Could not determine the Minecraft version from this Modrinth App instance.",
            }));
        }
        pack = json!({"components": components});
    } else {
        return Ok(json!({
            "ok": false,
            "error": "Choose Modrinth App or Prism Launcher.",
        }));
    }

    let archive_dir = std::env::temp_dir();
    let _ = fs::create_dir_all(&archive_dir);
    let archive_path = archive_dir.join(format!(
        "nexi-launcher-import-{}-{}.zip",
        std::process::id(),
        state::fresh_id()
    ));
    let build_result: Result<(), String> = (|| {
        let file = fs::File::create(&archive_path).map_err(|error| error.to_string())?;
        let mut archive = zip::ZipWriter::new(file);
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        let pack_text = serde_json::to_string(&pack).map_err(|error| error.to_string())?;
        archive
            .start_file("mmc-pack.json", options)
            .map_err(|error| error.to_string())?;
        archive
            .write_all(pack_text.as_bytes())
            .map_err(|error| error.to_string())?;
        archive
            .start_file("instance.cfg", options)
            .map_err(|error| error.to_string())?;
        archive
            .write_all(format!("name={name}\n").as_bytes())
            .map_err(|error| error.to_string())?;

        let mut game_dir = root.join(".minecraft");
        if !game_dir.is_dir() {
            game_dir = root.to_path_buf();
        }
        let is_symlink = fs::symlink_metadata(&game_dir)
            .map(|meta| meta.file_type().is_symlink())
            .unwrap_or(false);
        if game_dir.is_dir() && !is_symlink {
            let excluded: HashSet<String> = [
                "saves",
                "screenshots",
                "logs",
                "crash-reports",
                "versions",
                "assets",
                "libraries",
                "backups",
                "cache",
                "caches",
                "runtime",
                "runtimes",
            ]
            .iter()
            .map(|item| item.to_string())
            .collect();
            let metadata_files: HashSet<String> = [
                "profile.json",
                "instance.json",
                "mmc-pack.json",
                "instance.cfg",
                "launcher_profiles.json",
            ]
            .iter()
            .map(|item| item.to_string())
            .collect();
            let mut collected = 0u64;
            let mut files: Vec<(PathBuf, String)> = Vec::new();
            collect_import_files(
                &game_dir,
                &mut Vec::new(),
                true,
                &excluded,
                &metadata_files,
                &mut collected,
                &mut files,
            )?;
            for (path, relative) in files {
                archive
                    .start_file(format!(".minecraft/{relative}"), options)
                    .map_err(|error| error.to_string())?;
                let mut source = fs::File::open(&path).map_err(|error| error.to_string())?;
                std::io::copy(&mut source, &mut archive).map_err(|error| error.to_string())?;
            }
        }
        archive.finish().map_err(|error| error.to_string())?;
        Ok(())
    })();
    if let Err(error) = build_result {
        let _ = fs::remove_file(&archive_path);
        return Ok(json!({
            "ok": false,
            "error": format!("Could not read the selected instance: {error}"),
        }));
    }
    let path_text = archive_path.to_string_lossy().to_string();
    let result = super::content::import_modpack(state, &path_text, None, None, None, None, None, None);
    let _ = fs::remove_file(&archive_path);
    result
}

pub fn import_launcher_instance_api(
    state: &Arc<AppState>,
    args: &[Value],
) -> Result<Value, String> {
    let path = arg_str(args, 0);
    let source = arg_str(args, 1);
    import_launcher_instance(state, &path, &source)
}

fn import_folder_or_cancel(
    state: &Arc<AppState>,
    picked: Result<String, String>,
    title_error: &str,
    launcher: &str,
) -> Result<Value, String> {
    let picked = match picked {
        Ok(value) => value,
        Err(error) => {
            return Ok(json!({
                "ok": false,
                "error": format!("Could not open the folder picker: {error}"),
            }));
        }
    };
    if picked.is_empty() {
        return Ok(json!({"ok": false, "cancelled": true}));
    }
    let _ = title_error;
    import_launcher_instance_folder(state, Path::new(&picked), launcher)
}

pub fn pick_modrinth_instance(state: &Arc<AppState>, _args: &[Value]) -> Result<Value, String> {
    if !cfg!(windows) {
        return Ok(json!({
            "ok": false,
            "error": "Choose a Modrinth App instance folder.",
        }));
    }
    let (appdata, _local) = appdata_dirs();
    let candidates = [
        appdata.join("com.modrinth.theseus").join("profiles"),
        appdata.join("ModrinthApp").join("profiles"),
        appdata.join("Modrinth App").join("profiles"),
    ];
    let _initial = candidates
        .iter()
        .find(|path| path.is_dir())
        .map(|path| path.to_string_lossy().to_string())
        .unwrap_or_default();
    let picked = crate::dialog::pick_folder("Select a Modrinth App instance");
    import_folder_or_cancel(state, picked, "Modrinth App", "modrinth")
}

pub fn pick_prism_instance(state: &Arc<AppState>, _args: &[Value]) -> Result<Value, String> {
    if !cfg!(windows) {
        return Ok(json!({
            "ok": false,
            "error": "Choose a Prism instance folder.",
        }));
    }
    let picked = crate::dialog::pick_folder("Select a Prism Launcher instance");
    import_folder_or_cancel(state, picked, "Prism", "prism")
}

pub fn pick_modpack(_state: &Arc<AppState>, _args: &[Value]) -> Result<Value, String> {
    if !cfg!(windows) {
        return Ok(json!({
            "ok": false,
            "error": "Type the path to the modpack file.",
        }));
    }
    let picked = crate::dialog::pick_file(
        "Select a modpack",
        &[
            ("Modpacks", "*.mrpack;*.zip"),
            ("Modrinth packs", "*.mrpack"),
            ("Zip archives", "*.zip"),
            ("All files", "*.*"),
        ],
        "",
    );
    match picked {
        Ok(path) => {
            if path.is_empty() {
                Ok(json!({"ok": false, "cancelled": true}))
            } else {
                Ok(json!({"ok": true, "path": path}))
            }
        }
        Err(error) => Ok(json!({
            "ok": false,
            "error": format!("Could not open the file picker: {error}"),
        })),
    }
}

pub fn import_modpack_upload(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let raw_name = arg_str(args, 0);
    let chosen_name = if raw_name.is_empty() {
        "pack.mrpack".to_string()
    } else {
        raw_name
    };
    let safe = Path::new(&chosen_name)
        .file_name()
        .map(|value| value.to_string_lossy().to_string())
        .unwrap_or_else(|| "pack.mrpack".to_string());
    let suffix = Path::new(&safe)
        .extension()
        .map(|ext| format!(".{}", ext.to_string_lossy().to_lowercase()))
        .unwrap_or_default();
    if suffix != ".mrpack" && suffix != ".zip" {
        return Ok(json!({"ok": false, "error": "Drop a .mrpack or .zip file."}));
    }
    let data = arg_str(args, 1);
    let raw = match base64::engine::general_purpose::STANDARD.decode(data.as_bytes()) {
        Ok(bytes) => bytes,
        Err(_) => {
            return Ok(json!({
                "ok": false,
                "error": "That file could not be read.",
            }));
        }
    };
    if raw.is_empty() {
        return Ok(json!({"ok": false, "error": "That file is empty."}));
    }
    if raw.len() > UPLOAD_MAX_BYTES {
        return Ok(json!({
            "ok": false,
            "error": "That pack is larger than 96 MB - use Import modpack and pick the file instead.",
        }));
    }
    let folder = std::env::temp_dir().join(format!(
        "nexi-drop-{}-{}",
        std::process::id(),
        state::fresh_id()
    ));
    let _ = fs::create_dir_all(&folder);
    let target = folder.join(&safe);
    let write_result = fs::write(&target, &raw);
    let result = match write_result {
        Ok(()) => {
            let path_text = target.to_string_lossy().to_string();
            super::content::import_modpack(state, &path_text, None, None, None, None, None, None)
        }
        Err(error) => Ok(json!({"ok": false, "error": error.to_string()})),
    };
    let _ = fs::remove_dir_all(&folder);
    result
}

pub fn import_modpack(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    super::content::import_modpack_api(state, args)
}

// -- dispatch ----------------------------------------------------------------

pub fn dispatch(
    state: &Arc<AppState>,
    method: &str,
    args: &[Value],
) -> Option<Result<Value, String>> {
    match method {
        "versions" => Some(versions(state, args)),
        "builds" => Some(builds(state, args)),
        "create" => Some(create(state, args)),
        "cancel" => Some(cancel(state, args)),
        "update_instance" => Some(update_instance(state, args)),
        "duplicate_profile" => Some(duplicate_profile(state, args)),
        "build_templates" => Some(build_templates(state, args)),
        "save_build_template" => Some(save_build_template(state, args)),
        "create_build_template" => Some(create_build_template(state, args)),
        "build_template_details" => Some(build_template_details(state, args)),
        "template_add_mod" => Some(template_add_mod(state, args)),
        "template_add_pack" => Some(template_add_pack(state, args)),
        "template_add_pack_folder" => Some(template_add_pack_folder(state, args)),
        "template_add_config" => Some(template_add_config(state, args)),
        "template_import_options" => Some(template_import_options(state, args)),
        "template_save_options" => Some(template_save_options(state, args)),
        "template_save_defaults" => Some(template_save_defaults(state, args)),
        "template_set_meta" => Some(template_set_meta(state, args)),
        "template_search" => Some(template_search(state, args)),
        "template_install_modrinth" => Some(template_install_modrinth(state, args)),
        "template_remove_entry" => Some(template_remove_entry(state, args)),
        "template_open_folder" => Some(template_open_folder(state, args)),
        "delete_build_template" => Some(delete_build_template(state, args)),
        "rename_build_template" => Some(rename_build_template(state, args)),
        "set_instance_template_dir" => Some(set_instance_template_dir(state, args)),
        "pick_instance_template_dir" => Some(pick_instance_template_dir(state)),
        "apply_instance_template_to_build" => {
            Some(apply_instance_template_to_build(state, args))
        }
        "add_instance_dir" => Some(add_instance_dir(state, args)),
        "pick_instance_dir" => Some(pick_instance_dir(state)),
        "remove_instance_dir" => Some(remove_instance_dir(state, args)),
        "verify_files" => Some(verify_files(state, args)),
        "backup_worlds" => Some(backup_worlds(state, args)),
        "discover_launcher_instances" => Some(discover_launcher_instances(state, args)),
        "import_launcher_instance" => Some(import_launcher_instance_api(state, args)),
        "pick_modrinth_instance" => Some(pick_modrinth_instance(state, args)),
        "pick_prism_instance" => Some(pick_prism_instance(state, args)),
        "pick_modpack" => Some(pick_modpack(state, args)),
        "import_modpack_upload" => Some(import_modpack_upload(state, args)),
        "import_modpack" => Some(import_modpack(state, args)),
        _ => None,
    }
}


