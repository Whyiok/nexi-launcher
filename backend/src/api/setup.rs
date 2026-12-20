//! First-run defaults: RAM and Minecraft options for this machine
//! (port of ``SetupApi``).

use std::path::PathBuf;
use std::sync::Arc;

use serde_json::{json, Value};

use super::{arg, profiles};
use crate::config;
use crate::logging;
use crate::state::{self, AppState};
use crate::system::total_memory_gb;
use crate::util;

pub fn setup_defaults(app: &Arc<AppState>) -> Result<Value, String> {
    let total = total_memory_gb();
    let recommended_json =
        crate::extras::system_recommend_setup(&json!(total).to_string(), config::RAM_MIN, config::RAM_MAX);
    let recommended: Value = serde_json::from_str(&recommended_json).unwrap_or_else(|_| json!({}));
    let core = app.core.lock().unwrap();
    let mut ram = core.default_ram;
    let mut game = state::normalize_defaults(core.default_game_options.as_ref());
    let mut saved = core.default_game_options.as_ref().map(Value::is_object).unwrap_or(false);
    if let Some(index) = core.active_instance_index() {
        let instance = &core.instances[index];
        if let Some(stored) = util::value_as_i64(instance.get("ram")) {
            ram = stored.clamp(config::RAM_MIN, config::RAM_MAX);
            saved = true;
        }
        if let Some(defaults) = instance.get("game_defaults") {
            if defaults.is_object() {
                game = state::normalize_defaults(Some(defaults));
                saved = true;
            }
        }
    }
    if !saved {
        ram = util::value_as_i64(recommended.get("ram"))
            .unwrap_or(core.default_ram)
            .clamp(config::RAM_MIN, config::RAM_MAX);
        game = recommended.get("game").cloned().unwrap_or_else(|| json!({}));
    }
    let total_ram = recommended.get("total_ram").cloned().unwrap_or(json!(total));
    Ok(json!({
        "ok": true,
        "total_ram": total_ram,
        "ram_min": config::RAM_MIN,
        "ram_max": config::RAM_MAX,
        "ram": ram,
        "game": game,
        "recommended": recommended,
    }))
}

pub fn apply_setup(app: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let ram = {
        let core = app.core.lock().unwrap();
        util::value_as_i64(arg(args, 0))
            .unwrap_or(core.default_ram)
            .clamp(config::RAM_MIN, config::RAM_MAX)
    };
    let (root, data) = {
        let mut core = app.core.lock().unwrap();
        let game_value = match arg(args, 1) {
            Some(value @ Value::Object(_)) => value.clone(),
            _ => core
                .default_game_options
                .clone()
                .unwrap_or_else(|| json!({})),
        };
        let data = state::normalize_defaults(Some(&game_value));
        core.default_ram = ram;
        core.default_game_options = Some(data.clone());
        let mut root: Option<PathBuf> = None;
        if let Some(index) = core.active_instance_index() {
            let current_ram = util::value_as_i64(core.instances[index].get("ram"))
                .unwrap_or(core.ram)
                .clamp(config::RAM_MIN, config::RAM_MAX);
            let current_game =
                state::normalize_defaults(core.instances[index].get("game_defaults").is_some().then(|| core.instances[index].get("game_defaults").unwrap()));
            if current_ram != ram || current_game != data {
                core.ram = ram;
                core.instances[index]["ram"] = json!(ram);
                core.instances[index]["game_defaults"] = data.clone();
                let path = PathBuf::from(util::str_of(core.instances[index].get("_root")));
                state::write_instance(&path, &core.instances[index]);
                root = Some(path);
            }
        }
        core.save();
        (root, data)
    };
    if let Some(root) = root {
        let apply = data
            .get("apply_on_launch")
            .map(|value| util::truthy(Some(value)))
            .unwrap_or(false);
        if apply {
            let game_dir = root.join("minecraft");
            let path = game_dir.join("options.txt");
            let raw = std::fs::read(&path)
                .map(|bytes| String::from_utf8_lossy(&bytes).to_string())
                .unwrap_or_default();
            let (text, _changed) = crate::extras::game_options_merge_text(&raw, &data.to_string());
            if let Err(error) = std::fs::create_dir_all(&game_dir).and_then(|_| std::fs::write(&path, text)) {
                logging::warn("setup", &format!("Could not write options.txt: {error}"));
            }
        }
    }
    logging::info("setup", &format!("Setup defaults saved: ram={ram}"));
    let state_value = profiles::state(app);
    Ok(json!({
        "ok": true,
        "state": state_value,
        "message": format!("Defaults saved: {ram} GB RAM."),
    }))
}
