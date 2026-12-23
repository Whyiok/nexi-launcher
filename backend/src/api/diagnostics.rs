//! Log and network panels (port of ``DiagnosticsApi``).

use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{json, Value};

use super::{arg, profiles};
use crate::config;
use crate::logging;
use crate::net;
use crate::state::AppState;

fn tail_text(path: &Path, max: u64) -> Option<(String, u64)> {
    let meta = std::fs::metadata(path).ok()?;
    let size = meta.len();
    let start = size.saturating_sub(max);
    let mut file = std::fs::File::open(path).ok()?;
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut data = Vec::new();
    file.read_to_end(&mut data).ok()?;
    let mut text = String::from_utf8_lossy(&data).to_string();
    if start > 0 {
        if let Some(index) = text.find('\n') {
            text = text[index + 1..].to_string();
        }
    }
    Some((text, size))
}

fn read_from(path: &Path, pos: &mut u64) -> Value {
    let Ok(meta) = std::fs::metadata(path) else {
        return json!({"text": ""});
    };
    let size = meta.len();
    let reset = size < *pos;
    if reset {
        *pos = 0;
    }
    if size == *pos {
        return json!({"text": "", "reset": false});
    }
    let Ok(mut file) = std::fs::File::open(path) else {
        return json!({"text": ""});
    };
    if file.seek(SeekFrom::Start(*pos)).is_err() {
        return json!({"text": ""});
    }
    let mut data = Vec::new();
    if file.read_to_end(&mut data).is_err() {
        return json!({"text": ""});
    }
    *pos = size;
    json!({"text": String::from_utf8_lossy(&data).to_string(), "reset": reset})
}

pub fn game_logs_open(app: &Arc<AppState>) -> Result<Value, String> {
    let path = {
        let core = app.core.lock().unwrap();
        let Some(index) = core.active_instance_index() else {
            let mut logs = app.logs.lock().unwrap();
            logs.game_log_path = None;
            logs.game_log_pos = 0;
            return Ok(json!({"path": "", "text": "", "exists": false}));
        };
        let root = PathBuf::from(crate::util::str_of(core.instances[index].get("_root")));
        root.join("minecraft").join("logs").join("latest.log")
    };
    let mut logs = app.logs.lock().unwrap();
    logs.game_log_path = Some(path.clone());
    logs.game_log_pos = 0;
    match tail_text(&path, config::MAX_LOG_BACKLOG as u64) {
        Some((text, size)) => {
            logs.game_log_pos = size;
            Ok(json!({"path": path.to_string_lossy(), "text": text, "exists": true}))
        }
        None => Ok(json!({"path": path.to_string_lossy(), "text": "", "exists": false})),
    }
}

pub fn game_logs_read(app: &Arc<AppState>) -> Result<Value, String> {
    let mut logs = app.logs.lock().unwrap();
    let Some(path) = logs.game_log_path.clone() else {
        return Ok(json!({"text": ""}));
    };
    let mut pos = logs.game_log_pos;
    let value = read_from(&path, &mut pos);
    logs.game_log_pos = pos;
    Ok(value)
}

pub fn logs_open(app: &Arc<AppState>) -> Result<Value, String> {
    let path = config::log_file();
    let mut logs = app.logs.lock().unwrap();
    logs.log_path = Some(path.clone());
    logs.log_pos = 0;
    match tail_text(&path, config::MAX_LOG_BACKLOG as u64) {
        Some((text, size)) => {
            logs.log_pos = size;
            Ok(json!({"path": path.to_string_lossy(), "text": text, "exists": true}))
        }
        None => Ok(json!({"path": path.to_string_lossy(), "text": "", "exists": false})),
    }
}

pub fn logs_read(app: &Arc<AppState>) -> Result<Value, String> {
    let mut logs = app.logs.lock().unwrap();
    let Some(path) = logs.log_path.clone() else {
        return Ok(json!({"text": ""}));
    };
    let mut pos = logs.log_pos;
    let value = read_from(&path, &mut pos);
    logs.log_pos = pos;
    Ok(value)
}

fn upload_log(text: &str, source: &str) -> Value {
    if text.trim().is_empty() {
        return json!({"ok": false, "error": "The log is empty."});
    }
    let trimmed = crate::misc::mclogs_trim_to_limit(text);
    let body = json!({"content": trimmed, "source": source});
    match net::http_json_request("POST", "https://api.mclo.gs/1/log", Some(&body), None, 40, true) {
        Ok(payload) => {
            if payload.get("success").and_then(Value::as_bool).unwrap_or(false) {
                let url = crate::util::str_of(payload.get("url"));
                if url.is_empty() {
                    return json!({"ok": false, "error": "mclo.gs did not return a link."});
                }
                return json!({"ok": true, "url": url, "raw": crate::util::str_of(payload.get("raw"))});
            }
            let error = crate::util::str_of(payload.get("error"));
            let error = if error.is_empty() { "unknown error".to_string() } else { error };
            net::network_event("warn", &format!("mclo.gs refused the log: {error}"));
            json!({"ok": false, "error": format!("mclo.gs refused the log: {error}")})
        }
        Err(error) => {
            logging::warn("mclogs", &format!("upload failed: {error}"));
            net::network_event("error", "mclo.gs: upload failed");
            let message = if error.starts_with("HTTP ") {
                format!("mclo.gs refused the log: {error}")
            } else {
                "Could not reach mclo.gs. Check the connection and try again.".to_string()
            };
            json!({"ok": false, "error": message})
        }
    }
}

