//! Profile selection, summaries and the launcher state payload
//! (port of ``ProfilesApi`` in ``nexi/api/profiles.py``).

use std::path::{Path, PathBuf};
use std::sync::Arc;

use base64::Engine as _;
use serde_json::{json, Map, Value};

use super::{arg, arg_str};
use crate::config;
use crate::instances;
use crate::logging;
use crate::media;
use crate::misc;
use crate::state::{self, AppState, Core};
use crate::util;
use crate::versions;

fn instance_game_dir(root: &Path) -> PathBuf {
    root.join("minecraft")
}

fn instance_mods_dir(root: &Path) -> PathBuf {
    instance_game_dir(root).join("mods")
}

fn profile_banner_path(root: &Path, name: &str) -> Option<PathBuf> {
    let filename = crate::text_utils::safe_filename(name);
    if filename.is_empty() {
        return None;
    }
    let path = root.join(&filename);
    let suffix = util::suffix_lower(&path);
    if !config::BANNER_SUFFIXES.contains(&suffix.as_str()) || !path.is_file() {
        return None;
    }
    Some(path)
}

fn profile_icon_data_url(root: &Path, name: &str) -> String {
    let filename = crate::text_utils::safe_filename(name);
    if filename.is_empty() {
        return String::new();
    }
    let path = root.join(&filename);
    let suffix = util::suffix_lower(&path);
    if !config::ICON_SUFFIXES.contains(&suffix.as_str()) {
        return String::new();
    }
    let Ok(meta) = std::fs::metadata(&path) else {
        return String::new();
    };
    if !path.is_file() || meta.len() > 4 * 1024 * 1024 {
        return String::new();
    }
    let Ok(raw) = std::fs::read(&path) else {
        return String::new();
    };
    let mime = if suffix == ".jpg" || suffix == ".jpeg" {
        "image/jpeg".to_string()
    } else {
        format!("image/{}", &suffix[1..])
    };
    format!(
        "data:{mime};base64,{}",
        base64::engine::general_purpose::STANDARD.encode(raw)
    )
}

fn java_args_of(instance: &Value) -> Vec<String> {
    match instance.get("java_args") {
        Some(Value::Array(items)) => items.iter().map(|item| util::str_of(Some(item))).collect(),
        Some(Value::String(text)) => text
            .replace('\n', " ")
            .split_whitespace()
            .map(str::to_string)
            .collect(),
        _ => Vec::new(),
    }
}

fn pre_commands_of(instance: &Value) -> Vec<String> {
    match instance.get("pre_commands") {
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| util::str_of(Some(item)).trim().to_string())
            .filter(|item| !item.is_empty())
            .collect(),
        _ => Vec::new(),
    }
}

