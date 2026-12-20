//! Full "Optimize this build" action: review first, then apply.
//!
//! Port of ``OptimizeApi`` in ``nexi/api/optimize.py`` together with the
//! supporting logic it uses from ``nexi/optimizer.py``, ``nexi/game_options.py``,
//! ``nexi/jvm.py``, ``nexi/system.py`` and the mod actions it delegates to in
//! ``nexi/api/mods.py``.

use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use rayon::prelude::*;
use serde_json::{json, Map, Value};

use super::{arg, arg_str, emit, status};
use crate::config;
use crate::state::AppState;
use crate::util;

const PARTICLES_LABELS: [(i64, &str); 3] = [(0, "All"), (1, "Decreased"), (2, "Minimal")];

const CACHE_TTL_SECS: u64 = 600;

struct CatalogEntry {
    slug: &'static str,
    title: &'static str,
    loaders: &'static [&'static str],
    group: Option<&'static str>,
    why: &'static str,
}

const CATALOG: [CatalogEntry; 14] = [
    CatalogEntry {
        slug: "sodium",
        title: "Sodium",
        loaders: &["fabric", "neoforge"],
        group: Some("renderer"),
        why: "Modern renderer with far higher FPS and fewer stutters.",
    },
    CatalogEntry {
        slug: "lithium",
        title: "Lithium",
        loaders: &["fabric", "neoforge"],
        group: None,
        why: "Optimizes the game and server tick loop.",
    },
    CatalogEntry {
        slug: "ferrite-core",
        title: "FerriteCore",
        loaders: &["fabric", "forge", "neoforge"],
        group: None,
        why: "Cuts the memory used by block and item models.",
    },
    CatalogEntry {
        slug: "krypton",
        title: "Krypton",
        loaders: &["fabric"],
        group: None,
        why: "Improves the network stack for smoother multiplayer.",
    },
    CatalogEntry {
        slug: "c2me-fabric",
        title: "C2ME",
        loaders: &["fabric"],
        group: None,
        why: "Speeds up chunk loading and generation on multiple threads.",
    },
    CatalogEntry {
        slug: "dynamic-fps",
        title: "Dynamic FPS",
        loaders: &["fabric", "forge", "neoforge"],
        group: None,
        why: "Lowers FPS while the window is in the background.",
    },
    CatalogEntry {
        slug: "entityculling",
        title: "Entity Culling",
        loaders: &["fabric", "forge", "neoforge"],
        group: None,
        why: "Skips rendering entities hidden behind blocks.",
    },
    CatalogEntry {
        slug: "immediatelyfast",
        title: "ImmediatelyFast",
        loaders: &["fabric", "forge", "neoforge"],
        group: None,
        why: "Batches HUD and text rendering.",
    },
    CatalogEntry {
        slug: "badoptimizations",
        title: "BadOptimizations",
        loaders: &["fabric", "forge", "neoforge"],
        group: None,
        why: "Small fixes across rendering and game logic.",
    },
    CatalogEntry {
        slug: "modernfix",
        title: "ModernFix",
        loaders: &["fabric", "forge", "neoforge"],
        group: None,
        why: "Faster startup and lower memory use, especially on Forge.",
    },
    CatalogEntry {
        slug: "memoryleakfix",
        title: "MemoryLeakFix",
        loaders: &["fabric", "forge", "neoforge"],
        group: None,
        why: "Patches known memory leaks in the game.",
    },
    CatalogEntry {
        slug: "saturn",
        title: "Saturn",
        loaders: &["fabric", "forge", "neoforge"],
        group: None,
        why: "Reduces memory use and tick overhead.",
    },
    CatalogEntry {
        slug: "canary",
        title: "Canary",
        loaders: &["forge", "neoforge"],
        group: None,
        why: "Performance patches for Forge and NeoForge.",
    },
    CatalogEntry {
        slug: "embeddium",
        title: "Embeddium",
        loaders: &["forge", "neoforge"],
        group: Some("renderer"),
        why: "Sodium-style renderer for Forge and NeoForge.",
    },
];

struct CacheEntry {
    at: Instant,
    resolved: Vec<Value>,
    skipped: Vec<Value>,
}

fn resolve_cache() -> &'static Mutex<HashMap<(String, String), CacheEntry>> {
    static CACHE: OnceLock<Mutex<HashMap<(String, String), CacheEntry>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

// -- small helpers ----------------------------------------------------------

