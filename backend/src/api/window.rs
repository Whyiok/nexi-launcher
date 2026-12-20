//! Window controls for the custom title bar. In the Tauri shell this is a
//! thin proxy over the sidecar protocol (``window.*`` requests), matching
//! ``nexi/tauri/window.py`` + ``nexi/api/window.py``.

use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};

use super::arg;
use crate::state::AppState;

const WINDOW_TIMEOUT: Duration = Duration::from_secs(10);

fn ask(state: &Arc<AppState>, cmd: &str, args: Value) -> Option<Value> {
    match state.bridge.request(cmd, args, WINDOW_TIMEOUT) {
        Ok(value) => Some(value),
        Err(error) => {
            crate::logging::warn("window", &format!("{cmd} failed: {error}"));
            None
        }
    }
}

fn ask_bool(state: &Arc<AppState>, cmd: &str, args: Value) -> bool {
    matches!(ask(state, cmd, args), Some(Value::Bool(true)))
}

pub fn window_minimize(state: &Arc<AppState>) -> Result<Value, String> {
    let ok = ask(state, "window.minimize", json!({})).is_some();
    Ok(json!({"ok": ok}))
}

pub fn window_state(state: &Arc<AppState>) -> Result<Value, String> {
    match ask(state, "window.is_maximized", json!({})) {
        Some(value) => Ok(json!({"ok": true, "maximized": value.as_bool().unwrap_or(false)})),
        None => Ok(json!({"ok": false, "maximized": false})),
    }
}

pub fn window_toggle_maximize(state: &Arc<AppState>) -> Result<Value, String> {
    let maximized = ask_bool(state, "window.is_maximized", json!({}));
    let cmd = if maximized {
        "window.restore"
    } else {
        "window.maximize"
    };
    if ask(state, cmd, json!({})).is_none() {
        return Ok(json!({"ok": false, "maximized": maximized}));
    }
    Ok(json!({"ok": true, "maximized": !maximized}))
}

pub fn window_activate(state: &Arc<AppState>) -> Result<Value, String> {
    let ok = ask_bool(state, "window.activate", json!({}));
    Ok(json!({"ok": ok}))
}

pub fn window_close(state: &Arc<AppState>) -> Result<Value, String> {
    // Save settings first: the shell exits as soon as it answers.
    super::on_closing(state);
    {
        let mut open = state.window_open.lock().unwrap();
        *open = false;
    }
    let ok = ask(state, "window.destroy", json!({})).is_some();
    Ok(json!({"ok": ok}))
}

pub fn window_resize(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let edge = crate::util::str_of(arg(args, 0));
    let ok = ask_bool(state, "window.resize", json!({"edge": edge}));
    Ok(json!({"ok": ok}))
}