pub fn summarize(core: &Core, instance: &Value) -> Value {
    let version = util::str_of(instance.get("version"));
    let meta_path = versions::version_meta(&config::minecraft_dir().to_string_lossy(), &version);
    let mut base = version.clone();
    let mut loader = "any".to_string();
    if !meta_path.is_empty() {
        let from_meta = versions::game_version_of(&meta_path);
        if !from_meta.is_empty() {
            base = from_meta;
        }
        if let Ok(loaded) = versions::load_version(&meta_path, &config::minecraft_dir().to_string_lossy()) {
            let detected = versions::detect_loader(&loaded);
            if !detected.is_empty() {
                loader = detected;
            }
        }
    }
    let ram = match util::value_as_i64(instance.get("ram")) {
        Some(value) => value.clamp(config::RAM_MIN, config::RAM_MAX),
        None => core.ram.clamp(config::RAM_MIN, config::RAM_MAX),
    };
    let playtime = util::value_as_i64(instance.get("playtime")).unwrap_or(0).max(0);
    let root = PathBuf::from(util::str_of(instance.get("_root")));
    let banner = profile_banner_path(&root, &util::str_of(instance.get("banner")));
    let account = core
        .account_by_id(&util::str_of(instance.get("account")))
        .map(|item| util::str_of(item.get("id")))
        .unwrap_or_default();
    let optimize_state = match instance.get("optimize") {
        Some(Value::Object(map)) => Value::Object(map.clone()),
        _ => json!({}),
    };
    let shared = match instance.get("shared") {
        Some(Value::Object(map)) => Value::Object(map.clone()),
        _ => json!({}),
    };
    let link = if !util::str_of(shared.get("build_id")).is_empty() {
        let mut map = Map::new();
        for key in ["build_id", "owner", "revision", "name", "owner_name"] {
            map.insert(key.into(), shared.get(key).cloned().unwrap_or(Value::Null));
        }
        Value::Object(map)
    } else {
        json!({})
    };
    let args = java_args_of(instance);
    let defaults_raw = instance.get("game_defaults");
    let defaults = state::normalize_defaults(defaults_raw);
    let loader_label = match loader.as_str() {
        "forge" => "Forge",
        "neoforge" => "NeoForge",
        "quilt" => "Quilt",
        _ => "Fabric",
    };
    let optimize_mods = optimize_state
        .get("mods")
        .and_then(Value::as_array)
        .map(|items| items.len())
        .unwrap_or(0);
    let banner_kind = match &banner {
        Some(path) => {
            let suffix = util::suffix_lower(path);
            if config::BANNER_VIDEO_SUFFIXES.contains(&suffix.as_str()) {
                "video"
            } else {
                "image"
            }
        }
        None => "",
    };
    let banner_url = banner
        .as_ref()
        .map(|path| media::url_for(path))
        .unwrap_or_default();
    let ram = ram.max(0);
    let _ = ram;
    json!({
        "slug": util::str_of(instance.get("_slug")),
        "name": util::str_of(instance.get("name")),
        "account": account,
        "version": version,
        "base": base,
        "loader": loader,
        "loader_version": instances::profile_loader_version(&version, &loader, &base),
        "loader_label": loader_label,
        "ram": match util::value_as_i64(instance.get("ram")) {
            Some(value) => value.clamp(config::RAM_MIN, config::RAM_MAX),
            None => core.ram.clamp(config::RAM_MIN, config::RAM_MAX),
        },
        "java_args": args,
        "pre_commands": pre_commands_of(instance),
        "jvm_preset": misc::jvm_preset_id_for(args),
        "auto_backup": util::truthy(instance.get("auto_backup")),
        "defaults": defaults,
        "defaults_set": defaults_raw.map(Value::is_object).unwrap_or(false),
        "optimize": {
            "applied": util::truthy(optimize_state.get("applied_at")),
            "mods": optimize_mods,
        },
        "last_played": instance.get("last_played").and_then(Value::as_f64).unwrap_or(0.0),
        "playtime": playtime,
        "banner": banner_url,
        "banner_kind": banner_kind,
        "path": instance_game_dir(&root).to_string_lossy(),
        "icon": profile_icon_data_url(&root, &util::str_of(instance.get("icon"))),
        "shared": link,
    })
}

fn background_path(folder: &Path, filename: &str) -> Option<PathBuf> {
    let name = Path::new(filename)
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_default();
    let suffix = util::suffix_lower(Path::new(&name));
    let kind = background_kind(&suffix)?;
    let _ = kind;
    if name.is_empty() {
        return None;
    }
    let path = folder.join(&name);
    if path.is_file() { Some(path) } else { None }
}

pub fn background_kind(suffix: &str) -> Option<&'static str> {
    match suffix {
        ".png" | ".jpg" | ".jpeg" | ".jfif" | ".webp" | ".bmp" | ".avif" | ".gif" => Some("image"),
        ".mp4" | ".webm" => Some("video"),
        _ => None,
    }
}

fn background_record(path: &Path, name: Option<&str>) -> Value {
    let filename = path
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_default();
    let suffix = util::suffix_lower(path);
    json!({
        "file": filename,
        "name": name.map(str::to_string).unwrap_or_else(|| filename.clone()),
        "kind": background_kind(&suffix).unwrap_or("image"),
        "url": media::url_for(path),
    })
}