fn percent_encode(value: &str) -> String {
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

fn value_str(value: Option<&Value>) -> String {
    util::str_of(value)
}

fn as_i64(value: Option<&Value>, default: i64) -> i64 {
    util::value_as_i64(value).unwrap_or(default)
}

fn loader_family(loader: &str) -> String {
    let value = loader.trim().to_lowercase();
    if value == "quilt" {
        "fabric".to_string()
    } else {
        value
    }
}

fn loader_label(family: &str) -> String {
    match family {
        "fabric" => "Fabric".to_string(),
        "forge" => "Forge".to_string(),
        "neoforge" => "NeoForge".to_string(),
        "quilt" => "Quilt".to_string(),
        other => {
            let mut chars = other.chars();
            match chars.next() {
                Some(first) => first.to_uppercase().collect::<String>() + chars.as_str(),
                None => String::new(),
            }
        }
    }
}

fn instance_game_dir(root: &Path) -> PathBuf {
    root.join("minecraft")
}

fn instance_mods_dir(root: &Path) -> PathBuf {
    instance_game_dir(root).join("mods")
}

fn java_args_of(instance: &Value) -> Vec<String> {
    match instance.get("java_args") {
        Some(Value::Array(items)) => items.iter().map(|v| util::str_of(Some(v))).collect(),
        Some(Value::String(text)) => text
            .replace('\n', " ")
            .split_whitespace()
            .map(str::to_string)
            .collect(),
        _ => Vec::new(),
    }
}

fn instance_base_version(instance: &Value) -> String {
    let version_id = util::str_of(instance.get("version"));
    let meta = crate::versions::version_meta(&config::minecraft_dir().to_string_lossy(), &version_id);
    crate::versions::game_version_of(&meta)
}

fn detect_loader_for(instance: &Value) -> String {
    let version_id = util::str_of(instance.get("version"));
    let mc = config::minecraft_dir();
    let meta = crate::versions::version_meta(&mc.to_string_lossy(), &version_id);
    match crate::versions::load_version(&meta, &mc.to_string_lossy()) {
        Ok(loaded) => crate::versions::detect_loader(&loaded),
        Err(_) => "any".to_string(),
    }
}

/// ``_instance_game`` from ``ModsApi``: (instance, game version, loader).
fn instance_game(state: &Arc<AppState>) -> (Option<Value>, String, String) {
    let instance = {
        let core = state.core.lock().unwrap();
        core.active_instance_index()
            .map(|index| core.instances[index].clone())
    };
    let Some(instance) = instance else {
        return (None, String::new(), "any".to_string());
    };
    let game = {
        let base = instance_base_version(&instance);
        if base.is_empty() {
            util::str_of(instance.get("version"))
        } else {
            base
        }
    };
    let detected = detect_loader_for(&instance);
    (Some(instance), game, detected)
}

fn normalize_defaults(instance: &Value) -> Map<String, Value> {
    let raw = instance.get("game_defaults").cloned().unwrap_or(Value::Null);
    let text = crate::extras::game_options_normalize(&raw.to_string());
    match serde_json::from_str::<Value>(&text) {
        Ok(Value::Object(map)) => map,
        _ => Map::new(),
    }
}

fn read_game_options(game_dir: &Path) -> Map<String, Value> {
    let path = game_dir.join("options.txt");
    let raw = match fs::read(&path) {
        Ok(bytes) => String::from_utf8_lossy(&bytes).to_string(),
        Err(_) => String::new(),
    };
    let text = crate::extras::game_options_read_text(&raw);
    match serde_json::from_str::<Value>(&text) {
        Ok(Value::Object(map)) => map,
        _ => Map::new(),
    }
}

fn current_options(instance: &Value, root: &Path) -> Map<String, Value> {
    let mut current = normalize_defaults(instance);
    for (key, value) in read_game_options(&instance_game_dir(root)) {
        current.insert(key, value);
    }
    current
}

fn merge_maps(base: &mut Map<String, Value>, updates: &Map<String, Value>) {
    for (key, value) in updates {
        base.insert(key.clone(), value.clone());
    }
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

fn resolve_mod_file(mods_dir: &Path, filename: &str) -> Option<PathBuf> {
    let found = crate::instances::resolve_mod_file(&mods_dir.to_string_lossy(), filename);
    if found.is_empty() {
        None
    } else {
        Some(PathBuf::from(found))
    }
}

// -- Modrinth helpers -------------------------------------------------------

fn modrinth_get(path: &str, params: &[(&str, String)], timeout_secs: u64) -> Result<Value, String> {
    let mut url = format!("{}{}", config::MODRINTH_API, path);
    if !params.is_empty() {
        let query: Vec<String> = params
            .iter()
            .map(|(key, value)| format!("{}={}", percent_encode(key), percent_encode(value)))
            .collect();
        url.push('?');
        url.push_str(&query.join("&"));
    }
    let raw = crate::net::http_get(&url, timeout_secs)?;
    serde_json::from_slice(&raw).map_err(|error| error.to_string())
}

fn mod_versions_api(
    project: &str,
    game: &str,
    loader: &str,
    timeout_secs: u64,
) -> Result<Vec<Value>, String> {
    let mut params: Vec<(&str, String)> = Vec::new();
    if !game.is_empty() {
        params.push(("game_versions", json!([game]).to_string()));
    }
    if !loader.is_empty() && loader != "any" {
        params.push(("loaders", json!([loader]).to_string()));
    }
    let path = format!("/project/{}/version", percent_encode(project));
    let data = modrinth_get(&path, &params, timeout_secs)?;
    let text = match data {
        Value::Array(items) => Value::Array(items).to_string(),
        _ => "[]".to_string(),
    };
    let sorted = crate::misc::mod_versions_sort(&text);
    serde_json::from_str(&sorted).map_err(|error| error.to_string())
}

fn primary_file(version: &Value) -> Option<Value> {
    let text = crate::misc::modrinth_primary_file(&version.to_string());
    if text == "None" {
        return None;
    }
    serde_json::from_str(&text).ok()
}

fn required_dependencies(version: &Value) -> Vec<Value> {
    version
        .get("dependencies")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter(|dep| util::str_of(dep.get("dependency_type")) == "required")
                .cloned()
                .collect()
        })
        .unwrap_or_default()
}

fn resolve_dependency(dep: &Value, game: &str, loader: &str) -> Option<Value> {
    if let Some(version_id) = dep.get("version_id").and_then(Value::as_str) {
        if !version_id.is_empty() {
            return modrinth_get(&format!("/version/{}", percent_encode(version_id)), &[], 45).ok();
        }
    }
    let project_id = util::str_of(dep.get("project_id"));
    if project_id.is_empty() {
        return None;
    }
    let versions = mod_versions_api(&project_id, game, loader, 45).ok()?;
    versions.into_iter().next()
}

// -- optimizer --------------------------------------------------------------

fn version_number_of(version: &Value) -> String {
    let number = util::str_of(version.get("version_number"));
    if number.is_empty() {
        util::str_of(version.get("name"))
    } else {
        number
    }
}

fn resolve_entry(
    entry: &CatalogEntry,
    game: &str,
    loader: &str,
) -> (Option<Value>, Option<Value>, bool) {
    let title = entry.title;
    let versions = match mod_versions_api(entry.slug, game, loader, 8) {
        Ok(versions) => versions,
        Err(error) => {
            if let Some(rest) = error.strip_prefix("HTTP ") {
                let code: i64 = rest
                    .chars()
                    .take_while(|c| c.is_ascii_digit())
                    .collect::<String>()
                    .parse()
                    .unwrap_or(0);
                let reason = if code == 404 {
                    "This mod is no longer on Modrinth.".to_string()
                } else {
                    format!("Modrinth answered HTTP {code}.")
                };
                return (
                    None,
                    Some(json!({"slug": entry.slug, "title": title, "reason": reason})),
                    false,
                );
            }
            return (
                None,
                Some(json!({
                    "slug": entry.slug,
                    "title": title,
                    "reason": format!("Could not reach Modrinth ({error})."),
                })),
                true,
            );
        }
    };
    let file = versions.first().and_then(primary_file);
    let Some(version) = versions.first() else {
        return (
            None,
            Some(json!({
                "slug": entry.slug,
                "title": title,
                "reason": format!("No file for Minecraft {game} ({loader}) on Modrinth."),
            })),
            false,
        );
    };
    let Some(file) = file else {
        return (
            None,
            Some(json!({
                "slug": entry.slug,
                "title": title,
                "reason": format!("No file for Minecraft {game} ({loader}) on Modrinth."),
            })),
            false,
        );
    };
    let project_id = util::str_of(version.get("project_id"));
    if project_id.is_empty() {
        return (
            None,
            Some(json!({
                "slug": entry.slug,
                "title": title,
                "reason": "Modrinth returned no project id.",
            })),
            false,
        );
    }
    let mut version_label = version_number_of(version);
    if version_label.is_empty() {
        version_label = util::str_of(version.get("name"));
    }
    (
        Some(json!({
            "project_id": project_id,
            "slug": entry.slug,
            "title": title,
            "why": entry.why,
            "version_id": util::str_of(version.get("id")),
            "version": version_label,
            "filename": util::str_of(file.get("filename")),
            "size": file.get("size").and_then(Value::as_i64).unwrap_or(0),
        })),
        None,
        false,
    )
}

