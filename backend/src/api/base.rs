//! Settings, UI cache and event polling (port of ``BaseApi``).

use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use super::arg;
use crate::api::profiles;
use crate::config;
use crate::logging;
use crate::state::{AppState, DESIGNS, NAV_POSITIONS, BUILDS_POSITIONS, HEADER_POSITIONS, PETS, PET_HIDDEN, SIDE_DEFAULT_WIDTH, SIDE_MAX_WIDTH, SIDE_MIN_WIDTH, THEMES};
use crate::util;

fn finish_error(state: &Arc<AppState>, error: &str) -> Value {
    json!({"ok": false, "error": error, "state": profiles::state(state)})
}

fn ok_state(state: &Arc<AppState>) -> Value {
    json!({"ok": true, "state": profiles::state(state)})
}

pub fn log_js(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let message = util::str_of(arg(args, 0));
    logging::error("page", &message);
    let _ = state;
    Ok(json!({"ok": true}))
}

pub fn set_default_ram(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let mut core = state.core.lock().unwrap();
    let value = util::value_as_i64(arg(args, 0)).unwrap_or(core.default_ram);
    core.default_ram = value.clamp(config::RAM_MIN, config::RAM_MAX);
    core.save();
    drop(core);
    Ok(json!({"state": profiles::state(state)}))
}

fn validate_and_set(
    state: &Arc<AppState>,
    args: &[Value],
    allowed: &[&str],
    error_text: &str,
    field: &str,
) -> Result<Value, String> {
    let value = util::str_of(arg(args, 0)).trim().to_lowercase();
    if !allowed.contains(&value.as_str()) {
        return Ok(finish_error(state, error_text));
    }
    {
        let mut core = state.core.lock().unwrap();
        match field {
            "theme" => core.theme = value.clone(),
            "design" => core.design = value.clone(),
            "color_mode" => core.color_mode = value.clone(),
            "language" => core.language = value.clone(),
            "builds_position" => core.builds_position = value.clone(),
            "header_position" => core.header_position = value.clone(),
            "nav_position" => core.nav_position = value.clone(),
            "pet" => core.pet = value.clone(),
            _ => {}
        }
        core.save();
    }
    logging::info("settings", &format!("{field}: {value}"));
    Ok(ok_state(state))
}

pub fn set_theme(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    validate_and_set(state, args, &THEMES, "Unknown theme.", "theme")
}
pub fn set_design(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    validate_and_set(state, args, &DESIGNS, "Unknown design.", "design")
}
pub fn set_color_mode(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    validate_and_set(state, args, &["dark", "light"], "Unknown colour mode.", "color_mode")
}
pub fn set_language(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    validate_and_set(state, args, &["en", "ru"], "Unknown language.", "language")
}
pub fn set_builds_position(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    validate_and_set(state, args, &BUILDS_POSITIONS, "Unknown builds position.", "builds_position")
}
pub fn set_nav_position(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    validate_and_set(state, args, &NAV_POSITIONS, "Unknown tab position.", "nav_position")
}
pub fn set_header_position(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    validate_and_set(state, args, &HEADER_POSITIONS, "Unknown build header position.", "header_position")
}
pub fn set_pet(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let mut allowed: Vec<&str> = PETS.to_vec();
    allowed.push(PET_HIDDEN);
    validate_and_set(state, args, &allowed, "Unknown companion.", "pet")
}

pub fn set_custom_color(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let color = util::str_of(arg(args, 0)).trim().to_string();
    let length = color.len();
    if !color.starts_with('#') || (length != 4 && length != 7) {
        return Ok(finish_error(state, "Invalid color format."));
    }
    {
        let mut core = state.core.lock().unwrap();
        core.custom_color = color.clone();
        core.save();
    }
    logging::info("settings", &format!("custom color: {color}"));
    Ok(ok_state(state))
}

pub fn set_snow(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    {
        let mut core = state.core.lock().unwrap();
        core.snow = util::truthy(arg(args, 0));
        core.save();
    }
    Ok(ok_state(state))
}

pub fn set_hide_brand(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    {
        let mut core = state.core.lock().unwrap();
        core.hide_brand = util::truthy(arg(args, 0));
        core.save();
    }
    Ok(ok_state(state))
}