fn background_payload(core: &Core) -> Value {
    let backgrounds = config::backgrounds_dir();
    let info = match &core.background {
        Value::Object(map) => map.clone(),
        _ => Map::new(),
    };
    let info_file = util::str_of(info.get("file"));
    let active_path = background_path(&backgrounds, &info_file);
    let active = active_path.as_ref().map(|path| {
        let name = util::str_of(info.get("name"));
        background_record(path, if name.is_empty() { None } else { Some(name.as_str()) })
    });
    let mut recent = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut candidates: Vec<Value> = Vec::new();
    if active_path.is_some() {
        candidates.push(Value::Object(info.clone()));
    }
    candidates.extend(core.background_history.iter().cloned());
    for item in candidates {
        let Some(Value::Object(map)) = Some(&item) else { continue };
        let file = util::str_of(map.get("file"));
        let Some(path) = background_path(&backgrounds, &file) else { continue };
        let filename = path
            .file_name()
            .map(|name| name.to_string_lossy().to_string())
            .unwrap_or_default();
        if !seen.insert(filename.clone()) {
            continue;
        }
        let name = util::str_of(map.get("name"));
        recent.push(background_record(
            &path,
            if name.is_empty() { None } else { Some(name.as_str()) },
        ));
        if recent.len() >= 20 {
            break;
        }
    }
    let mut presets = Vec::new();
    let defaults = backgrounds.join("defaults");
    if std::fs::create_dir_all(&defaults).is_ok() {
        let mut entries: Vec<PathBuf> = std::fs::read_dir(&defaults)
            .map(|iter| iter.flatten().map(|entry| entry.path()).collect())
            .unwrap_or_default();
        entries.sort_by_key(|path| {
            path.file_name()
                .map(|name| name.to_string_lossy().to_lowercase())
                .unwrap_or_default()
        });
        for path in entries {
            let suffix = util::suffix_lower(&path);
            if path.is_file() && background_kind(&suffix).is_some() {
                presets.push(background_record(&path, None));
            }
        }
    }
    let active_obj = active.clone().unwrap_or_else(|| json!({}));
    json!({
        "active": active.is_some(),
        "kind": util::str_of(active_obj.get("kind")),
        "name": util::str_of(active_obj.get("name")),
        "file": util::str_of(active_obj.get("file")),
        "url": util::str_of(active_obj.get("url")),
        "history": recent,
        "defaults": presets,
    })
}

/// The full payload returned by ``state()`` (and embedded in most replies).
pub fn build_state(core: &Core) -> Value {
    let active = core.active_instance_index().map(|index| &core.instances[index]);
    let items: Vec<Value> = core
        .instances
        .iter()
        .map(|item| summarize(core, item))
        .collect();
    let active_summary = active.map(|item| summarize(core, item));
    let active_account = core.active_account();
    let signed_in = core
        .accounts
        .iter()
        .any(|account| util::str_of(account.get("type")) == "nexi");
    let accounts: Vec<Value> = core
        .accounts
        .iter()
        .map(|account| core.account_public(account))
        .collect();
    let background = background_payload(core);
    let _ = active_account;
    let running = super::launch::running_slugs();
    json!({
        "instances": items,
        "selected": if active.is_some() { core.selected_slug.clone() } else { String::new() },
        "instance": active_summary,
        "player": core.player,
        "ram": core.ram,
        "default_ram": core.default_ram,
        "theme": core.theme,
        "design": core.design,
        "color_mode": core.color_mode,
        "snow": core.snow,
        "hide_brand": core.hide_brand,
        "language": core.language,
        "nav_position": core.nav_position,
        "side_expanded": core.side_expanded,
        "side_width": core.side_width,
        "builds_position": core.builds_position,
        "header_position": core.header_position,
        "vcs_folder": core.vcs_folder,
        "pet": core.pet,
        "pet_spot": core.pet_spot,
        "home_pick": core.home_pick,
        "onboarded": core.onboarded,
        "legal_accepted": core.legal_accepted,
        "java": core.java_path,
        "proxy": core.proxy,
        "dns": core.dns,
        "modrinth_mirror": core.modrinth_mirror,
        "mojang_skins": core.mojang_skins,
        "accounts": accounts,
        "active_account": if active_account.is_some() { core.active_account_id.clone() } else { String::new() },
        "nexi": {
            "base_url": core.nexi_base_url,
            "signed_in": signed_in,
        },
        "account": active_account.map(|account| util::str_of(account.get("type"))).unwrap_or_default(),
        "paths": {
            "shared": config::minecraft_dir().to_string_lossy(),
            "instances": config::instances_dir().to_string_lossy(),
            "instance_dirs": core.instance_dirs,
        },
        "instance_template_dir": core.instance_template_dir,
        "instance_dirs": core.instance_dirs,
        "background": background,
        "busy": core.busy,
        "launching": core.launching || !super::launch::launching_slugs().is_empty(),
        "launching_slugs": super::launch::launching_slugs(),
        "version": config::VERSION,
        "game_running": !running.is_empty(),
        "game_instance": if running.iter().any(|item| item == &core.selected_slug) { core.selected_slug.clone() } else { String::new() },
        "running": running,
    })
}

