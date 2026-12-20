//! Launcher update endpoints (port of ``UpdateApi`` in ``nexi/api/update.py``).

use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Map, Value};

use crate::config;
use crate::logging;
use crate::state::AppState;
use crate::update;

fn update_prepare(state: &Arc<AppState>) {
    super::cancel_finish(state);
    let mut payload = Map::new();
    payload.insert("task".into(), json!("update"));
    payload.insert("on".into(), json!(false));
    super::emit(state, "busy", payload);
    super::progress(state, 0, 0);
}

pub fn update_check() -> Result<Value, String> {
    let version = config::VERSION;
    let info = match update::check_latest(version) {
        Ok(info) => info,
        Err(error) => {
            logging::warn("update", &format!("update check failed: {error}"));
            return Ok(json!({"ok": false, "error": format!("Could not check for updates: {error}")}));
        }
    };
    let available = info.get("available").and_then(Value::as_bool).unwrap_or(false);
    let latest = info.get("latest").and_then(Value::as_str).unwrap_or("");
    let message = if available {
        format!("Nexi Launcher {latest} is available.")
    } else {
        format!("You are running the latest version ({version}).")
    };
    logging::info(
        "update",
        &format!("update check: current={version} latest={latest} available={available}"),
    );
    let mut data = match info {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    data.insert("ok".into(), json!(true));
    data.insert("message".into(), json!(message));
    Ok(Value::Object(data))
}

pub fn launcher_restart(state: &Arc<AppState>) -> Result<Value, String> {
    if let Err(error) = update::schedule_restart() {
        logging::warn("update", &format!("restart failed: {error}"));
        return Ok(json!({"ok": false, "error": error}));
    }
    super::on_closing(state);
    match state.bridge.request("window.destroy", json!({}), Duration::from_secs(10)) {
        Ok(_) => Ok(json!({"ok": true, "restarting": true})),
        Err(error) => {
            logging::warn("update", &format!("window.destroy failed: {error}"));
            Ok(json!({"ok": false, "error": "The launcher window is not available."}))
        }
    }
}

pub fn update_install(state: &Arc<AppState>) -> Result<Value, String> {
    let version = config::VERSION;
    let (ok, reason) = update::can_replace_running_exe();
    if !ok {
        return Ok(json!({"ok": false, "error": reason}));
    }
    let cancel = super::cancel_begin(state, "update");
    let mut payload = Map::new();
    payload.insert("task".into(), json!("update"));
    payload.insert("on".into(), json!(true));
    super::emit(state, "busy", payload);
    super::status(state, "update", "Checking for updates…", false);

    let outcome = (|| -> Result<Value, String> {
        let info = update::check_latest(version)?;
        let available = info.get("available").and_then(Value::as_bool).unwrap_or(false);
        if !available {
            super::status(
                state,
                "update",
                &format!("You are running the latest version ({version})."),
                false,
            );
            return Ok(json!({"ok": true, "up_to_date": true, "version": version}));
        }
        let latest = info.get("latest").and_then(Value::as_str).unwrap_or("").to_string();
        if !update::is_newer(&latest, version) {
            return Ok(json!({"ok": true, "up_to_date": true, "version": version}));
        }
        super::status(
            state,
            "update",
            &format!("Downloading Nexi Launcher {latest}…"),
            false,
        );
        logging::info("update", &format!("update: downloading {latest}"));
        let cancel_state = state.clone();
        let downloaded = update::download_update(&info, Some(cancel.as_ref()), |done, total| {
            super::progress(&cancel_state, done, total);
        })?;
        if cancel.load(Ordering::SeqCst) {
            return Err("Cancelled".into());
        }
        super::status(
            state,
            "update",
            "Update downloaded. The launcher will close and restart.",
            false,
        );
        update::apply_update(&downloaded)?;
        Ok(json!({"ok": true, "restarting": true, "version": latest}))
    })();

    update_prepare(state);
    match outcome {
        Ok(value) => Ok(value),
        Err(error) if error == "Cancelled" => {
            logging::info("update", "update: cancelled");
            super::status(state, "update", "Update cancelled.", false);
            Ok(json!({"ok": false, "cancelled": true}))
        }
        Err(error) => {
            logging::warn("update", &format!("update failed: {error}"));
            super::status(state, "update", &format!("Update failed: {error}"), true);
            Ok(json!({"ok": false, "error": error}))
        }
    }
}

pub fn dispatch(
    state: &Arc<AppState>,
    method: &str,
    _args: &[Value],
) -> Option<Result<Value, String>> {
    match method {
        "update_check" => Some(update_check()),
        "launcher_restart" => Some(launcher_restart(state)),
        "update_install" => Some(update_install(state)),
        _ => None,
    }
}