fn resolve_mods(game: &str, family: &str) -> (Vec<Value>, Vec<Value>) {
    let family = if family.trim().is_empty() {
        "any".to_string()
    } else {
        family.trim().to_lowercase()
    };
    let key = (game.to_string(), family.clone());
    if let Some(entry) = resolve_cache().lock().unwrap().get(&key) {
        if entry.at.elapsed().as_secs() <= CACHE_TTL_SECS {
            return (entry.resolved.clone(), entry.skipped.clone());
        }
    }
    let loader = loader_family(&family);
    let entries: Vec<&CatalogEntry> = CATALOG
        .iter()
        .filter(|entry| entry.loaders.contains(&family.as_str()))
        .collect();
    let results: Vec<(Option<Value>, Option<Value>, bool)> = entries
        .par_iter()
        .map(|entry| resolve_entry(entry, game, &loader))
        .collect();

    let mut chosen_groups: HashSet<&'static str> = HashSet::new();
    let mut resolved: Vec<Value> = Vec::new();
    let mut skipped: Vec<Value> = Vec::new();
    let mut network_error = false;
    for (entry, (item, skip, failed)) in entries.iter().zip(results.into_iter()) {
        if let Some(item) = item {
            match entry.group {
                Some(group) if chosen_groups.contains(group) => {
                    skipped.push(json!({
                        "slug": entry.slug,
                        "title": entry.title,
                        "reason": "Another renderer from this list fits the build better.",
                    }));
                }
                group => {
                    if let Some(group) = group {
                        chosen_groups.insert(group);
                    }
                    resolved.push(item);
                }
            }
        }
        if let Some(skip) = skip {
            skipped.push(skip);
        }
        network_error = network_error || failed;
    }
    if !(network_error && resolved.is_empty()) {
        resolve_cache().lock().unwrap().insert(
            key,
            CacheEntry {
                at: Instant::now(),
                resolved: resolved.clone(),
                skipped: skipped.clone(),
            },
        );
    }
    (resolved, skipped)
}

// -- plan -------------------------------------------------------------------

fn setting_action(id: &str, title: &str, detail: &str, values: Value) -> Value {
    json!({
        "id": id,
        "kind": "setting",
        "title": title,
        "detail": detail,
        "values": values,
        "enabled": true,
    })
}

fn optimize_plan_of(instance: &Value, game: &str, family: &str, core_ram: i64) -> Value {
    let root = PathBuf::from(util::str_of(instance.get("_root")));
    let mods_dir = instance_mods_dir(&root);
    let mut jars: Vec<String> = Vec::new();
    if let Ok(entries) = fs::read_dir(&mods_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file() {
                let name = path
                    .file_name()
                    .map(|v| v.to_string_lossy().to_string())
                    .unwrap_or_default();
                if name.to_lowercase().ends_with(".jar") {
                    jars.push(name.to_lowercase());
                }
            }
        }
    }
    let mod_count = jars.len();
    let optifine = jars.iter().any(|name| name.contains("optifine"));

    let (mut resolved, mut skipped) = resolve_mods(game, family);
    let renderer_installed = jars.iter().any(|name| {
        name.contains("sodium") || name.contains("embeddium") || name.contains("rubidium")
    });
    let mut actions: Vec<Value> = Vec::new();
    let mut installed: Vec<Value> = Vec::new();
    let mut notes: Vec<String> = Vec::new();

    for item in resolved.drain(..) {
        let project_id = util::str_of(item.get("project_id"));
        let slug = util::str_of(item.get("slug"));
        let title = util::str_of(item.get("title"));
        let entry = installed_mod_entry(&root, &project_id, &slug);
        if let Some(entry) = entry {
            let filename = util::str_of(entry.get("filename"));
            let path = resolve_mod_file(&mods_dir, &filename);
            let is_disabled = path
                .as_ref()
                .map(|path| {
                    path.file_name()
                        .map(|name| {
                            name.to_string_lossy().to_lowercase().ends_with(".disabled")
                        })
                        .unwrap_or(false)
                })
                .unwrap_or(false);
            if is_disabled {
                let mut action = Map::new();
                action.insert("id".into(), json!(format!("mod:{slug}")));
                action.insert("kind".into(), json!("mod"));
                action.insert("title".into(), json!(title));
                action.insert(
                    "detail".into(),
                    json!("Installed but switched off — the launcher will enable it."),
                );
                action.insert(
                    "version".into(),
                    json!(util::str_of(entry.get("version_number"))),
                );
                action.insert("filename".into(), json!(filename));
                action.insert("size".into(), json!(0));
                action.insert("project_id".into(), json!(project_id));
                action.insert("slug".into(), json!(slug));
                action.insert("was_disabled".into(), json!(true));
                action.insert("enabled".into(), json!(true));
                actions.push(Value::Object(action));
                continue;
            }
            installed.push(json!({
                "title": title,
                "version": util::str_of(entry.get("version_number")),
                "filename": filename,
            }));
            continue;
        }
        let renderer = slug == "sodium" || slug == "embeddium";
        if optifine && renderer {
            skipped.push(json!({
                "slug": slug,
                "title": title,
                "reason": "OptiFine is installed and conflicts with this renderer.",
            }));
            continue;
        }
        if renderer_installed && renderer {
            skipped.push(json!({
                "slug": slug,
                "title": title,
                "reason": "Another renderer is already installed.",
            }));
            continue;
        }
        let mut action = Map::new();
        action.insert("id".into(), json!(format!("mod:{slug}")));
        action.insert("kind".into(), json!("mod"));
        action.insert("title".into(), json!(title));
        action.insert("detail".into(), json!(util::str_of(item.get("why"))));
        action.insert("version".into(), json!(util::str_of(item.get("version"))));
        action.insert(
            "filename".into(),
            json!(util::str_of(item.get("filename"))),
        );
        action.insert(
            "size".into(),
            item.get("size").cloned().unwrap_or(json!(0)),
        );
        action.insert("project_id".into(), json!(project_id));
        action.insert("slug".into(), json!(slug));
        action.insert("enabled".into(), json!(true));
        actions.push(Value::Object(action));
    }
    if optifine {
        notes.push(
            "OptiFine is installed: remove it for the full effect of the performance mods."
                .to_string(),
        );
    }

    let current = current_options(instance, &root);
    let particles = as_i64(current.get("particles"), 0);
    if particles != 2 {
        let label = PARTICLES_LABELS
            .iter()
            .find(|(value, _)| *value == particles)
            .map(|(_, label)| *label)
            .unwrap_or("All");
        actions.push(setting_action(
            "setting:particles",
            "Particles",
            &format!("{label} → Minimal"),
            json!({"particles": 2}),
        ));
    }
    let render_distance = as_i64(current.get("render_distance"), 12);
    if render_distance > 8 {
        actions.push(setting_action(
            "setting:render_distance",
            "Render distance",
            &format!("{render_distance} chunks → 8 chunks"),
            json!({"render_distance": 8}),
        ));
    }
    let fps_limit = as_i64(current.get("fps_limit"), 260);
    if fps_limit < 260 {
        actions.push(setting_action(
            "setting:fps_limit",
            "Frame rate limit",
            &format!("{fps_limit} → Unlimited"),
            json!({"fps_limit": 260}),
        ));
    }

    let args = java_args_of(instance);
    let current_ram = instance
        .get("ram")
        .and_then(Value::as_i64)
        .filter(|value| *value != 0)
        .unwrap_or(core_ram);
    let new_mods = actions
        .iter()
        .filter(|action| util::str_of(action.get("kind")) == "mod")
        .count();
    let total_gb = crate::system::total_memory_gb();
    let target_ram = crate::misc::optimizer_optimized_ram(
        &(mod_count + new_mods).to_string(),
        &total_gb.to_string(),
        config::RAM_MIN,
        config::RAM_MAX,
    );
    if crate::misc::jvm_preset_id_for(args) != "aikar" || current_ram != target_ram {
        actions.push(json!({
            "id": "jvm",
            "kind": "jvm",
            "title": "Java arguments",
            "detail": format!("Aikar's flags · heap {current_ram} GB → {target_ram} GB"),
            "ram": target_ram,
            "preset": "aikar",
            "enabled": true,
        }));
    } else {
        notes.push("Java flags and memory are already optimal.".to_string());
    }

    json!({
        "game": game,
        "loader": family,
        "loader_label": loader_label(family),
        "mods_count": mod_count,
        "actions": actions,
        "installed": installed,
        "skipped": skipped,
        "notes": notes,
        "ram": target_ram,
    })
}