pub fn state(app: &Arc<AppState>) -> Value {
    let core = app.core.lock().unwrap();
    build_state(&core)
}

pub fn active_instance(app: &Arc<AppState>) -> Result<Value, String> {
    let core = app.core.lock().unwrap();
    Ok(core
        .active_instance_index()
        .map(|index| core.instances[index].clone())
        .unwrap_or(Value::Null))
}

fn active_root(core: &Core) -> Option<(PathBuf, String, Value)> {
    let index = core.active_instance_index()?;
    let instance = core.instances[index].clone();
    let root = PathBuf::from(util::str_of(instance.get("_root")));
    let name = util::str_of(instance.get("name"));
    Some((root, name, instance))
}

fn active_reply(result: Value) -> Value {
    result
}

pub fn refresh_instances(app: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let select = match arg(args, 0) {
        Some(Value::String(text)) if !text.is_empty() => Some(text.clone()),
        _ => None,
    };
    let core_state = {
        let mut core = app.core.lock().unwrap();
        let previous = select.unwrap_or_else(|| core.selected_slug.clone());
        core.refresh_instances(Some(previous));
        build_state(&core)
    };
    Ok(json!({"ok": true, "state": core_state}))
}

pub fn select(app: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let slug = arg_str(args, 0);
    let state_value = {
        let mut core = app.core.lock().unwrap();
        let known = core
            .instances
            .iter()
            .any(|item| util::str_of(item.get("_slug")) == slug);
        if known {
            core.selected_slug = slug;
            core.save();
        }
        build_state(&core)
    };
    Ok(json!({"state": state_value}))
}

pub fn reorder_instances(app: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let Some(Value::Array(order)) = arg(args, 0) else {
        return Ok(json!({"ok": false, "error": "Invalid build order."}));
    };
    let state_value = {
        let mut core = app.core.lock().unwrap();
        let slugs: Vec<String> = core
            .instances
            .iter()
            .map(|item| util::str_of(item.get("_slug")))
            .collect();
        let mut clean: Vec<String> = Vec::new();
        for slug in order {
            let slug = util::str_of(Some(slug));
            if slugs.contains(&slug) && !clean.contains(&slug) {
                clean.push(slug);
            }
        }
        for slug in &slugs {
            if !clean.contains(slug) {
                clean.push(slug.clone());
            }
        }
        if clean != slugs {
            core.instance_order = clean;
            core.save();
            let selected = core.selected_slug.clone();
            core.refresh_instances(Some(selected));
        }
        build_state(&core)
    };
    Ok(json!({"ok": true, "state": state_value}))
}