pub fn set_mojang_skins(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let enabled = util::truthy(arg(args, 0));
    {
        let mut core = state.core.lock().unwrap();
        core.mojang_skins = enabled;
        core.save();
    }
    logging::info(
        "settings",
        if enabled {
            "Mojang skin fetching: on"
        } else {
            "Mojang skin fetching: off"
        },
    );
    let state_value = profiles::state(state);
    Ok(json!({"ok": true, "mojang_skins": enabled, "state": state_value}))
}

pub fn set_side_expanded(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    {
        let mut core = state.core.lock().unwrap();
        core.side_expanded = util::truthy(arg(args, 0));
        core.side_width = if core.side_expanded {
            SIDE_DEFAULT_WIDTH
        } else {
            SIDE_MIN_WIDTH
        };
        core.save();
    }
    Ok(ok_state(state))
}

pub fn set_side_width(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let Some(value) = util::value_as_i64(arg(args, 0)) else {
        return Ok(finish_error(state, "Invalid sidebar width."));
    };
    {
        let mut core = state.core.lock().unwrap();
        core.side_width = value.clamp(SIDE_MIN_WIDTH, SIDE_MAX_WIDTH);
        core.side_expanded = core.side_width >= 120;
        core.save();
    }
    Ok(ok_state(state))
}

pub fn set_pet_spot(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let spot = util::str_of(arg(args, 0)).trim().to_lowercase();
    if spot != "main" {
        return Ok(json!({"ok": false, "error": "Unknown companion spot."}));
    }
    let mut core = state.core.lock().unwrap();
    if core.pet_spot == spot {
        return Ok(json!({"ok": true}));
    }
    core.pet_spot = spot;
    core.save();
    Ok(json!({"ok": true}))
}

pub fn set_home_pick(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let pick = crate::state::normalize_home_pick(arg(args, 0).cloned());
    let mut core = state.core.lock().unwrap();
    if core.home_pick == pick {
        return Ok(json!({"ok": true}));
    }
    core.home_pick = pick;
    core.save();
    Ok(json!({"ok": true}))
}

fn set_home_key(state: &Arc<AppState>, args: &[Value], favorite: bool) -> Result<Value, String> {
    let key = util::str_of(arg(args, 0)).trim().to_string();
    let enabled = util::truthy(arg(args, 1));
    if key.is_empty() || key.chars().count() > 400 {
        return Ok(json!({"ok": false, "error": "Invalid Home item."}));
    }
    let mut core = state.core.lock().unwrap();
    let list = if favorite {
        &mut core.home_favorites
    } else {
        &mut core.home_hidden
    };
    let position = list
        .iter()
        .position(|existing| existing.eq_ignore_ascii_case(&key));
    match (enabled, position) {
        (true, None) => {
            list.push(key);
            if list.len() > 500 {
                list.remove(0);
            }
        }
        (false, Some(index)) => {
            list.remove(index);
        }
        _ => {
            return Ok(json!({
                "ok": true,
                "favorites": core.home_favorites.clone(),
                "hidden": core.home_hidden.clone(),
            }));
        }
    }
    let favorites = core.home_favorites.clone();
    let hidden = core.home_hidden.clone();
    core.save();
    Ok(json!({"ok": true, "favorites": favorites, "hidden": hidden}))
}

pub fn set_home_favorite(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    set_home_key(state, args, true)
}

pub fn set_home_hidden(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    set_home_key(state, args, false)
}

pub fn complete_onboarding(state: &Arc<AppState>) -> Result<Value, String> {
    {
        let mut core = state.core.lock().unwrap();
        core.onboarded = true;
        core.save();
    }
    logging::info("settings", "first-run setup completed");
    Ok(ok_state(state))
}

pub fn accept_legal(state: &Arc<AppState>) -> Result<Value, String> {
    {
        let mut core = state.core.lock().unwrap();
        core.legal_accepted = true;
        core.save();
    }
    logging::info("settings", "Terms of Use accepted");
    Ok(ok_state(state))
}

pub fn set_java(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let mut path = util::str_of(arg(args, 0)).trim().to_string();
    if !path.is_empty() {
        let mut target = std::path::PathBuf::from(&path);
        if target.is_dir() {
            let mut found = None;
            for name in ["javaw.exe", "java.exe"] {
                let candidate = target.join("bin").join(name);
                if candidate.is_file() {
                    found = Some(candidate);
                    break;
                }
            }
            match found {
                Some(candidate) => target = candidate,
                None => {
                    return Ok(finish_error(state, &format!("No Java found inside {path}")));
                }
            }
        }
        if !target.is_file() {
            return Ok(finish_error(state, &format!("Java not found at {path}")));
        }
        path = target.to_string_lossy().to_string();
    }
    {
        let mut core = state.core.lock().unwrap();
        core.java_path = path;
        core.save();
    }
    Ok(ok_state(state))
}