fn instance_game_for_plan(state: &Arc<AppState>) -> Result<(Value, String, String, i64), Value> {
    let (instance, game, detected) = instance_game(state);
    let Some(instance) = instance else {
        return Err(json!({"ok": false, "error": "Select a build first."}));
    };
    let family = loader_family(&detected);
    if family.is_empty() || family == "any" {
        return Err(json!({
            "ok": false,
            "error": "This build has no mod loader — install Fabric, Forge or NeoForge first.",
        }));
    }
    let core_ram = state.core.lock().unwrap().ram;
    Ok((instance, game, family, core_ram))
}

pub fn optimize_plan(state: &Arc<AppState>) -> Result<Value, String> {
    let (instance, game, family, core_ram) = match instance_game_for_plan(state) {
        Ok(value) => value,
        Err(error) => return Ok(error),
    };
    let mut plan = optimize_plan_of(&instance, &game, &family, core_ram);
    if let Some(map) = plan.as_object_mut() {
        map.insert("ok".into(), json!(true));
        map.insert(
            "name".into(),
            json!(if util::str_of(instance.get("name")).is_empty() {
                "This build".to_string()
            } else {
                util::str_of(instance.get("name"))
            }),
        );
    }
    Ok(plan)
}

// -- mod actions used by apply/disable --------------------------------------

fn read_mods_state(root: &Path) -> Value {
    match util::read_json(&root.join("installed_mods.json")) {
        Some(value @ Value::Object(_)) => value,
        _ => json!({}),
    }
}

fn write_mods_state(root: &Path, data: &Value) {
    util::write_json(&root.join("installed_mods.json"), data);
}

fn safe_filename(name: &str) -> String {
    let text = name.replace('\\', "/");
    let base = text.rsplit('/').next().unwrap_or("").trim();
    if base.is_empty() {
        "mod.jar".to_string()
    } else {
        base.to_string()
    }
}

fn mod_state_entry(
    version: &Value,
    file: &Value,
    project: &str,
    slug: &str,
    title: &str,
    source: &str,
) -> Value {
    let filename = {
        let raw = file.get("filename").and_then(Value::as_str).unwrap_or("mod.jar");
        safe_filename(raw)
    };
    let entry_title = if title.is_empty() {
        util::str_of(version.get("name"))
    } else {
        title.to_string()
    };
    json!({
        "filename": filename,
        "version_id": util::str_of(version.get("id")),
        "version_number": util::str_of(version.get("version_number")),
        "date_published": util::str_of(version.get("date_published")),
        "project_id": project,
        "slug": slug,
        "title": entry_title,
        "source": source,
        "icon_url": "",
    })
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
        ("neoforge", ["neoforge"].as_slice()),
        ("fabric", ["fabric"].as_slice()),
        ("quilt", ["quilt"].as_slice()),
        ("forge", ["forge"].as_slice()),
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

fn versions_for_profile(project: &str, game: &str, loader: &str) -> Result<Vec<Value>, String> {
    let versions = mod_versions_api(project, game, loader, 45)?;
    if !versions.is_empty() {
        return Ok(versions);
    }
    let family = loader_family(loader);
    if family.is_empty() || family == "any" {
        return Ok(versions);
    }
    let broad = match mod_versions_api(project, game, "any", 45) {
        Ok(broad) => broad,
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
                || loaders.iter().any(|item| {
                    loader_family(&util::str_of(Some(item))) == family
                })
        })
        .collect())
}