pub fn set_player(app: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let mut name: String = arg_str(args, 0).trim().chars().take(16).collect();
    if name.is_empty() {
        name = "Player".into();
    }
    let (player, state_value) = {
        let mut core = app.core.lock().unwrap();
        core.player = name;
        core.save();
        (core.player.clone(), build_state(&core))
    };
    Ok(json!({"player": player, "state": state_value}))
}

pub fn set_ram(app: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let state_value = {
        let mut core = app.core.lock().unwrap();
        let value = util::value_as_i64(arg(args, 0))
            .unwrap_or(core.ram)
            .clamp(config::RAM_MIN, config::RAM_MAX);
        core.ram = value;
        if let Some(index) = core.active_instance_index() {
            let differs = util::value_as_i64(core.instances[index].get("ram")) != Some(value);
            if differs {
                core.instances[index]["ram"] = json!(value);
                let root = PathBuf::from(util::str_of(core.instances[index].get("_root")));
                state::write_instance(&root, &core.instances[index]);
            }
        }
        core.save();
        build_state(&core)
    };
    Ok(json!({"state": state_value}))
}

pub fn set_game_defaults(app: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let state_value = {
        let mut core = app.core.lock().unwrap();
        let Some(index) = core.active_instance_index() else {
            let state_value = build_state(&core);
            return Ok(json!({"ok": false, "error": "Select a profile first.", "state": state_value}));
        };
        let data = state::normalize_defaults(arg(args, 0));
        core.instances[index]["game_defaults"] = data;
        let root = PathBuf::from(util::str_of(core.instances[index].get("_root")));
        state::write_instance(&root, &core.instances[index]);
        let selected = core.selected_slug.clone();
        core.refresh_instances(Some(selected));
        build_state(&core)
    };
    Ok(json!({"ok": true, "state": state_value}))
}

pub(crate) fn write_game_options(game_dir: &Path, data: &Value) -> std::io::Result<Vec<String>> {
    let path = game_dir.join("options.txt");
    let raw = std::fs::read(&path)
        .map(|bytes| String::from_utf8_lossy(&bytes).to_string())
        .unwrap_or_default();
    let (text, changed) = crate::extras::game_options_merge_text(&raw, &data.to_string());
    std::fs::create_dir_all(game_dir)?;
    std::fs::write(&path, text)?;
    let changed: Vec<String> = serde_json::from_str(&changed).unwrap_or_default();
    Ok(changed)
}

pub fn apply_game_defaults(app: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let (root, data, state_value_or_error) = {
        let mut core = app.core.lock().unwrap();
        let Some(index) = core.active_instance_index() else {
            return Ok(json!({"ok": false, "error": "Select a profile first."}));
        };
        let value = match arg(args, 0) {
            Some(value @ Value::Object(_)) => value.clone(),
            _ => core.instances[index]
                .get("game_defaults")
                .cloned()
                .unwrap_or_else(|| json!({})),
        };
        let data = state::normalize_defaults(Some(&value));
        core.instances[index]["game_defaults"] = data.clone();
        let root = PathBuf::from(util::str_of(core.instances[index].get("_root")));
        state::write_instance(&root, &core.instances[index]);
        let slug = util::str_of(core.instances[index].get("_slug"));
        (root, (data, slug), ())
    };
    let (data, slug) = data;
    match write_game_options(&instance_game_dir(&root), &data) {
        Ok(_changed) => {
            let _ = slug;
            logging::info("profiles", "game defaults written to options.txt");
            let state_value = state(app);
            Ok(json!({"ok": true, "message": "Game defaults written to options.txt.", "state": state_value}))
        }
        Err(error) => {
            let state_value = state(app);
            Ok(json!({"ok": false, "error": format!("Could not write options.txt: {error}"), "state": state_value}))
        }
    }
}