pub fn pick_java(state: &Arc<AppState>) -> Result<Value, String> {
    match crate::dialog::pick_file(
        "Select javaw.exe",
        &[
            ("Java executables", "javaw.exe;java.exe"),
            ("All files", "*.*"),
        ],
        "exe",
    ) {
        Ok(picked) if picked.is_empty() => {
            Ok(json!({"ok": false, "cancelled": true}))
        }
        Ok(picked) => set_java(state, &[json!(picked)]),
        Err(error) => Ok(json!({"ok": false, "error": format!("Could not open the file picker: {error}")})),
    }
}

pub fn open_shared() -> Result<Value, String> {
    let mc = config::minecraft_dir();
    if fs::create_dir_all(&mc).is_err() {
        return Ok(json!({"ok": false, "path": mc.to_string_lossy()}));
    }
    util::open_in_system(&mc);
    Ok(json!({"ok": true, "path": mc.to_string_lossy()}))
}

pub fn poll(state: &Arc<AppState>) -> Result<Value, String> {
    let mut core = state.core.lock().unwrap();
    let mut events = Vec::new();
    while events.len() < 400 {
        match core.events.pop_front() {
            Some(event) => events.push(event),
            None => break,
        }
    }
    let busy = if core.busy.is_empty() {
        String::new()
    } else {
        core.busy.clone()
    };
    let launching = core.launching || super::launch::is_launching();
    Ok(json!({"events": events, "busy": busy, "launching": launching}))
}

pub fn save_ui_cache(args: &[Value]) -> Result<Value, String> {
    let cache = arg(args, 0).cloned().unwrap_or(Value::Null);
    let path = config::ui_cache_file();
    let temp = path.with_extension("tmp");
    let payload = match serde_json::to_string_pretty(&cache) {
        Ok(text) => text,
        Err(error) => {
            return Ok(json!({"ok": false, "error": error.to_string()}));
        }
    };
    let size = payload.len();
    if size as u64 > config::UI_CACHE_MAX_BYTES {
        logging::warn("ui_cache", &format!("UI cache is too large ({size} bytes); skipping save"));
        if path.is_file() {
            let _ = fs::remove_file(&path);
        }
        return Ok(json!({"ok": false, "error": "Cache payload is too large."}));
    }
    let result = (|| -> std::io::Result<()> {
        fs::create_dir_all(path.parent().unwrap_or(Path::new(".")))?;
        fs::write(&temp, payload.as_bytes())?;
        fs::rename(&temp, &path)
    })();
    match result {
        Ok(()) => Ok(json!({"ok": true, "size": size})),
        Err(error) => {
            let _ = fs::remove_file(&temp);
            Ok(json!({"ok": false, "error": error.to_string()}))
        }
    }
}

pub fn load_ui_cache() -> Result<Value, String> {
    let path = config::ui_cache_file();
    if !path.is_file() {
        return Ok(json!({"ok": true, "cache": null}));
    }
    let Ok(meta) = fs::metadata(&path) else {
        return Ok(json!({"ok": true, "cache": null}));
    };
    if meta.len() > config::UI_CACHE_MAX_BYTES {
        let _ = fs::remove_file(&path);
        return Ok(json!({"ok": true, "cache": null, "stale": true}));
    }
    let modified = meta
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|dur| dur.as_secs() as i64)
        .unwrap_or(0);
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|dur| dur.as_secs() as i64)
        .unwrap_or(0);
    let age = (now - modified).max(0);
    if age > 3600 {
        return Ok(json!({"ok": true, "cache": null, "stale": true}));
    }
    match util::read_json(&path) {
        Some(Value::Object(map)) => Ok(json!({"ok": true, "cache": Value::Object(map), "age": age})),
        Some(_) => {
            let _ = fs::remove_file(&path);
            Ok(json!({"ok": false, "error": "Cache root is not an object", "cache": null}))
        }
        None => {
            let _ = fs::remove_file(&path);
            Ok(json!({"ok": false, "error": "Could not read UI cache", "cache": null}))
        }
    }
}