fn mods_install_internal(
    state: &Arc<AppState>,
    project_id: &str,
    loader: &str,
    slug: &str,
    game_version: &str,
) -> Value {
    let (instance, profile_game, detected) = instance_game(state);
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
    let result: Result<Value, String> = (|| {
        let versions = versions_for_profile(project_id, &game, &loader)?;
        if versions.is_empty() {
            let suffix = if loader == "any" {
                String::new()
            } else {
                format!(" ({loader})")
            };
            return Ok(json!({"ok": false, "error": format!("No files for {where_text}{suffix}.")}));
        }
        let mut state_map = match read_mods_state(&root) {
            Value::Object(map) => map,
            _ => Map::new(),
        };
        let mut pending: VecDeque<Value> = VecDeque::new();
        pending.push_back(versions[0].clone());
        let mut handled: HashSet<String> = HashSet::new();
        let mut installed: Vec<String> = Vec::new();
        while !pending.is_empty() && handled.len() < 25 {
            let version = pending.pop_front().unwrap();
            let project = {
                let pid = util::str_of(version.get("project_id"));
                if pid.is_empty() {
                    project_id.to_string()
                } else {
                    pid
                }
            };
            if handled.contains(&project) {
                continue;
            }
            handled.insert(project.clone());
            let Some(file) = primary_file(&version) else {
                continue;
            };
            let raw_name = file
                .get("filename")
                .and_then(Value::as_str)
                .unwrap_or("mod.jar");
            let target = mods_dir.join(safe_filename(raw_name));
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
                        let _ = fs::rename(&existing, &target);
                        installed.push(format!("{target_name} (enabled)"));
                    } else {
                        installed.push(format!("{target_name} (already in mods)"));
                    }
                }
                None => {
                    status(state, "mods", &format!("Downloading {target_name}…"), false);
                    let mut payload = Map::new();
                    payload.insert("task".into(), json!("mods"));
                    payload.insert("on".into(), json!(true));
                    payload.insert(
                        "label".into(),
                        json!(format!("Downloading {target_name}")),
                    );
                    emit(state, "busy", payload);
                    let _ = fs::create_dir_all(&mods_dir);
                    let url = util::str_of(file.get("url"));
                    let size = file.get("size").and_then(Value::as_u64);
                    crate::net::download_file(&url, &target, size, None, 180, |_d, _t| {})
                        .map_err(|error| error.to_string())?;
                    installed.push(target_name);
                }
            }
            let entry_slug = if project == project_id { slug } else { "" };
            state_map.insert(
                project.clone(),
                mod_state_entry(&version, &file, &project, entry_slug, "", "modrinth"),
            );
            for dep in required_dependencies(&version) {
                if let Some(dep_version) = resolve_dependency(&dep, &game, &loader) {
                    pending.push_back(dep_version);
                }
            }
        }
        if !state_map.is_empty() {
            write_mods_state(&root, &Value::Object(state_map));
        }
        if !installed.is_empty() {
            let message = format!("Installed: {}", installed.join(", "));
            status(state, "mods", &message, false);
            return Ok(json!({"ok": true, "message": message}));
        }
        Ok(json!({"ok": false, "error": "No downloadable files found for this mod."}))
    })();
    match result {
        Ok(value) => value,
        Err(error) => {
            let message = format!("Install failed: {error}");
            status(state, "mods", &message, true);
            json!({"ok": false, "error": message})
        }
    }
}

fn mods_uninstall_internal(state: &Arc<AppState>, project_id: &str, filename: &str) -> Value {
    let (instance, _game, _loader) = instance_game(state);
    let Some(instance) = instance else {
        return json!({"ok": false, "error": "No profile selected."});
    };
    let root = PathBuf::from(util::str_of(instance.get("_root")));
    let mods_dir = instance_mods_dir(&root);
    let mut state_map = match read_mods_state(&root) {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    let project = project_id.to_string();
    let entry_filename = state_map
        .get(&project)
        .and_then(|entry| entry.get("filename"))
        .map(|value| util::str_of(Some(value)))
        .unwrap_or_default();
    let target_name = if entry_filename.is_empty() {
        filename.to_string()
    } else {
        entry_filename
    };
    let target = if target_name.is_empty() {
        None
    } else {
        resolve_mod_file(&mods_dir, &target_name)
    };
    let Some(target) = target else {
        return json!({"ok": false, "error": "This mod is not installed in this profile."});
    };
    if let Err(error) = fs::remove_file(&target) {
        let message = format!(
            "Could not delete {}: {error}",
            target.file_name().map(|v| v.to_string_lossy()).unwrap_or_default()
        );
        status(state, "mods", &message, true);
        return json!({"ok": false, "error": message});
    }
    let target_name = target
        .file_name()
        .map(|v| v.to_string_lossy().to_string())
        .unwrap_or_default();
    let disabled_name = format!("{target_name}.disabled");
    state_map.retain(|pid, value| {
        if *pid == project {
            return false;
        }
        let fname = util::str_of(value.get("filename"));
        !(value.is_object() && (fname == target_name || fname == disabled_name))
    });
    write_mods_state(&root, &Value::Object(state_map));
    let message = format!("Removed {target_name}.");
    status(state, "mods", &message, false);
    json!({"ok": true, "message": message})
}

fn mods_toggle_internal(
    state: &Arc<AppState>,
    filename: &str,
    enabled: bool,
    instance_slug: &str,
) -> Value {
    let instance = {
        let core = state.core.lock().unwrap();
        if instance_slug.is_empty() {
            core.active_instance_index()
                .map(|index| core.instances[index].clone())
        } else {
            core.instances
                .iter()
                .find(|item| util::str_of(item.get("_slug")) == instance_slug)
                .cloned()
        }
    };
    let Some(instance) = instance else {
        return json!({"ok": false, "error": "No profile selected."});
    };
    let root = PathBuf::from(util::str_of(instance.get("_root")));
    let mods_dir = instance_mods_dir(&root);
    let Some(path) = resolve_mod_file(&mods_dir, filename) else {
        let note = "This mod is not installed in this profile.".to_string();
        status(state, "mods", &note, true);
        return json!({"ok": false, "error": note});
    };
    let name = path
        .file_name()
        .map(|v| v.to_string_lossy().to_string())
        .unwrap_or_default();
    let lower = name.to_lowercase();
    let target = if enabled && lower.ends_with(".jar.disabled") {
        Some(path.with_file_name(&name[..name.len() - ".disabled".len()]))
    } else if !enabled && lower.ends_with(".jar") {
        Some(path.with_file_name(format!("{name}.disabled")))
    } else {
        None
    };
    let (target, note) = match target {
        None => (path, "unchanged"),
        Some(target) => {
            if target.exists() {
                let target_name = target
                    .file_name()
                    .map(|v| v.to_string_lossy().to_string())
                    .unwrap_or_default();
                let note = format!("{target_name} already exists in the mods folder.");
                status(state, "mods", &note, true);
                return json!({"ok": false, "error": note});
            }
            if let Err(error) = fs::rename(&path, &target) {
                let note = format!("Could not rename {name}: {error}");
                status(state, "mods", &note, true);
                return json!({"ok": false, "error": note});
            }
            (target, "changed")
        }
    };
    let target_name = target
        .file_name()
        .map(|v| v.to_string_lossy().to_string())
        .unwrap_or_default();
    let mut title = target_name.clone();
    if title.to_lowercase().ends_with(".disabled") {
        title.truncate(title.len() - ".disabled".len());
    }
    let message = if note == "unchanged" {
        format!(
            "{title} is already {}.",
            if enabled { "on" } else { "off" }
        )
    } else {
        format!("{} {title}.", if enabled { "Enabled" } else { "Disabled" })
    };
    status(state, "mods", &message, false);
    json!({
        "ok": true,
        "message": message,
        "filename": target_name,
        "enabled": enabled,
        "changed": note == "changed",
    })
}

// -- apply ------------------------------------------------------------------

fn now_seconds() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_secs_f64())
        .unwrap_or(0.0)
}