pub fn instance_set_java_args(app: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let text = arg_str(args, 0);
    let parsed = match instances::parse_java_args(&text) {
        Ok(list) => list,
        Err(error) => {
            let state_value = state(app);
            return Ok(json!({"ok": false, "error": error, "state": state_value}));
        }
    };
    let outcome = {
        let mut core = app.core.lock().unwrap();
        let Some((root, name, mut instance)) = active_root(&core) else {
            let state_value = build_state(&core);
            return Ok(json!({"ok": false, "error": "Select a profile first.", "state": state_value}));
        };
        if parsed.is_empty() {
            if let Value::Object(map) = &mut instance {
                map.remove("java_args");
            }
        } else if let Value::Object(map) = &mut instance {
            map.insert("java_args".into(), json!(parsed));
        }
        state::write_instance(&root, &instance);
        let slug = util::str_of(instance.get("_slug"));
        let message = if parsed.is_empty() {
            format!("Java arguments for \"{name}\" cleared.")
        } else {
            format!("Java arguments for \"{name}\" saved.")
        };
        let keep = core.selected_slug.clone(); core.refresh_instances(Some(keep));
        (slug, message, build_state(&core))
    };
    let (slug, message, state_value) = outcome;
    logging::info("profiles", &format!("Java args set: slug={slug:?} count={}", parsed.len()));
    Ok(json!({"ok": true, "message": message, "state": state_value}))
}

pub fn instance_apply_jvm(app: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let preset = arg_str(args, 0).to_lowercase();
    if misc::jvm_preset_label(&preset).is_empty() && preset != "none" {
        let state_value = state(app);
        return Ok(json!({"ok": false, "error": "Unknown JVM preset.", "state": state_value}));
    }
    let ram_arg = arg(args, 1).and_then(|value| util::value_as_i64(Some(value)));
    let outcome = {
        let mut core = app.core.lock().unwrap();
        let Some((root, name, mut instance)) = active_root(&core) else {
            let state_value = build_state(&core);
            return Ok(json!({"ok": false, "error": "Select a profile first.", "state": state_value}));
        };
        let preset_args = misc::jvm_preset_args(&preset);
        if let Value::Object(map) = &mut instance {
            if preset_args.is_empty() {
                map.remove("java_args");
            } else {
                map.insert("java_args".into(), json!(preset_args));
            }
            if let Some(ram) = ram_arg {
                let value = ram.clamp(config::RAM_MIN, config::RAM_MAX);
                map.insert("ram".into(), json!(value));
                core.ram = value;
            }
        }
        state::write_instance(&root, &instance);
        core.save();
        let label = misc::jvm_preset_label(&preset);
        let message = if preset != "none" {
            format!("\"{name}\" now uses {label}.")
        } else {
            format!("\"{name}\" uses the launcher default JVM flags.")
        };
        let slug = util::str_of(instance.get("_slug"));
        let keep = core.selected_slug.clone(); core.refresh_instances(Some(keep));
        (slug, message, build_state(&core))
    };
    let (slug, message, state_value) = outcome;
    logging::info("profiles", &format!("JVM preset applied: slug={slug:?} preset={preset:?} ram={ram_arg:?}"));
    Ok(json!({"ok": true, "message": message, "state": state_value}))
}

pub fn instance_set_pre_commands(app: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let text = arg_str(args, 0);
    let commands: Vec<String> = text
        .lines()
        .map(|line| line.trim().to_string())
        .filter(|line| !line.is_empty())
        .take(50)
        .collect();
    let outcome = {
        let mut core = app.core.lock().unwrap();
        let Some((root, name, mut instance)) = active_root(&core) else {
            let state_value = build_state(&core);
            return Ok(json!({"ok": false, "error": "Select a profile first.", "state": state_value}));
        };
        if let Value::Object(map) = &mut instance {
            if commands.is_empty() {
                map.remove("pre_commands");
            } else {
                map.insert("pre_commands".into(), json!(commands));
            }
        }
        state::write_instance(&root, &instance);
        let slug = util::str_of(instance.get("_slug"));
        let message = if commands.is_empty() {
            format!("Pre-load commands for \"{name}\" cleared.")
        } else {
            format!(
                "Pre-load commands for \"{name}\" saved ({}).",
                commands.len()
            )
        };
        let keep = core.selected_slug.clone();
        core.refresh_instances(Some(keep));
        (slug, message, build_state(&core))
    };
    let (slug, message, state_value) = outcome;
    logging::info(
        "profiles",
        &format!("Pre-load commands set: slug={slug:?} count={}", commands.len()),
    );
    Ok(json!({"ok": true, "message": message, "state": state_value}))
}

