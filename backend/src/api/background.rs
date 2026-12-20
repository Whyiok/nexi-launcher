//! Home backgrounds: user-picked images/videos and optional preset art
//! (port of ``BackgroundApi``).

use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{json, Value};

use super::profiles::{background_kind, state as launcher_state};
use crate::config;
use crate::logging;
use crate::state::{fresh_id, AppState};
use crate::util;

const HISTORY_LIMIT: usize = 20;

fn defaults_dir() -> PathBuf {
    config::backgrounds_dir().join("defaults")
}

fn background_path(folder: &Path, filename: &str) -> Option<PathBuf> {
    let name = Path::new(filename)
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_default();
    let suffix = util::suffix_lower(Path::new(&name));
    if name.is_empty() || background_kind(&suffix).is_none() {
        return None;
    }
    let path = folder.join(&name);
    if path.is_file() { Some(path) } else { None }
}

fn store_copy(state: &Arc<AppState>, source: &Path) -> Result<(), String> {
    let suffix = util::suffix_lower(source);
    let kind = background_kind(&suffix).ok_or_else(|| "Unsupported background type.".to_string())?;
    let folder = config::backgrounds_dir();
    std::fs::create_dir_all(&folder).map_err(|error| error.to_string())?;
    let target = folder.join(format!("background-{}{}", fresh_id(), suffix));
    std::fs::copy(source, &target).map_err(|error| error.to_string())?;
    let record = json!({
        "file": target.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(),
        "name": source.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(),
        "kind": kind,
    });
    let mut core = state.core.lock().unwrap();
    let target_name = util::str_of(record.get("file"));
    let mut history: Vec<Value> = vec![record.clone()];
    for item in &core.background_history {
        if let Some(Value::Object(map)) = Some(item) {
            if util::str_of(map.get("file")) != target_name {
                history.push(item.clone());
            }
        }
    }
    history.truncate(HISTORY_LIMIT);
    core.background = record;
    core.background_history = history;
    core.save();
    Ok(())
}

pub fn background_pick(state: &Arc<AppState>) -> Result<Value, String> {
    let picked = match crate::dialog::pick_file(
        "Select a background",
        &[
            (
                "Pictures and videos",
                "*.png;*.jpg;*.jpeg;*.jfif;*.webp;*.bmp;*.avif;*.gif;*.mp4;*.webm",
            ),
            ("Pictures", "*.png;*.jpg;*.jpeg;*.jfif;*.webp;*.bmp;*.avif;*.gif"),
            ("Video", "*.mp4;*.webm"),
            ("All files", "*.*"),
        ],
        "",
    ) {
        Ok(path) => path,
        Err(error) => {
            return Ok(json!({"ok": false, "error": format!("Could not open the file picker: {error}")}));
        }
    };
    let picked = picked.trim().trim_matches('"').to_string();
    if picked.is_empty() {
        return Ok(json!({"ok": false, "cancelled": true}));
    }
    let source = PathBuf::from(&picked);
    let suffix = util::suffix_lower(&source);
    if background_kind(&suffix).is_none() {
        return Ok(json!({"ok": false, "error": "Pick a PNG, JPG, WEBP, GIF, MP4 or WebM file."}));
    }
    if !source.is_file() {
        return Ok(json!({"ok": false, "error": "The selected file was not found."}));
    }
    if let Err(error) = store_copy(state, &source) {
        return Ok(json!({"ok": false, "error": format!("Could not copy the background: {error}")}));
    }
    logging::info("background", &format!("Home background: {}", source.display()));
    Ok(json!({"ok": true, "state": launcher_state(state)}))
}

pub fn background_use(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let filename = util::str_of(args.first());
    let filename = Path::new(&filename)
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_default();
    let source = super::arg_str(args, 1);
    if source == "default" {
        let Some(path) = background_path(&defaults_dir(), &filename) else {
            return Ok(json!({"ok": false, "error": "The default background was not found."}));
        };
        if let Err(error) = store_copy(state, &path) {
            return Ok(json!({"ok": false, "error": format!("Could not copy the background: {error}")}));
        }
    } else {
        let Some(path) = background_path(&config::backgrounds_dir(), &filename) else {
            return Ok(json!({"ok": false, "error": "The saved background was not found."}));
        };
        let suffix = util::suffix_lower(&path);
        let record = json!({
            "file": path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(),
            "name": filename,
            "kind": background_kind(&suffix).unwrap_or("image"),
        });
        let mut core = state.core.lock().unwrap();
        let target_name = util::str_of(record.get("file"));
        let mut history: Vec<Value> = vec![record.clone()];
        for item in &core.background_history {
            if let Some(Value::Object(map)) = Some(item) {
                if util::str_of(map.get("file")) != target_name {
                    history.push(item.clone());
                }
            }
        }
        history.truncate(HISTORY_LIMIT);
        core.background = record;
        core.background_history = history;
        core.save();
    }
    Ok(json!({"ok": true, "state": launcher_state(state)}))
}

pub fn background_remove(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let filename = util::str_of(args.first());
    let filename = Path::new(&filename)
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_default();
    {
        let mut core = state.core.lock().unwrap();
        let known = core.background_history.iter().any(|item| {
            item.get("file").map(|value| util::str_of(Some(value))).unwrap_or_default() == filename
        });
        let is_active = util::str_of(core.background.get("file")) == filename;
        if !known && !is_active {
            return Ok(json!({"ok": false, "error": "The saved background was not found."}));
        }
        core.background_history.retain(|item| {
            item.get("file").map(|value| util::str_of(Some(value))).unwrap_or_default() != filename
        });
        if is_active {
            core.background = json!({});
        }
        core.save();
    }
    if let Some(path) = background_path(&config::backgrounds_dir(), &filename) {
        if let Err(error) = std::fs::remove_file(&path) {
            let state_value = launcher_state(state);
            return Ok(json!({"ok": false, "error": format!("Could not remove the background: {error}"), "state": state_value}));
        }
    }
    Ok(json!({"ok": true, "state": launcher_state(state)}))
}

pub fn background_open_defaults() -> Result<Value, String> {
    let folder = defaults_dir();
    if let Err(error) = std::fs::create_dir_all(&folder) {
        return Ok(json!({"ok": false, "error": format!("Could not open the default backgrounds folder: {error}")}));
    }
    util::open_in_system(&folder);
    Ok(json!({"ok": true}))
}

pub fn background_clear(state: &Arc<AppState>) -> Result<Value, String> {
    {
        let mut core = state.core.lock().unwrap();
        core.background = json!({});
        core.save();
    }
    logging::info("background", "Home background cleared");
    Ok(json!({"ok": true, "state": launcher_state(state)}))
}