fn merge_optimize_record(
    previous: &Map<String, Value>,
    mods: &[Value],
    settings_before: &Map<String, Value>,
    jvm_before: Option<&Value>,
) -> Value {
    let mut record = previous.clone();
    let applied_at = match previous.get("applied_at") {
        Some(value) => value.as_f64().unwrap_or_else(now_seconds),
        None => now_seconds(),
    };
    record.insert("applied_at".into(), json!(applied_at));
    let mut merged: Vec<(String, Value)> = Vec::new();
    let mut merged_keys: HashSet<String> = HashSet::new();
    let old_mods = previous
        .get("mods")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    for item in old_mods.iter().chain(mods.iter()) {
        let Some(obj) = item.as_object() else { continue };
        let mut key = util::str_of(obj.get("project_id"));
        if key.is_empty() {
            key = util::str_of(obj.get("slug"));
        }
        if !key.is_empty() && !merged_keys.contains(&key) {
            merged_keys.insert(key.clone());
            merged.push((key, item.clone()));
        }
    }
    if !merged.is_empty() {
        record.insert(
            "mods".into(),
            Value::Array(merged.into_iter().map(|(_, item)| item).collect()),
        );
    }
    let mut merged_settings = settings_before.clone();
    if let Some(Value::Object(old_settings)) = previous.get("settings_before") {
        for (key, value) in old_settings {
            merged_settings.insert(key.clone(), value.clone());
        }
    }
    if !merged_settings.is_empty() {
        record.insert("settings_before".into(), Value::Object(merged_settings));
    }
    if let Some(jvm) = jvm_before {
        if !matches!(previous.get("jvm_before"), Some(Value::Object(_))) {
            record.insert("jvm_before".into(), jvm.clone());
        }
    }
    Value::Object(record)
}

fn action_error(result: &Value) -> String {
    let error = util::str_of(result.get("error"));
    if error.is_empty() {
        "failed".to_string()
    } else {
        error
    }
}

pub fn optimize_apply(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let (instance, game, family, core_ram) = match instance_game_for_plan(state) {
        Ok(value) => value,
        Err(error) => return Ok(error),
    };
    let chosen_ids: Option<HashSet<String>> = match arg(args, 0) {
        Some(Value::Array(items)) => Some(
            items
                .iter()
                .map(|item| util::str_of(Some(item)))
                .collect(),
        ),
        _ => None,
    };
    let plan = optimize_plan_of(&instance, &game, &family, core_ram);
    let all_actions = plan
        .get("actions")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let chosen: Vec<Value> = all_actions
        .into_iter()
        .filter(|action| match &chosen_ids {
            None => true,
            Some(ids) => ids.contains(&util::str_of(action.get("id"))),
        })
        .collect();
    if chosen.is_empty() {
        return Ok(json!({"ok": false, "error": "Select at least one change."}));
    }

    let root = PathBuf::from(util::str_of(instance.get("_root")));
    let slug = util::str_of(instance.get("_slug"));
    let name = {
        let value = util::str_of(instance.get("name"));
        if value.is_empty() {
            "This build".to_string()
        } else {
            value
        }
    };

    let args_before = java_args_of(&instance);
    let ram_before = instance
        .get("ram")
        .and_then(Value::as_i64)
        .filter(|value| *value != 0)
        .unwrap_or(core_ram);
    let options_before = current_options(&instance, &root);
    let previous = match instance.get("optimize") {
        Some(Value::Object(map)) => map.clone(),
        _ => Map::new(),
    };

    let mut installed: Vec<String> = Vec::new();
    let mut recorded_mods: Vec<Value> = Vec::new();
    let mut failed: Vec<String> = Vec::new();
    for action in &chosen {
        if util::str_of(action.get("kind")) != "mod" {
            continue;
        }
        let title = util::str_of(action.get("title"));
        status(state, "mods", &format!("Installing {title}…"), false);
        let result = mods_install_internal(
            state,
            &util::str_of(action.get("project_id")),
            &family,
            &util::str_of(action.get("slug")),
            &game,
        );
        if util::truthy(result.get("ok")) {
            installed.push(title.clone());
            let mut record = Map::new();
            record.insert(
                "project_id".into(),
                action.get("project_id").cloned().unwrap_or(Value::Null),
            );
            record.insert("slug".into(), action.get("slug").cloned().unwrap_or(Value::Null));
            record.insert(
                "filename".into(),
                action.get("filename").cloned().unwrap_or(Value::Null),
            );
            record.insert("title".into(), json!(title));
            record.insert(
                "was_disabled".into(),
                json!(util::truthy(action.get("was_disabled"))),
            );
            recorded_mods.push(Value::Object(record));
        } else {
            failed.push(format!("{title}: {}", action_error(&result)));
        }
    }

    let mut settings = Map::new();
    for action in &chosen {
        if util::str_of(action.get("kind")) == "setting" {
            if let Some(Value::Object(values)) = action.get("values") {
                for (key, value) in values {
                    settings.insert(key.clone(), value.clone());
                }
            }
        }
    }

    let switched = {
        let core = state.core.lock().unwrap();
        core.selected_slug != slug
    };
    if switched {
        let message = format!(
            "\"{name}\": mods were installed, but the build was switched before the remaining steps were applied."
        );
        return Ok(json!({
            "ok": !installed.is_empty(),
            "message": message,
            "installed": installed,
            "failed": failed,
            "state": super::profiles::state(state),
        }));
    }

    let mut settings_before = Map::new();
    if !settings.is_empty() {
        let mut base = normalize_defaults(&instance);
        merge_maps(&mut base, &read_game_options(&instance_game_dir(&root)));
        merge_maps(&mut base, &settings);
        let result = super::profiles::apply_game_defaults(state, &[Value::Object(base)])?;
        if util::truthy(result.get("ok")) {
            for key in settings.keys() {
                if let Some(value) = options_before.get(key) {
                    settings_before.insert(key.clone(), value.clone());
                }
            }
        } else {
            failed.push(format!("Game settings: {}", action_error(&result)));
        }
    }

    let jvm = chosen
        .iter()
        .find(|action| util::str_of(action.get("kind")) == "jvm")
        .cloned();
    let mut jvm_before: Option<Value> = None;
    {
        let mut core = state.core.lock().unwrap();
        let active_index = core.active_instance_index();
        match active_index {
            None => failed.push("Java arguments: profile disappeared".to_string()),
            Some(index) => {
                if let Some(jvm) = &jvm {
                    jvm_before = Some(json!({
                        "java_args": args_before,
                        "ram": ram_before,
                    }));
                    let preset_args = crate::misc::jvm_preset_args("aikar");
                    let ram = jvm.get("ram").and_then(Value::as_i64).unwrap_or(core_ram);
                    {
                        let active = &mut core.instances[index];
                        if let Some(map) = active.as_object_mut() {
                            map.insert("java_args".into(), json!(preset_args));
                            map.insert("ram".into(), json!(ram));
                        }
                    }
                    core.ram = ram;
                }
                if !recorded_mods.is_empty() || !settings_before.is_empty() || jvm_before.is_some()
                {
                    let merged = merge_optimize_record(
                        &previous,
                        &recorded_mods,
                        &settings_before,
                        jvm_before.as_ref(),
                    );
                    if let Some(map) = core.instances[index].as_object_mut() {
                        map.insert("optimize".into(), merged);
                    }
                }
                crate::state::write_instance(&root, &core.instances[index]);
                core.save();
            }
        }
    }

    let mut parts: Vec<String> = Vec::new();
    if !installed.is_empty() {
        parts.push(format!("installed {} mods", installed.len()));
    }
    if !settings.is_empty() {
        parts.push(format!("tuned {} game settings", settings.len()));
    }
    if jvm.is_some() {
        let ram = jvm
            .as_ref()
            .and_then(|action| action.get("ram"))
            .and_then(Value::as_i64)
            .unwrap_or(0);
        parts.push(format!("set {ram} GB and Aikar's flags"));
    }
    let mut message = if parts.is_empty() {
        format!("Nothing was changed for \"{name}\".")
    } else {
        format!("\"{name}\" optimized: {}.", parts.join(", "))
    };
    if !failed.is_empty() {
        message.push_str(&format!(
            " {} step(s) failed: {}",
            failed.len(),
            failed.join("; ")
        ));
    }
    crate::logging::info(
        "optimize",
        &format!(
            "Profile optimized: slug={slug:?} mods={} settings={} ram={:?} failed={}",
            installed.len(),
            settings.len(),
            jvm.as_ref().and_then(|action| action.get("ram")).and_then(Value::as_i64),
            failed.len()
        ),
    );
    Ok(json!({
        "ok": !parts.is_empty(),
        "message": message,
        "installed": installed,
        "failed": failed,
        "state": super::profiles::state(state),
    }))
}