pub fn instance_set_auto_backup(app: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let enabled = util::truthy(arg(args, 0));
    let outcome = {
        let mut core = app.core.lock().unwrap();
        let Some((root, name, mut instance)) = active_root(&core) else {
            let state_value = build_state(&core);
            return Ok(json!({"ok": false, "error": "Select a profile first.", "state": state_value}));
        };
        if let Value::Object(map) = &mut instance {
            if enabled {
                map.insert("auto_backup".into(), json!(true));
            } else {
                map.remove("auto_backup");
            }
        }
        state::write_instance(&root, &instance);
        let slug = util::str_of(instance.get("_slug"));
        let message = if enabled {
            format!("Worlds of \"{name}\" are backed up before each launch.")
        } else {
            format!("Automatic backups for \"{name}\" are off.")
        };
        let keep = core.selected_slug.clone(); core.refresh_instances(Some(keep));
        (slug, message, build_state(&core))
    };
    let (slug, message, state_value) = outcome;
    logging::info("profiles", &format!("auto-backup set: slug={slug:?} enabled={enabled}"));
    Ok(json!({"ok": true, "message": message, "state": state_value}))
}

pub fn instance_set_account(app: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let account_id = arg_str(args, 0);
    let outcome = {
        let mut core = app.core.lock().unwrap();
        let Some((root, name, mut instance)) = active_root(&core) else {
            let state_value = build_state(&core);
            return Ok(json!({"ok": false, "error": "Select a profile first.", "state": state_value}));
        };
        let account = if account_id.is_empty() {
            None
        } else {
            core.account_by_id(&account_id).cloned()
        };
        if !account_id.is_empty() && account.is_none() {
            let state_value = build_state(&core);
            return Ok(json!({"ok": false, "error": "That account no longer exists.", "state": state_value}));
        }
        if let Value::Object(map) = &mut instance {
            match &account {
                None => {
                    map.remove("account");
                }
                Some(item) => {
                    map.insert("account".into(), item.get("id").cloned().unwrap_or(json!(account_id)));
                }
            }
        }
        state::write_instance(&root, &instance);
        let message = match &account {
            None => format!("\"{name}\" now uses the active account from Settings."),
            Some(item) => format!("\"{name}\" now signs in as {}.", util::str_of(item.get("name"))),
        };
        let slug = util::str_of(instance.get("_slug"));
        let keep = core.selected_slug.clone(); core.refresh_instances(Some(keep));
        (slug, message, build_state(&core))
    };
    let (slug, message, state_value) = outcome;
    logging::info("profiles", &format!("profile account set: slug={slug:?} account={account_id:?}"));
    Ok(json!({"ok": true, "message": message, "state": state_value}))
}

fn open_target(target: &Path, touch: bool) -> Result<Value, String> {
    if touch {
        if let Some(parent) = target.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _ = std::fs::OpenOptions::new().create(true).append(true).open(target);
    } else {
        let _ = std::fs::create_dir_all(target);
    }
    util::open_in_system(target);
    Ok(json!({"ok": true, "path": target.to_string_lossy()}))
}