fn share_file(path: &Path, source: &str, source_name: &str) -> Value {
    let Ok(data) = std::fs::read(path) else {
        return json!({"ok": false, "error": "The log file was not found."});
    };
    if data.iter().all(|b| b.is_ascii_whitespace()) {
        return json!({"ok": false, "error": "The log is empty."});
    }
    let result = upload_log(&String::from_utf8_lossy(&data), source);
    if result.get("ok").and_then(Value::as_bool).unwrap_or(false) {
        logging::info(
            "mclogs",
            &format!("Log shared on mclo.gs: {}", crate::util::str_of(result.get("url"))),
        );
        let _ = source_name;
    }
    result
}

pub fn share_game_log(app: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let slug = super::arg_str(args, 0);
    let core = app.core.lock().unwrap();
    let instance = if slug.is_empty() {
        core.active_instance_index().map(|index| core.instances[index].clone())
    } else {
        core.instances
            .iter()
            .find(|item| crate::util::str_of(item.get("_slug")) == slug)
            .cloned()
            .or_else(|| core.active_instance_index().map(|index| core.instances[index].clone()))
    };
    let Some(instance) = instance else {
        return Ok(json!({"ok": false, "error": "Select a profile first."}));
    };
    let root = PathBuf::from(crate::util::str_of(instance.get("_root")));
    let path = root.join("minecraft").join("logs").join("latest.log");
    drop(core);
    Ok(share_file(&path, "Minecraft", "latest.log"))
}

pub fn share_launcher_log() -> Result<Value, String> {
    Ok(share_file(&config::log_file(), "Nexi Launcher", "launcher.log"))
}

pub fn network_log() -> Result<Value, String> {
    Ok(json!({"events": net::network_log()}))
}

pub fn network_clear() -> Result<Value, String> {
    net::clear_log();
    Ok(json!({"ok": true}))
}

pub fn network_check() -> Result<Value, String> {
    Ok(net::network_check())
}

pub fn set_proxy(app: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let mut text = crate::util::str_of(arg(args, 0)).trim().to_string();
    if ["none", "off", "direct", "system"].contains(&text.to_lowercase().as_str()) {
        text.clear();
    }
    let proxy_url = match crate::netops::normalize_proxy(&text) {
        Ok(value) => value,
        Err(_) => {
            let state_value = profiles::state(app);
            return Ok(json!({
                "ok": false,
                "error": "Enter a proxy as host:port or http://host:port. Proxies that need a password are not supported.",
                "state": state_value,
            }));
        }
    };
    {
        let mut core = app.core.lock().unwrap();
        core.proxy = proxy_url.clone();
        core.save();
    }
    net::set_proxy(&proxy_url);
    net::reset_host_state();
    if proxy_url.is_empty() {
        logging::info("net", "Proxy: direct connection");
    } else {
        logging::info("net", &format!("Proxy: {}", net::sanitize_url(&proxy_url)));
    }
    let state_value = profiles::state(app);
    Ok(json!({"ok": true, "proxy": proxy_url, "state": state_value}))
}

pub fn set_modrinth_mirror(app: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let enabled = args
        .first()
        .map(|value| match value {
            Value::Bool(flag) => *flag,
            other => crate::util::truthy(Some(other)),
        })
        .unwrap_or(false);
    {
        let mut core = app.core.lock().unwrap();
        core.modrinth_mirror = enabled;
        core.save();
    }
    net::set_modrinth_mirror(enabled);
    net::reset_host_state();
    logging::info(
        "net",
        if enabled {
            "Modrinth: MCIM mirror enabled"
        } else {
            "Modrinth: official API"
        },
    );
    let state_value = profiles::state(app);
    Ok(json!({"ok": true, "modrinth_mirror": enabled, "state": state_value}))
}

pub fn set_dns(app: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let mut text = crate::util::str_of(arg(args, 0)).trim().to_string();
    if ["auto", "system", "off", "none"].contains(&text.to_lowercase().as_str()) {
        text.clear();
    }
    let servers = match crate::netops::parse_dns_servers(&text) {
        Ok(list) => list,
        Err(_) => {
            let state_value = profiles::state(app);
            return Ok(json!({
                "ok": false,
                "error": "DNS servers must be IP addresses, for example 1.1.1.1, 8.8.8.8.",
                "state": state_value,
            }));
        }
    };
    if servers.len() > 3 {
        let state_value = profiles::state(app);
        return Ok(json!({
            "ok": false,
            "error": "Use up to three DNS servers.",
            "state": state_value,
        }));
    }
    let value = servers.join(", ");
    {
        let mut core = app.core.lock().unwrap();
        core.dns = value.clone();
        core.save();
    }
    net::set_dns(&value);
    net::reset_host_state();
    logging::info(
        "net",
        &format!("DNS servers: {}", if value.is_empty() { "system" } else { &value }),
    );
    let state_value = profiles::state(app);
    Ok(json!({"ok": true, "dns": value, "state": state_value}))
}