// -- disable ----------------------------------------------------------------

fn active_instance(state: &Arc<AppState>) -> Option<Value> {
    let core = state.core.lock().unwrap();
    core.active_instance_index()
        .map(|index| core.instances[index].clone())
}

pub fn optimize_disable_plan(state: &Arc<AppState>) -> Result<Value, String> {
    let Some(instance) = active_instance(state) else {
        return Ok(json!({"ok": false, "error": "Select a build first."}));
    };
    let record = match instance.get("optimize") {
        Some(Value::Object(map)) => map.clone(),
        _ => Map::new(),
    };
    if record.is_empty() {
        return Ok(json!({
            "ok": false,
            "error": "The launcher has not optimized this build.",
        }));
    }
    let root = PathBuf::from(util::str_of(instance.get("_root")));
    let mods_dir = instance_mods_dir(&root);
    let mut mods: Vec<Value> = Vec::new();
    if let Some(Value::Array(items)) = record.get("mods") {
        for item in items {
            let Some(obj) = item.as_object() else { continue };
            let project_id = util::str_of(obj.get("project_id"));
            let slug = util::str_of(obj.get("slug"));
            let mut entry = installed_mod_entry(&root, &project_id, &slug);
            if entry.is_none() {
                let path = resolve_mod_file(&mods_dir, &util::str_of(obj.get("filename")));
                let Some(path) = path else { continue };
                entry = Some(json!({
                    "filename": path.file_name().map(|v| v.to_string_lossy().to_string()).unwrap_or_default()
                }));
            }
            let entry = entry.unwrap_or(Value::Null);
            let detail = {
                let entry_name = util::str_of(entry.get("filename"));
                if entry_name.is_empty() {
                    util::str_of(obj.get("filename"))
                } else {
                    entry_name
                }
            };
            let title = {
                let value = util::str_of(obj.get("title"));
                if !value.is_empty() {
                    value
                } else {
                    let slug = util::str_of(obj.get("slug"));
                    if slug.is_empty() {
                        "Mod".to_string()
                    } else {
                        slug
                    }
                }
            };
            mods.push(json!({"title": title, "detail": detail}));
        }
    }

    let mut settings: Vec<Value> = Vec::new();
    if let Some(Value::Object(before)) = record.get("settings_before") {
        for (key, value) in before {
            let label = match key.as_str() {
                "particles" => "Particles",
                "render_distance" => "Render distance",
                "fps_limit" => "Frame rate limit",
                other => other,
            };
            let detail = if key == "particles" {
                let number = as_i64(Some(value), 0);
                let particle = PARTICLES_LABELS
                    .iter()
                    .find(|(v, _)| *v == number)
                    .map(|(_, label)| *label)
                    .unwrap_or("All");
                format!("Restore: {particle}")
            } else if key == "render_distance" {
                format!("Restore: {} chunks", as_i64(Some(value), 0))
            } else if key == "fps_limit" {
                let number = as_i64(Some(value), 0);
                if number >= 260 {
                    "Restore: Unlimited".to_string()
                } else {
                    format!("Restore: {number}")
                }
            } else {
                format!("Restore: {}", util::str_of(Some(value)))
            };
            settings.push(json!({"title": label, "detail": detail}));
        }
    }

    let mut jvm_row: Option<Value> = None;
    if let Some(Value::Object(jvm)) = record.get("jvm_before") {
        let args: Vec<String> = jvm
            .get("java_args")
            .and_then(Value::as_array)
            .map(|items| items.iter().map(|v| util::str_of(Some(v))).collect())
            .unwrap_or_default();
        let label = if args.is_empty() {
            "Launcher default".to_string()
        } else {
            crate::misc::jvm_preset_label(&crate::misc::jvm_preset_id_for(args))
        };
        let mut detail = format!("Restore: {label}");
        if let Some(ram) = jvm.get("ram").and_then(Value::as_i64) {
            if ram != 0 {
                detail.push_str(&format!(" · {ram} GB"));
            }
        }
        jvm_row = Some(json!({"title": "Java arguments", "detail": detail}));
    }

    if mods.is_empty() && settings.is_empty() && jvm_row.is_none() {
        return Ok(json!({"ok": false, "error": "There is nothing to restore."}));
    }
    let name = {
        let value = util::str_of(instance.get("name"));
        if value.is_empty() {
            "This build".to_string()
        } else {
            value
        }
    };
    Ok(json!({
        "ok": true,
        "name": name,
        "mods": mods,
        "settings": settings,
        "jvm": jvm_row.unwrap_or(Value::Null),
    }))
}

