//! Home screen data: recently played worlds across every profile
//! (port of ``HomeApi`` in ``nexi/api/home.py``).

use std::path::PathBuf;
use std::sync::Arc;
use std::time::UNIX_EPOCH;

use serde_json::{json, Value};

use super::arg_str;
use crate::media;
use crate::serverlist;
use crate::state::AppState;
use crate::util;

pub fn home_state(app: &Arc<AppState>) -> Result<Value, String> {
    let instances = {
        let core = app.core.lock().unwrap();
        core.instances.clone()
    };
    let mut worlds: Vec<Value> = Vec::new();
    for instance in &instances {
        let root = PathBuf::from(util::str_of(instance.get("_root")));
        let saves = root.join("minecraft").join("saves");
        let Ok(children) = std::fs::read_dir(&saves) else {
            continue;
        };
        for child in children.flatten() {
            let path = child.path();
            let level = path.join("level.dat");
            if !path.is_dir() || !level.is_file() {
                continue;
            }
            let Ok(meta) = std::fs::metadata(&level) else {
                continue;
            };
            let modified = meta
                .modified()
                .ok()
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                .map(|dur| dur.as_secs_f64())
                .unwrap_or(0.0);
            let mut entry = json!({
                "world": path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(),
                "profile_slug": util::str_of(instance.get("_slug")),
                "profile_name": util::str_of(instance.get("name")),
                "modified": modified,
            });
            let icon = path.join("icon.png");
            if icon.is_file() {
                entry["icon"] = json!(media::url_for(&icon));
            }
            worlds.push(entry);
        }
    }
    worlds.sort_by(|left, right| {
        let l = left.get("modified").and_then(Value::as_f64).unwrap_or(0.0);
        let r = right.get("modified").and_then(Value::as_f64).unwrap_or(0.0);
        r.partial_cmp(&l).unwrap_or(std::cmp::Ordering::Equal)
    });
    worlds.truncate(8);

    let mut servers: Vec<Value> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    'outer: for instance in &instances {
        let root = PathBuf::from(util::str_of(instance.get("_root")));
        let game_dir = root.join("minecraft");
        let path = game_dir.join("servers.dat");
        let entries: Vec<Value> =
            serde_json::from_str(&serverlist::read_servers(&path.to_string_lossy()))
                .unwrap_or_default();
        for entry in entries {
            let ip = util::str_of(entry.get("ip"));
            let key = ip.to_lowercase();
            if seen.contains(&key) {
                continue;
            }
            seen.push(key);
            let name = util::str_of(entry.get("name"));
            servers.push(json!({
                "name": if name.is_empty() { ip.clone() } else { name },
                "ip": ip,
                "icon": util::str_of(entry.get("icon")),
                "profile_slug": util::str_of(instance.get("_slug")),
                "profile_name": util::str_of(instance.get("name")),
            }));
            if servers.len() >= 8 {
                break 'outer;
            }
        }
    }
    Ok(json!({"ok": true, "worlds": worlds, "servers": servers}))
}

fn save_path(app: &Arc<AppState>, slug: &str, world: &str) -> Option<(PathBuf, Value)> {
    if slug.is_empty()
        || world.is_empty()
        || world.contains('/')
        || world.contains('\\')
        || world == "."
        || world == ".."
    {
        return None;
    }
    let core = app.core.lock().unwrap();
    let instance = core
        .instances
        .iter()
        .find(|item| util::str_of(item.get("_slug")) == slug)?
        .clone();
    let root = PathBuf::from(util::str_of(instance.get("_root")));
    let saves = root.join("minecraft").join("saves");
    let path = saves.join(world);
    let resolved = std::fs::canonicalize(&path).ok()?;
    let base = std::fs::canonicalize(&saves).ok()?;
    if !resolved.starts_with(&base) {
        return None;
    }
    if !path.join("level.dat").is_file() {
        return None;
    }
    Some((path, instance))
}

pub fn world_map(app: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let slug = arg_str(args, 0);
    let world = arg_str(args, 1);
    let _mode = arg_str(args, 2);
    if save_path(app, &slug, &world).is_none() {
        return Ok(json!({"ok": false, "error": "This world no longer exists."}));
    }
    Ok(json!({
        "ok": false,
        "error": "World rendering is not available in this build yet.",
    }))
}

pub fn world_info(app: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let slug = arg_str(args, 0);
    let world = arg_str(args, 1);
    if save_path(app, &slug, &world).is_none() {
        return Ok(json!({"ok": false, "error": "This world no longer exists."}));
    }
    Ok(json!({
        "ok": false,
        "error": "World rendering is not available in this build yet.",
    }))
}

pub fn world_tile(app: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let slug = arg_str(args, 0);
    let world = arg_str(args, 1);
    if save_path(app, &slug, &world).is_none() {
        return Ok(json!({"ok": false, "error": "This world no longer exists."}));
    }
    let tx = arg_str(args, 2);
    let tz = arg_str(args, 3);
    let _ = (tx, tz);
    Ok(json!({
        "ok": false,
        "error": "World rendering is not available in this build yet.",
    }))
}