pub fn open(app: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let kind = arg_str(args, 0);
    if kind == "launcher_log" || kind == "launcher_logs" {
        let target = if kind == "launcher_log" {
            config::log_file()
        } else {
            config::log_dir()
        };
        let is_file = target.extension().is_some();
        return open_target(&target, is_file);
    }
    let core = app.core.lock().unwrap();
    let Some((root, _name, _instance)) = active_root(&core) else {
        return Ok(json!({"ok": false}));
    };
    let game = instance_game_dir(&root);
    let target = match kind.as_str() {
        "log" => root.join("minecraft").join("logs").join("latest.log"),
        "game" => game.clone(),
        "mods" => instance_mods_dir(&root),
        "logs" => game.join("logs"),
        _ => game,
    };
    let is_file = target.extension().is_some();
    drop(core);
    open_target(&target, is_file)
}

pub fn open_instance(app: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let kind = arg_str(args, 0);
    let name = arg_str(args, 1);
    let core = app.core.lock().unwrap();
    let Some((root, _name, _instance)) = active_root(&core) else {
        return Ok(json!({"ok": false, "error": "Select a profile first."}));
    };
    let game = instance_game_dir(&root);
    let base = match kind.as_str() {
        "mods" => instance_mods_dir(&root),
        "resourcepacks" => game.join("resourcepacks"),
        "shaderpacks" => game.join("shaderpacks"),
        "datapacks" => game.join("datapacks"),
        "worlds" => game.join("saves"),
        "screenshots" => game.join("screenshots"),
        "logs" => game.join("logs"),
        "backups" => root.join("backups"),
        _ => return Ok(json!({"ok": false, "error": "Unknown folder."})),
    };
    let target = if name.is_empty() {
        base.clone()
    } else {
        { let picked = crate::modpacks::zip_member_target(&base.to_string_lossy(), &name); if picked.is_empty() { return Ok(json!({"ok": false, "error": "That item path is not valid."})); } PathBuf::from(picked) }
    };
    if !name.is_empty() && !target.exists() {
        return Ok(json!({"ok": false, "error": "That item no longer exists."}));
    }
    drop(core);
    if target.extension().is_some() {
        if let Some(parent) = target.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
    } else if let Err(error) = std::fs::create_dir_all(&target) {
        return Ok(json!({"ok": false, "error": error.to_string()}));
    }
    util::open_in_system(&target);
    Ok(json!({"ok": true, "path": target.to_string_lossy()}))
}

pub fn profile_contents(app: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let slug = arg_str(args, 0);
    let core = app.core.lock().unwrap();
    let index = if slug.is_empty() {
        core.active_instance_index()
    } else {
        core.instances
            .iter()
            .position(|item| util::str_of(item.get("_slug")) == slug)
    };
    let Some(index) = index else {
        return Ok(json!({"ok": false, "error": "Select a profile first."}));
    };
    let root = util::str_of(core.instances[index].get("_root"));
    drop(core);
    let text = instances::instance_contents(&root);
    let mut data: Value = serde_json::from_str(&text).unwrap_or_else(|_| json!({}));
    if let Some(shots) = data.get_mut("screenshots").and_then(Value::as_array_mut) {
        for entry in shots {
            if let Value::Object(map) = entry {
                let path = util::str_of(map.remove("path").as_ref());
                let url = if path.is_empty() {
                    String::new()
                } else {
                    media::url_for(Path::new(&path))
                };
                map.insert("url".into(), json!(url));
            }
        }
    }
    data["packs"] = json!({"ok": false});
    data["ok"] = json!(true);
    Ok(data)
}

pub fn screenshot_list(app: &Arc<AppState>) -> Result<Value, String> {
    let core = app.core.lock().unwrap();
    let Some((root, _name, _instance)) = active_root(&core) else {
        return Ok(json!({"ok": false, "error": "Select a profile first."}));
    };
    drop(core);
    let mut entries = instances::screenshot_entries(&instance_game_dir(&root));
    for entry in &mut entries {
        if let Value::Object(map) = entry {
            let path = util::str_of(map.get("path"));
            let url = if path.is_empty() {
                String::new()
            } else {
                media::url_for(Path::new(&path))
            };
            map.insert("url".into(), json!(url));
        }
    }
    let count = entries.len();
    Ok(json!({"ok": true, "screenshots": entries, "count": count}))
}