pub fn optimize_disable(state: &Arc<AppState>) -> Result<Value, String> {
    let Some(instance) = active_instance(state) else {
        return Ok(json!({"ok": false, "error": "Select a build first."}));
    };
    let record = match instance.get("optimize") {
        Some(Value::Object(map)) => map.clone(),
        _ => Map::new(),
    };
    if record.is_empty() {
        return Ok(json!({
            "ok": false,
            "error": "The launcher has not optimized this build.",
        }));
    }
    let root = PathBuf::from(util::str_of(instance.get("_root")));
    let slug = util::str_of(instance.get("_slug"));
    let name = {
        let value = util::str_of(instance.get("name"));
        if value.is_empty() {
            "This build".to_string()
        } else {
            value
        }
    };

    let mut removed: Vec<String> = Vec::new();
    let mut failed: Vec<String> = Vec::new();
    if let Some(Value::Array(items)) = record.get("mods") {
        for item in items {
            let Some(obj) = item.as_object() else { continue };
            let project_id = util::str_of(obj.get("project_id"));
            let mod_slug = util::str_of(obj.get("slug"));
            let mut entry = installed_mod_entry(&root, &project_id, &mod_slug);
            if entry.is_none() {
                let path = resolve_mod_file(
                    &instance_mods_dir(&root),
                    &util::str_of(obj.get("filename")),
                );
                let Some(path) = path else { continue };
                entry = Some(json!({
                    "filename": path.file_name().map(|v| v.to_string_lossy().to_string()).unwrap_or_default()
                }));
            }
            let entry = entry.unwrap_or(Value::Null);
            let filename = {
                let value = util::str_of(entry.get("filename"));
                if value.is_empty() {
                    util::str_of(obj.get("filename"))
                } else {
                    value
                }
            };
            let was_disabled = util::truthy(obj.get("was_disabled"));
            let result = if was_disabled {
                mods_toggle_internal(state, &filename, false, &slug)
            } else {
                mods_uninstall_internal(state, &project_id, &filename)
            };
            if util::truthy(result.get("ok")) {
                let title = {
                    let value = util::str_of(obj.get("title"));
                    if !value.is_empty() {
                        value
                    } else if !mod_slug.is_empty() {
                        mod_slug
                    } else {
                        "Mod".to_string()
                    }
                };
                removed.push(title);
            } else {
                let title = {
                    let value = util::str_of(obj.get("title"));
                    if !value.is_empty() {
                        value
                    } else if !mod_slug.is_empty() {
                        mod_slug
                    } else {
                        "Mod".to_string()
                    }
                };
                failed.push(format!("{title}: {}", action_error(&result)));
            }
        }
    }

    let before = match record.get("settings_before") {
        Some(Value::Object(map)) => map.clone(),
        _ => Map::new(),
    };
    let switched = {
        let core = state.core.lock().unwrap();
        core.selected_slug != slug
    };
    if switched {
        let message = format!(
            "\"{name}\": the launcher removed its mods, but the build was switched before settings were restored."
        );
        return Ok(json!({
            "ok": !removed.is_empty(),
            "message": message,
            "removed": removed,
            "failed": failed,
            "state": super::profiles::state(state),
        }));
    }

    let mut restored_settings = 0usize;
    if !before.is_empty() {
        let mut base = normalize_defaults(&instance);
        merge_maps(&mut base, &read_game_options(&instance_game_dir(&root)));
        for (key, value) in &before {
            if base.contains_key(key) {
                base.insert(key.clone(), value.clone());
            }
        }
        let result = super::profiles::apply_game_defaults(state, &[Value::Object(base)])?;
        if util::truthy(result.get("ok")) {
            restored_settings = before.len();
        } else {
            failed.push(format!("Game settings: {}", action_error(&result)));
        }
    }

    let jvm = record.get("jvm_before").cloned();
    let restored_jvm = matches!(jvm, Some(Value::Object(_)));
    {
        let mut core = state.core.lock().unwrap();
        if let Some(index) = core.active_instance_index() {
            let active_slug = util::str_of(core.instances[index].get("_slug"));
            if active_slug == slug {
                if let Some(Value::Object(jvm)) = &jvm {
                    let args: Vec<String> = jvm
                        .get("java_args")
                        .and_then(Value::as_array)
                        .map(|items| items.iter().map(|v| util::str_of(Some(v))).collect())
                        .unwrap_or_default();
                    let ram_raw = jvm
                        .get("ram")
                        .and_then(Value::as_i64)
                        .filter(|value| *value != 0)
                        .unwrap_or(core.ram);
                    let ram = ram_raw.max(config::RAM_MIN).min(config::RAM_MAX);
                    {
                        let active = &mut core.instances[index];
                        if let Some(map) = active.as_object_mut() {
                            if !args.is_empty() {
                                map.insert("java_args".into(), json!(args));
                            } else {
                                map.remove("java_args");
                            }
                            map.insert("ram".into(), json!(ram));
                        }
                    }
                    core.ram = ram;
                }
                if failed.is_empty() {
                    if let Some(map) = core.instances[index].as_object_mut() {
                        map.remove("optimize");
                    }
                }
                crate::state::write_instance(&root, &core.instances[index]);
                core.save();
            }
        }
    }

    let mut parts: Vec<String> = Vec::new();
    if !removed.is_empty() {
        parts.push(format!("removed {} mods", removed.len()));
    }
    if restored_settings > 0 {
        parts.push(format!("restored {restored_settings} game settings"));
    }
    if restored_jvm {
        parts.push("restored Java flags and memory".to_string());
    }
    let mut message = if parts.is_empty() {
        format!("Optimization turned off for \"{name}\".")
    } else {
        format!("Optimization turned off for \"{name}\": {}.", parts.join(", "))
    };
    if !failed.is_empty() {
        message.push_str(&format!(
            " {} step(s) failed: {}",
            failed.len(),
            failed.join("; ")
        ));
    }
    crate::logging::info(
        "optimize",
        &format!(
            "Profile optimization disabled: slug={slug:?} mods={} settings={} jvm={} failed={}",
            removed.len(),
            restored_settings,
            restored_jvm,
            failed.len()
        ),
    );
    Ok(json!({
        "ok": failed.is_empty(),
        "message": message,
        "removed": removed,
        "failed": failed,
        "state": super::profiles::state(state),
    }))
}

pub fn dispatch(
    state: &Arc<AppState>,
    method: &str,
    args: &[Value],
) -> Option<Result<Value, String>> {
    match method {
        "optimize_plan" => Some(optimize_plan(state)),
        "optimize_apply" => Some(optimize_apply(state, args)),
        "optimize_disable_plan" => Some(optimize_disable_plan(state)),
        "optimize_disable" => Some(optimize_disable(state)),
        _ => None,
    }
}

#[allow(dead_code)]
fn _keep_arg(_state: &Arc<AppState>, _args: &[Value]) {
    let _ = arg_str(&[], 0);
}
