//! Sign-in with a Nexi site account (Nexi ID) and profile sync
//! (port of ``nexi/api/nexi.py``).

use std::collections::HashMap;
use std::hash::{BuildHasher, Hasher};
use std::io::{Read, Write};
use std::net::{IpAddr, TcpListener};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{json, Map, Value};

use crate::logging;
use crate::state::{AppState, Core};
use crate::util;

use super::{arg, arg_bool, arg_str, emit};

const NEXI_TIMEOUT: u64 = 20;
const NEXI_BROWSER_TIMEOUT: u64 = 180;
const NEXI_RETRY_DELAYS: [f64; 2] = [0.5, 1.5];

/// The single switch for all Nexi site traffic (mirrors the Python side and
/// the UI's ``SITE_MODULE_ENABLED``).
const NEXI_SITE_ENABLED: bool = false;

fn nexi_site_enabled() -> bool {
    NEXI_SITE_ENABLED
}

// -- small helpers -----------------------------------------------------------

fn py_int(value: Option<&Value>) -> Option<i64> {
    match value {
        Some(Value::Number(number)) => number
            .as_i64()
            .or_else(|| number.as_f64().map(|v| v.trunc() as i64)),
        Some(Value::String(text)) => text.trim().parse::<i64>().ok(),
        Some(Value::Bool(flag)) => Some(if *flag { 1 } else { 0 }),
        _ => None,
    }
}

fn py_display(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => "None".to_string(),
        Some(Value::String(text)) => text.clone(),
        Some(Value::Bool(flag)) => {
            if *flag {
                "True".to_string()
            } else {
                "False".to_string()
            }
        }
        Some(other) => other.to_string(),
    }
}

fn error_field(data: &Value, fallback: &str) -> String {
    let text = util::str_of(data.get("error")).trim().to_string();
    if text.is_empty() {
        fallback.to_string()
    } else {
        text
    }
}

fn emit_payload(state: &Arc<AppState>, kind: &str, value: Value) {
    if let Value::Object(map) = value {
        emit(state, kind, map);
    }
}

fn emit_refresh(state: &Arc<AppState>) {
    emit(state, "refresh", Map::new());
}

fn state_value(state: &Arc<AppState>) -> Value {
    super::profiles::state(state)
}

fn base_url_of(core: &Core) -> String {
    core.nexi_base_url
        .trim()
        .trim_end_matches('/')
        .to_string()
}

// -- URI / query helpers -----------------------------------------------------

struct ParsedUri {
    scheme: String,
    netloc: String,
    path: String,
    query: String,
    fragment: String,
}

fn parse_uri(uri: &str) -> Option<ParsedUri> {
    let trimmed = uri.trim();
    let (scheme, rest) = trimmed.split_once("://")?;
    let scheme = scheme.to_lowercase();
    let (rest, fragment) = match rest.split_once('#') {
        Some((before, after)) => (before, after.to_string()),
        None => (rest, String::new()),
    };
    let (before_query, query) = match rest.split_once('?') {
        Some((before, after)) => (before, after.to_string()),
        None => (rest, String::new()),
    };
    let (netloc, path) = match before_query.find('/') {
        Some(index) => (
            before_query[..index].to_string(),
            before_query[index..].to_string(),
        ),
        None => (before_query.to_string(), String::new()),
    };
    Some(ParsedUri {
        scheme,
        netloc,
        path,
        query,
        fragment,
    })
}

fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(value) = u8::from_str_radix(hex, 16) {
                    out.push(value);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

fn parse_query(query: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (raw_key, raw_value) = match pair.split_once('=') {
            Some((key, value)) => (key, value),
            None => (pair, ""),
        };
        let key = percent_decode(&raw_key.replace('+', " "));
        let value = percent_decode(&raw_value.replace('+', " "));
        if value.is_empty() {
            continue;
        }
        out.entry(key).or_insert(value);
    }
    out
}

fn quote_all(value: &str) -> String {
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

fn authority_host(authority: &str) -> String {
    let after_user = authority.rsplit('@').next().unwrap_or(authority);
    if let Some(rest) = after_user.strip_prefix('[') {
        return rest.split(']').next().unwrap_or("").to_string();
    }
    after_user.split(':').next().unwrap_or("").to_string()
}

fn host_name_of(uri: &str) -> String {
    match parse_uri(uri) {
        Some(parsed) => authority_host(&parsed.netloc).to_lowercase(),
        None => String::new(),
    }
}

fn host_is_private_or_loopback(host: &str) -> bool {
    let Ok(address) = host.parse::<IpAddr>() else {
        return false;
    };
    match address {
        IpAddr::V4(v4) => v4.is_private() || v4.is_loopback(),
        IpAddr::V6(v6) => {
            let first = v6.segments()[0];
            v6.is_loopback() || (first & 0xfe00) == 0xfc00
        }
    }
}

// -- HTTP to the Nexi site ---------------------------------------------------

fn is_refused(text: &str) -> bool {
    let low = text.to_lowercase();
    low.contains("10061")
        || low.contains("connection refused")
        || low.contains("actively refused")
        || low.contains("отверг")
}

fn unreachable_message(text: &str) -> String {
    if is_refused(text) {
        return "The Nexi site is not running — start it and try again.".to_string();
    }
    let low = text.to_lowercase();
    if low.contains("10060")
        || low.contains("10051")
        || low.contains("timed out")
        || low.contains("timeout")
    {
        return "The Nexi site did not respond — check its address in Settings → Accounts."
            .to_string();
    }
    format!("Could not reach the Nexi site: {text}")
}

/// Call the Nexi site; returns ``(ok, data)`` with parsed JSON.
/// ``data`` is a JSON object with ``error`` on failure.
pub(crate) fn nexi_call(
    state: &Arc<AppState>,
    path: &str,
    payload: Option<&Value>,
    token: &str,
    method: &str,
) -> (bool, Value) {
    if !nexi_site_enabled() {
        return (
            false,
            json!({"error": "The Nexi site integration is disabled."}),
        );
    }
    let base = {
        let core = state.core.lock().unwrap();
        base_url_of(&core)
    };
    if base.is_empty() {
        return (false, json!({"error": "Set the Nexi site address first."}));
    }
    let url = format!("{base}{path}");
    let method = if method.is_empty() {
        if payload.is_some() {
            "POST"
        } else {
            "GET"
        }
    } else {
        method
    };
    let token_opt = if token.is_empty() { None } else { Some(token) };
    let attempts = NEXI_RETRY_DELAYS.len() + 1;
    let mut success: Option<Value> = None;
    for attempt in 0..attempts {
        match crate::net::http_json_response(method, &url, payload, token_opt, NEXI_TIMEOUT) {
            Ok(data) => {
                success = Some(data);
                break;
            }
            Err((Some(200), body)) if body == "__INVALID_JSON__" => {
                return (
                    false,
                    json!({"error": "The Nexi site returned an unexpected response."}),
                );
            }
            Err((Some(code), body)) => {
                let raw = if body.trim().is_empty() { "{}" } else { &body };
                let data: Value = serde_json::from_str(raw).unwrap_or_else(|_| json!({}));
                let message = error_field(&data, &format!("The Nexi site returned HTTP {code}."));
                return (false, json!({"error": message, "status": code}));
            }
            Err((None, text)) => {
                if attempt + 1 < attempts && is_refused(&text) {
                    let delay = (NEXI_RETRY_DELAYS[attempt] * 1000.0) as u64;
                    std::thread::sleep(Duration::from_millis(delay));
                    continue;
                }
                return (false, json!({"error": unreachable_message(&text)}));
            }
        }
    }
    let Some(data) = success else {
        return (
            false,
            json!({"error": "The Nexi site returned an unexpected response."}),
        );
    };
    if !data.is_object() {
        return (
            false,
            json!({"error": "The Nexi site returned an unexpected response."}),
        );
    }
    if data.get("ok") == Some(&Value::Bool(false)) {
        let message = error_field(&data, "Nexi sign-in failed.");
        return (false, json!({"error": message}));
    }
    (true, data)
}

// -- account helpers ---------------------------------------------------------

fn nexi_mc(mc: Option<&Value>) -> Value {
    let empty = Map::new();
    let map = match mc {
        Some(Value::Object(map)) => map,
        _ => &empty,
    };
    let mc_type = util::str_of(map.get("type")).trim().to_lowercase();
    let label = util::str_of(map.get("label"));
    let name: String = util::str_of(map.get("name")).chars().take(16).collect();
    let uuid = util::str_of(map.get("uuid")).to_lowercase();
    let custom = util::truthy(map.get("custom"));
    let head = util::str_of(map.get("head"));
    let linked_at = match map.get("linked_at") {
        Some(value) if util::truthy(Some(value)) => value.clone(),
        _ => Value::Null,
    };
    json!({
        "type": mc_type,
        "label": label,
        "name": name,
        "uuid": uuid,
        "custom": custom,
        "head": head,
        "linked_at": linked_at,
    })
}

/// Turn the site's public user JSON into a stored account entry.
fn nexi_account(user: &Value, token: &str) -> Value {
    let empty = Map::new();
    let map = match user {
        Value::Object(map) => map,
        _ => &empty,
    };
    let mc = nexi_mc(map.get("mc"));
    let mut nick = String::new();
    for key in ["account_name", "nick", "username", "nexi_id"] {
        if let Some(value) = map.get(key) {
            if util::truthy(Some(value)) {
                nick = util::str_of(Some(value));
                break;
            }
        }
    }
    if nick.is_empty() {
        nick = "Player".to_string();
    }
    let trimmed = nick.trim();
    let mut name: String = trimmed.chars().take(16).collect();
    if name.is_empty() {
        name = "Player".to_string();
    }
    json!({
        "type": "nexi",
        "name": name,
        "uuid": util::str_of(mc.get("uuid")),
        "token": token.to_string(),
        "site_id": util::str_of(map.get("id")),
        "nexi_id": util::str_of(map.get("nexi_id")),
        "account_name": util::str_of(map.get("account_name")),
        "username": util::str_of(map.get("username")),
        "email": util::str_of(map.get("email")),
        "mc": mc,
    })
}

fn upsert_account(core: &mut Core, mut account: Value) -> Value {
    let nexi_id = util::str_of(account.get("nexi_id"));
    let existing = core.accounts.iter().position(|item| {
        util::str_of(item.get("type")) == "nexi"
            && util::str_of(item.get("nexi_id")) == nexi_id
    });
    if let Some(index) = existing {
        let incoming = account.as_object().cloned().unwrap_or_default();
        if let Value::Object(stored) = &mut core.accounts[index] {
            for (key, value) in incoming {
                stored.insert(key, value);
            }
        }
        let stored = core.accounts[index].clone();
        core.active_account_id = util::str_of(stored.get("id"));
        return stored;
    }
    if util::str_of(account.get("id")).is_empty() {
        if let Value::Object(map) = &mut account {
            map.insert("id".into(), json!(crate::state::fresh_id()));
        }
    }
    let id = util::str_of(account.get("id"));
    core.accounts.push(account.clone());
    core.active_account_id = id;
    account
}

/// Resolve the requested Nexi account, or the active one by default.
/// Returns ``(account, token, error)``.
pub(crate) fn token_account(state: &Arc<AppState>, account_id: &str) -> (Option<Value>, String, String) {
    let account = {
        let core = state.core.lock().unwrap();
        if !account_id.is_empty() {
            let mut found = core.account_by_id(account_id).cloned();
            if found.is_none() {
                found = core
                    .accounts
                    .iter()
                    .find(|item| {
                        util::str_of(item.get("type")) == "nexi"
                            && util::str_of(item.get("site_id")) == account_id
                    })
                    .cloned();
            }
            if let Some(item) = &found {
                if util::str_of(item.get("type")) != "nexi" {
                    found = None;
                }
            }
            found
        } else {
            let mut found = core.active_account().cloned();
            let is_nexi = found
                .as_ref()
                .map(|item| util::str_of(item.get("type")) == "nexi")
                .unwrap_or(false);
            if !is_nexi {
                found = core
                    .accounts
                    .iter()
                    .find(|item| util::str_of(item.get("type")) == "nexi")
                    .cloned();
            }
            found
        }
    };
    let Some(account) = account else {
        let message = if !account_id.is_empty() {
            "The Nexi account for this saved activity is no longer available."
        } else {
            "Sign in with your Nexi account first."
        };
        return (None, String::new(), message.to_string());
    };
    let token = util::str_of(account.get("token"));
    if token.is_empty() {
        return (
            Some(account),
            String::new(),
            "This Nexi account has no saved token — sign in again.".to_string(),
        );
    }
    (Some(account), token, String::new())
}

/// Merge a fresh site profile into the stored account.
fn nexi_apply_user(state: &Arc<AppState>, account: &Value, user: &Value) -> Option<Value> {
    let account_id = util::str_of(account.get("id"));
    let fresh = nexi_account(user, &util::str_of(account.get("token")));
    let mut core = state.core.lock().unwrap();
    let index = core
        .accounts
        .iter()
        .position(|item| util::str_of(item.get("id")) == account_id)?;
    let incoming = fresh.as_object().cloned().unwrap_or_default();
    if let Value::Object(target) = &mut core.accounts[index] {
        for (key, value) in incoming {
            target.insert(key, value);
        }
    } else {
        return None;
    }
    core.save();
    let stored = core.accounts[index].clone();
    drop(core);
    Some(stored)
}

fn remove_account(state: &Arc<AppState>, account_id: &str) -> Value {
    let removed = {
        let mut core = state.core.lock().unwrap();
        let Some(account) = core.account_by_id(account_id).cloned() else {
            let state_now = state_value(state);
            drop(core);
            return json!({
                "ok": false,
                "error": "That account no longer exists.",
                "state": state_now,
            });
        };
        let removed_id = util::str_of(account.get("id"));
        core.accounts
            .retain(|item| util::str_of(item.get("id")) != removed_id);
        if core.active_account_id == removed_id {
            core.active_account_id = core
                .accounts
                .first()
                .map(|item| util::str_of(item.get("id")))
                .unwrap_or_default();
            let active = core.active_account().cloned();
            if let Some(active) = active {
                if util::str_of(active.get("type")) == "offline" {
                    core.player = util::str_of(active.get("name"));
                }
            }
        }
        core.save();
        (
            util::str_of(account.get("name")),
            util::str_of(account.get("type")),
        )
    };
    logging::info(
        "accounts",
        &format!("Account removed: {} ({})", removed.0, removed.1),
    );
    emit_refresh(state);
    let state_now = state_value(state);
    json!({"ok": true, "state": state_now})
}

// -- login / verify / logout -------------------------------------------------

struct PendingLogin {
    login: String,
    #[allow(dead_code)]
    email: String,
}

fn pending_login() -> &'static Mutex<Option<PendingLogin>> {
    static PENDING: OnceLock<Mutex<Option<PendingLogin>>> = OnceLock::new();
    PENDING.get_or_init(|| Mutex::new(None))
}

fn nexi_login(state: &Arc<AppState>, login: &str, password: &str) -> Value {
    let login = login.trim().to_string();
    if login.is_empty() || password.is_empty() {
        return json!({"ok": false, "error": "Enter your Nexi ID and password."});
    }
    let payload = json!({"login": login, "password": password});
    let (ok, data) = nexi_call(state, "/api/nexi/login", Some(&payload), "", "");
    if !ok {
        return json!({"ok": false, "error": error_field(&data, "Nexi sign-in failed.")});
    }
    let email = util::str_of(data.get("email"));
    *pending_login().lock().unwrap() = Some(PendingLogin {
        login,
        email: email.clone(),
    });
    let log_email = if email.is_empty() {
        "(no e-mail)".to_string()
    } else {
        email.clone()
    };
    logging::info(
        "nexi",
        &format!("Nexi sign-in code requested for {log_email}"),
    );
    let expires_in = match data.get("expires_in") {
        Some(value) if util::truthy(Some(value)) => value.clone(),
        _ => json!(900),
    };
    json!({"ok": true, "email": email, "expires_in": expires_in})
}

fn nexi_verify(state: &Arc<AppState>, code: &str, login_arg: &str) -> Value {
    let code = code.trim();
    if code.is_empty() {
        return json!({"ok": false, "error": "Enter the 6-digit code from the e-mail."});
    }
    let pending = pending_login().lock().unwrap().as_ref().map(|item| {
        (item.login.clone(), item.email.clone())
    });
    let raw_login = if !login_arg.is_empty() {
        login_arg.to_string()
    } else {
        pending.map(|(login, _)| login).unwrap_or_default()
    };
    let login = raw_login.trim().to_string();
    if login.is_empty() {
        return json!({"ok": false, "error": "Request a new code first."});
    }
    let payload = json!({"login": login, "code": code});
    let (ok, data) = nexi_call(state, "/api/nexi/verify", Some(&payload), "", "");
    if !ok {
        return json!({"ok": false, "error": error_field(&data, "Could not confirm the code.")});
    }
    let token = util::str_of(data.get("token"));
    let user = data.get("user").cloned().unwrap_or_else(|| json!({}));
    if token.is_empty() {
        return json!({
            "ok": false,
            "error": "The Nexi site returned no account token.",
        });
    }
    let account = nexi_account(&user, &token);
    let stored = {
        let mut core = state.core.lock().unwrap();
        let stored = upsert_account(&mut core, account);
        *pending_login().lock().unwrap() = None;
        core.save();
        stored
    };
    logging::info(
        "nexi",
        &format!(
            "Nexi sign-in complete: {} (ID {})",
            util::str_of(stored.get("name")),
            {
                let id = util::str_of(stored.get("nexi_id"));
                if id.is_empty() { "?".to_string() } else { id }
            }
        ),
    );
    emit_refresh(state);
    let state_now = state_value(state);
    json!({
        "ok": true,
        "name": util::str_of(stored.get("name")),
        "state": state_now,
    })
}

fn nexi_cancel_login() -> Value {
    *pending_login().lock().unwrap() = None;
    json!({"ok": true})
}

fn nexi_logout(state: &Arc<AppState>) -> Value {
    *pending_login().lock().unwrap() = None;
    let account = {
        let core = state.core.lock().unwrap();
        let active = core.active_account().cloned();
        match active {
            Some(item) if util::str_of(item.get("type")) == "nexi" => Some(item),
            _ => core
                .accounts
                .iter()
                .find(|item| util::str_of(item.get("type")) == "nexi")
                .cloned(),
        }
    };
    if let Some(account) = account {
        let id = util::str_of(account.get("id"));
        let _ = remove_account(state, &id);
    }
    logging::info("nexi", "Nexi account signed out");
    let state_now = state_value(state);
    json!({"ok": true, "state": state_now})
}

fn nexi_profile(state: &Arc<AppState>, account_id: &str) -> Value {
    let (account, token) = if !account_id.is_empty() {
        let account = {
            let core = state.core.lock().unwrap();
            core.account_by_id(account_id).cloned()
        };
        let Some(account) = account else {
            return json!({
                "ok": false,
                "error": "That Nexi account is gone.",
                "state": state_value(state),
            });
        };
        if util::str_of(account.get("type")) != "nexi" {
            return json!({
                "ok": false,
                "error": "That Nexi account is gone.",
                "state": state_value(state),
            });
        }
        let token = util::str_of(account.get("token"));
        if token.is_empty() {
            return json!({
                "ok": false,
                "error": "Sign in to Nexi again.",
                "state": state_value(state),
            });
        }
        (account, token)
    } else {
        let (account, token, error) = token_account(state, "");
        let Some(account) = account else {
            return json!({
                "ok": false,
                "error": error,
                "state": state_value(state),
            });
        };
        (account, token)
    };
    let (ok, data) = nexi_call(state, "/api/nexi/me", None, &token, "");
    if !ok {
        return json!({
            "ok": false,
            "error": error_field(&data, "Could not refresh the Nexi profile."),
            "state": state_value(state),
        });
    }
    let user = data.get("user").cloned().unwrap_or_else(|| json!({}));
    let _ = nexi_apply_user(state, &account, &user);
    logging::info(
        "nexi",
        &format!(
            "Nexi profile refreshed: {}",
            util::str_of(account.get("name"))
        ),
    );
    let state_now = state_value(state);
    json!({"ok": true, "state": state_now})
}

// -- browser login -----------------------------------------------------------

struct BrowserLoginState {
    stop: Option<Arc<AtomicBool>>,
    running: bool,
}

fn browser_login_state() -> &'static Mutex<BrowserLoginState> {
    static LOGIN: OnceLock<Mutex<BrowserLoginState>> = OnceLock::new();
    LOGIN.get_or_init(|| {
        Mutex::new(BrowserLoginState {
            stop: None,
            running: false,
        })
    })
}

fn now_millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_millis())
        .unwrap_or(0)
}

fn random_token(bytes_len: usize) -> String {
    use base64::Engine as _;
    let mut bytes = Vec::with_capacity(bytes_len + 8);
    while bytes.len() < bytes_len {
        let mut hasher = std::collections::hash_map::RandomState::new().build_hasher();
        hasher.write_u128(now_millis());
        hasher.write_usize(bytes.len());
        let value = hasher.finish();
        bytes.extend_from_slice(&value.to_le_bytes());
    }
    bytes.truncate(bytes_len);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&bytes)
}

const LOGIN_OK_HTML: &str = "<!doctype html><meta charset='utf-8'>\
<title>Nexi</title>\
<body style='font:16px Segoe UI,sans-serif;background:#0a0a0a;color:#f4f4f4;display:grid;\
place-items:center;height:100vh;margin:0'>\
<p>Nexi sign-in complete — you can close this tab and return to the launcher.</p>";
const LOGIN_404_HTML: &str = "<!doctype html><meta charset='utf-8'><h1>Not found</h1>";

fn write_callback_response(stream: &mut std::net::TcpStream, status: u16, html: &str) {
    let reason = if status == 200 { "OK" } else { "Not Found" };
    let body = html.as_bytes();
    let header = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(header.as_bytes());
    let _ = stream.write_all(body);
    let _ = stream.flush();
}

fn nexi_browser_login(state: &Arc<AppState>) -> Value {
    {
        let guard = browser_login_state().lock().unwrap();
        if guard.running {
            return json!({"ok": false, "error": "Browser sign-in is already waiting."});
        }
    }
    let base = {
        let core = state.core.lock().unwrap();
        base_url_of(&core)
    };
    if base.is_empty() {
        return json!({"ok": false, "error": "Set the Nexi site address first."});
    }
    let listener = match TcpListener::bind(("127.0.0.1", 0)) {
        Ok(listener) => listener,
        Err(error) => {
            logging::warn(
                "nexi",
                &format!("Nexi browser sign-in listener failed: {error}"),
            );
            return json!({
                "ok": false,
                "error": format!("Could not listen for the browser redirect: {error}"),
            });
        }
    };
    let state_token = random_token(24);
    let stop = Arc::new(AtomicBool::new(false));
    {
        let mut guard = browser_login_state().lock().unwrap();
        guard.stop = Some(stop.clone());
        guard.running = true;
    }
    let state_clone = state.clone();
    let base_clone = base.clone();
    let token_clone = state_token.clone();
    let spawn = std::thread::Builder::new()
        .name("nexi-browser-login".into())
        .spawn(move || {
            browser_login_worker(state_clone, listener, base_clone, token_clone, stop);
        });
    if let Err(error) = spawn {
        let mut guard = browser_login_state().lock().unwrap();
        guard.running = false;
        guard.stop = None;
        return json!({
            "ok": false,
            "error": format!("Could not start the browser sign-in listener: {error}"),
        });
    }
    json!({"ok": true})
}

fn nexi_browser_login_cancel() -> Value {
    let guard = browser_login_state().lock().unwrap();
    if let Some(stop) = &guard.stop {
        stop.store(true, Ordering::SeqCst);
    }
    json!({"ok": true})
}

fn browser_login_worker(
    state: Arc<AppState>,
    listener: TcpListener,
    base: String,
    state_token: String,
    stop: Arc<AtomicBool>,
) {
    let inner = || {
        let port = listener
            .local_addr()
            .map(|addr| addr.port())
            .unwrap_or(0);
        let callback = format!("http://127.0.0.1:{port}/nexi-login");
        let query = format!(
            "state={}&redirect={}",
            quote_plus(&state_token),
            quote_plus(&callback)
        );
        emit_payload(&state, "nexi_login", json!({"status": "waiting"}));
        util::open_in_system(Path::new(&format!("{base}/launcher/login?{query}")));

        let _ = listener.set_nonblocking(true);
        let deadline = Instant::now() + Duration::from_secs(NEXI_BROWSER_TIMEOUT);
        let params: HashMap<String, String> = loop {
            if stop.load(Ordering::SeqCst) {
                emit_payload(&state, "nexi_login", json!({"status": "cancelled"}));
                return;
            }
            if Instant::now() >= deadline {
                emit_payload(
                    &state,
                    "nexi_login",
                    json!({
                        "status": "error",
                        "message": "Browser sign-in timed out. Try again.",
                    }),
                );
                return;
            }
            match listener.accept() {
                Ok((mut stream, _)) => {
                    let _ = stream.set_read_timeout(Some(Duration::from_millis(400)));
                    let mut buffer = [0u8; 8192];
                    let read = stream.read(&mut buffer).unwrap_or(0);
                    let request = String::from_utf8_lossy(&buffer[..read]).to_string();
                    let first_line = request.lines().next().unwrap_or("");
                    let target = first_line.split_whitespace().nth(1).unwrap_or("");
                    let (raw_path, raw_query) = match target.split_once('?') {
                        Some((path, query)) => (path, query),
                        None => (target, ""),
                    };
                    let path = {
                        let trimmed = raw_path.trim_end_matches('/');
                        if trimmed.is_empty() { "/" } else { trimmed }
                    };
                    if path != "/nexi-login" {
                        write_callback_response(&mut stream, 404, LOGIN_404_HTML);
                        continue;
                    }
                    logging::debug(
                        "nexi",
                        &format!("Nexi browser sign-in callback: {first_line}"),
                    );
                    let query = parse_query(raw_query);
                    write_callback_response(&mut stream, 200, LOGIN_OK_HTML);
                    break query;
                }
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(50));
                }
                Err(_) => {
                    std::thread::sleep(Duration::from_millis(50));
                }
            }
        };

        let returned = params.get("state").cloned().unwrap_or_default();
        let token = params.get("token").cloned().unwrap_or_default();
        if returned != state_token {
            emit_payload(
                &state,
                "nexi_login",
                json!({"status": "error", "message": "Sign-in state mismatch. Try again."}),
            );
            return;
        }
        if token.is_empty() {
            emit_payload(
                &state,
                "nexi_login",
                json!({"status": "error", "message": "The Nexi site returned no sign-in token."}),
            );
            return;
        }
        let path = format!("/api/nexi/launcher-login/{}", quote_all(&token));
        let payload = json!({"state": state_token});
        let (ok, data) = nexi_call(&state, &path, Some(&payload), "", "");
        if !ok {
            emit_payload(
                &state,
                "nexi_login",
                json!({
                    "status": "error",
                    "message": error_field(&data, "Browser sign-in failed."),
                }),
            );
            return;
        }
        let api_token = util::str_of(data.get("token"));
        let user = data.get("user").cloned().unwrap_or_else(|| json!({}));
        if api_token.is_empty() {
            emit_payload(
                &state,
                "nexi_login",
                json!({
                    "status": "error",
                    "message": "The Nexi site returned no account token.",
                }),
            );
            return;
        }
        let account = nexi_account(&user, &api_token);
        let stored = {
            let mut core = state.core.lock().unwrap();
            let stored = upsert_account(&mut core, account);
            core.save();
            stored
        };
        logging::info(
            "nexi",
            &format!(
                "Nexi browser sign-in complete: {} (ID {})",
                util::str_of(stored.get("name")),
                {
                    let id = util::str_of(stored.get("nexi_id"));
                    if id.is_empty() { "?".to_string() } else { id }
                }
            ),
        );
        let state_now = state_value(&state);
        emit_payload(
            &state,
            "nexi_login",
            json!({
                "status": "ok",
                "name": util::str_of(stored.get("name")),
                "state": state_now,
            }),
        );
    };
    inner();
    let mut guard = browser_login_state().lock().unwrap();
    guard.running = false;
    guard.stop = None;
}

// -- friends / profile -------------------------------------------------------

fn friends_result(data: &Value) -> Value {
    let counts = match data.get("counts") {
        Some(Value::Object(map)) => map.clone(),
        _ => Map::new(),
    };
    let list_field = |key: &str| match data.get(key) {
        Some(Value::Array(items)) => Value::Array(items.clone()),
        _ => json!([]),
    };
    let count_of = |key: &str| -> i64 {
        match counts.get(key) {
            Some(value) if util::truthy(Some(value)) => py_int(Some(value)).unwrap_or(0),
            _ => 0,
        }
    };
    json!({
        "ok": true,
        "signed_in": true,
        "friends": list_field("friends"),
        "incoming": list_field("incoming"),
        "outgoing": list_field("outgoing"),
        "counts": {
            "friends": count_of("friends"),
            "online": count_of("online"),
            "incoming": count_of("incoming"),
        },
    })
}

fn nexi_friends(state: &Arc<AppState>) -> Value {
    let (account, token, error) = token_account(state, "");
    if account.is_none() {
        return json!({"ok": true, "signed_in": false});
    }
    if token.is_empty() {
        return json!({"ok": false, "signed_in": true, "error": error});
    }
    let (ok, data) = nexi_call(state, "/api/nexi/friends", None, &token, "");
    if !ok {
        return json!({
            "ok": false,
            "signed_in": true,
            "error": error_field(&data, "Could not load friends."),
        });
    }
    friends_result(&data)
}

fn nexi_friend_action(state: &Arc<AppState>, action: &str, friend_value: Option<&Value>) -> Value {
    let raw = util::str_of(friend_value).trim().to_string();
    let Ok(friend_id) = raw.parse::<i64>() else {
        return json!({"ok": false, "error": "That friend request is invalid."});
    };
    let (account, token, error) = token_account(state, "");
    if account.is_none() || token.is_empty() {
        return json!({
            "ok": false,
            "signed_in": account.is_some(),
            "error": error,
        });
    }
    let payload = json!({"id": friend_id});
    let path = format!("/api/nexi/friends/{action}");
    let (ok, data) = nexi_call(state, &path, Some(&payload), &token, "");
    if !ok {
        return json!({
            "ok": false,
            "signed_in": true,
            "error": error_field(&data, "Could not update the friend request."),
        });
    }
    logging::info(
        "nexi",
        &format!("Nexi friend request {action}: {friend_id}"),
    );
    friends_result(&data)
}

fn site_profile_url(state: &Arc<AppState>) -> Value {
    let (account, token, error) = token_account(state, "");
    let Some(account) = account else {
        return json!({
            "ok": false,
            "error": if error.is_empty() { "Sign in with your Nexi account first.".to_string() } else { error },
        });
    };
    if token.is_empty() {
        return json!({
            "ok": false,
            "error": if error.is_empty() { "Sign in with your Nexi account first.".to_string() } else { error },
        });
    }
    let mut site_id = util::str_of(account.get("site_id")).trim().to_string();
    if site_id.is_empty() {
        let (ok, data) = nexi_call(state, "/api/nexi/me", None, &token, "");
        if !ok {
            return json!({
                "ok": false,
                "error": error_field(&data, "Could not read the Nexi profile."),
            });
        }
        let user = data.get("user").cloned().unwrap_or_else(|| json!({}));
        site_id = util::str_of(user.get("id")).trim().to_string();
        let _ = nexi_apply_user(state, &account, &user);
    }
    let base = {
        let core = state.core.lock().unwrap();
        base_url_of(&core)
    };
    if site_id.is_empty() || base.is_empty() {
        return json!({
            "ok": false,
            "error": "Could not find this profile on the Nexi site.",
        });
    }
    let empty_payload = json!({});
    let (ok, data) = nexi_call(
        state,
        "/api/nexi/embed-token",
        Some(&empty_payload),
        &token,
        "",
    );
    let embed = if ok {
        util::str_of(data.get("token"))
    } else {
        String::new()
    };
    let mut url = format!("{base}/user/{}?embed=1", quote_all(&site_id));
    if !embed.is_empty() {
        url.push_str("&nexi_embed=");
        url.push_str(&quote_all(&embed));
    }
    if crate::net::http_get(&url, 4).is_err() {
        return json!({"ok": false, "error": "The Nexi site is not running."});
    }
    json!({"ok": true, "url": url})
}

// -- presence / activity -----------------------------------------------------

pub(crate) fn send_presence(state: &Arc<AppState>, online: bool, account_id: &str) -> Value {
    let (account, token, error) = token_account(state, account_id);
    if account.is_none() || token.is_empty() {
        return json!({"ok": false, "error": error});
    }
    let payload = json!({"online": online});
    let (ok, data) = nexi_call(state, "/api/nexi/presence", Some(&payload), &token, "");
    if !ok {
        return json!({
            "ok": false,
            "error": error_field(&data, "Could not update presence."),
        });
    }
    json!({"ok": true, "online": util::truthy(data.get("online"))})
}

pub(crate) fn sync_profile_playtime(
    state: &Arc<AppState>,
    seconds_value: Option<&Value>,
    profile_id: &str,
    account_id: &str,
) -> Value {
    let Some(mut seconds) = py_int(seconds_value) else {
        return json!({"ok": false, "error": "Invalid play time."});
    };
    if seconds < 0 {
        seconds = 0;
    }
    let profile_id = profile_id.trim().to_string();
    if profile_id.is_empty() || profile_id.chars().count() > 64 {
        return json!({"ok": false, "error": "Invalid profile id."});
    }
    if seconds <= 0 {
        return json!({"ok": true, "skipped": true});
    }
    let (account, token, error) = token_account(state, account_id);
    if account.is_none() || token.is_empty() {
        return json!({"ok": false, "error": error});
    }
    let payload = json!({"profile_id": profile_id, "seconds": seconds});
    let (ok, data) = nexi_call(state, "/api/nexi/activity/profile", Some(&payload), &token, "");
    if !ok {
        return json!({
            "ok": false,
            "error": error_field(&data, "Could not sync play time."),
        });
    }
    logging::info(
        "nexi",
        &format!(
            "Profile play time synced: {profile_id} -> {} min (site total {} min)",
            seconds / 60,
            py_display(data.get("minutes"))
        ),
    );
    json!({
        "ok": true,
        "minutes": data.get("minutes").cloned().unwrap_or(Value::Null),
        "hours": data.get("hours").cloned().unwrap_or(Value::Null),
    })
}

pub(crate) fn send_server_activity(
    state: &Arc<AppState>,
    address: &str,
    account_id: &str,
    name: &str,
    icon: &str,
) -> Value {
    let address = address.trim().to_string();
    if address.is_empty()
        || address.chars().count() > 255
        || address
            .chars()
            .any(|ch| ch.is_whitespace() || (ch as u32) < 33)
    {
        return json!({"ok": false, "error": "Invalid server address."});
    }
    let name: String = name.trim().chars().take(120).collect();
    let mut icon = icon.to_string();
    if icon.chars().count() > 90 * 1024 || !icon.starts_with("data:image/png;base64,") {
        icon = String::new();
    } else if let Some((_, payload)) = icon.split_once(',') {
        if payload.chars().count() > 88 * 1024 {
            icon = String::new();
        }
    } else {
        icon = String::new();
    }
    let (account, token, error) = token_account(state, account_id);
    if account.is_none() || token.is_empty() {
        return json!({"ok": false, "error": error});
    }
    let payload = json!({"address": address, "name": name, "icon": icon});
    let (ok, data) = nexi_call(
        state,
        "/api/nexi/activity/servers",
        Some(&payload),
        &token,
        "",
    );
    if !ok {
        return json!({
            "ok": false,
            "error": error_field(&data, "Could not sync server history."),
        });
    }
    json!({
        "ok": true,
        "servers": data.get("servers").cloned().unwrap_or(Value::Null),
    })
}

pub(crate) fn send_playtime(
    state: &Arc<AppState>,
    minutes_value: Option<&Value>,
    batch_id: &str,
    account_id: &str,
) -> Value {
    let Some(minutes) = py_int(minutes_value) else {
        return json!({"ok": false, "error": "Invalid play time."});
    };
    if minutes <= 0 {
        return json!({"ok": true, "skipped": true});
    }
    let (account, token, error) = token_account(state, account_id);
    if account.is_none() || token.is_empty() {
        return json!({"ok": false, "error": error});
    }
    let mut payload = Map::new();
    payload.insert("minutes".into(), json!(minutes));
    if !batch_id.is_empty() {
        payload.insert("batch_id".into(), json!(batch_id));
    }
    let (ok, data) = nexi_call(
        state,
        "/api/nexi/activity",
        Some(&Value::Object(payload)),
        &token,
        "",
    );
    if !ok {
        return json!({
            "ok": false,
            "error": error_field(&data, "Could not sync play time."),
        });
    }
    logging::info(
        "nexi",
        &format!(
            "Play time synced: +{minutes} min (total {} min)",
            py_display(data.get("minutes"))
        ),
    );
    json!({
        "ok": true,
        "minutes": data.get("minutes").cloned().unwrap_or(Value::Null),
        "hours": data.get("hours").cloned().unwrap_or(Value::Null),
    })
}

fn nexi_unlink_minecraft(state: &Arc<AppState>) -> Value {
    let (account, token, error) = token_account(state, "");
    let Some(account) = account else {
        return json!({"ok": false, "error": error, "state": state_value(state)});
    };
    if token.is_empty() {
        return json!({"ok": false, "error": error, "state": state_value(state)});
    }
    let (ok, data) = nexi_call(state, "/api/nexi/minecraft", None, &token, "DELETE");
    if !ok {
        return json!({
            "ok": false,
            "error": error_field(&data, "Could not unlink the Minecraft account."),
            "state": state_value(state),
        });
    }
    let user = data.get("user").cloned().unwrap_or_else(|| json!({}));
    let _ = nexi_apply_user(state, &account, &user);
    logging::info("nexi", "Nexi Minecraft unlinked");
    emit_refresh(state);
    json!({
        "ok": true,
        "message": "Minecraft link removed.",
        "state": state_value(state),
    })
}

// -- linking via the site ----------------------------------------------------

fn link_token_from_uri(uri: &str) -> String {
    let Some(parsed) = parse_uri(uri) else {
        return String::new();
    };
    if parsed.scheme != "nexi" && parsed.scheme != "nexilauncher" {
        return String::new();
    }
    if parsed.netloc.trim().to_lowercase() != "link" {
        return String::new();
    }
    let values = parse_query(&parsed.query);
    values
        .get("token")
        .map(|value| value.trim().to_string())
        .unwrap_or_default()
}

fn link_base_from_uri(uri: &str) -> String {
    let Some(parsed) = parse_uri(uri) else {
        return String::new();
    };
    let values = parse_query(&parsed.query);
    let base = values
        .get("base")
        .map(|value| value.trim().trim_end_matches('/').to_string())
        .unwrap_or_default();
    if base.is_empty() {
        return String::new();
    }
    let Some(address) = parse_uri(&base) else {
        return String::new();
    };
    if address.scheme != "http" && address.scheme != "https" {
        return String::new();
    }
    if address.netloc.is_empty()
        || address.netloc.contains('@')
        || !address.path.is_empty()
        || !address.query.is_empty()
        || !address.fragment.is_empty()
    {
        return String::new();
    }
    let host = authority_host(&address.netloc);
    if !host_is_private_or_loopback(&host) {
        return String::new();
    }
    base
}

fn adopt_link_base(state: &Arc<AppState>, uri: &str) {
    let base = link_base_from_uri(uri);
    if base.is_empty() {
        return;
    }
    let mut core = state.core.lock().unwrap();
    let current = core.nexi_base_url.trim().to_string();
    if current.starts_with("http://") || current.starts_with("https://") {
        let current_host = host_name_of(&current);
        if current_host != "127.0.0.1" && current_host != "localhost" && current_host != "::1" {
            return;
        }
    }
    if core.nexi_base_url != base {
        core.nexi_base_url = base.clone();
        core.save();
        drop(core);
        logging::info(
            "nexi",
            &format!("Nexi site address taken from the link: {base}"),
        );
    }
}

fn link_accounts(state: &Arc<AppState>) -> Vec<Value> {
    let core = state.core.lock().unwrap();
    core.accounts
        .iter()
        .filter(|account| {
            util::str_of(account.get("type")) == "microsoft"
                && !util::str_of(account.get("uuid")).is_empty()
                && !util::str_of(account.get("refresh_token")).is_empty()
        })
        .map(|account| core.account_public(account))
        .collect()
}

struct SkinLink {
    url: String,
    variant: String,
    name: String,
    account_id: String,
}

fn skin_from_uri(uri: &str) -> Option<SkinLink> {
    let parsed = parse_uri(uri)?;
    if parsed.scheme != "nexi" && parsed.scheme != "nexilauncher" {
        return None;
    }
    if parsed.netloc.trim().to_lowercase() != "skin" {
        return None;
    }
    let values = parse_query(&parsed.query);
    let value = |key: &str| {
        values
            .get(key)
            .map(|text| text.trim().to_string())
            .unwrap_or_default()
    };
    let variant = {
        let model = value("model");
        if model.is_empty() {
            value("variant")
        } else {
            model
        }
    };
    Some(SkinLink {
        url: value("url"),
        variant,
        name: value("name"),
        account_id: value("account"),
    })
}

pub fn handle_link(state: &Arc<AppState>, uri: &str) -> Value {
    adopt_link_base(state, uri);
    if let Some(skin) = skin_from_uri(uri) {
        logging::info("nexi", "Nexi skin link received from the site");
        let result = super::skins::skin_from_site(
            state,
            &skin.url,
            &skin.variant,
            &skin.name,
            &skin.account_id,
        );
        if !util::truthy(result.get("ok")) {
            let message = {
                let text = util::str_of(result.get("error"));
                if text.is_empty() {
                    "Could not load the skin from the site.".to_string()
                } else {
                    text
                }
            };
            emit_payload(
                state,
                "nexi_skin",
                json!({"ok": false, "error": message}),
            );
        }
        return result;
    }
    let token = link_token_from_uri(uri);
    if token.is_empty() {
        let preview: String = uri.chars().take(120).collect();
        logging::warn(
            "nexi",
            &format!("Nexi link ignored: no token in {preview:?}"),
        );
        return json!({"ok": false, "error": "The link from the site is broken."});
    }
    let path = format!("/api/nexi/link/{}", quote_all(&token));
    let (ok, data) = nexi_call(state, &path, None, "", "");
    if !ok {
        let message = error_field(
            &data,
            "The link has expired — start again on the site.",
        );
        emit_payload(
            state,
            "nexi_link",
            json!({"ok": false, "error": message}),
        );
        return json!({"ok": false, "error": message});
    }
    let user = data.get("user").cloned().unwrap_or_else(|| json!({}));
    let mut display = String::new();
    for key in ["display_name", "account_name", "nexi_id"] {
        let text = util::str_of(user.get(key));
        if !text.is_empty() {
            display = text;
            break;
        }
    }
    if display.is_empty() {
        display = "Nexi ID".to_string();
    }
    let accounts = link_accounts(state);
    logging::info(
        "nexi",
        &format!(
            "Nexi link request for {display} ({} signed-in account(s))",
            accounts.len()
        ),
    );
    emit_payload(
        state,
        "nexi_link",
        json!({
            "ok": true,
            "token": token,
            "display_name": display,
            "nexi_id": util::str_of(user.get("nexi_id")),
            "handle": util::str_of(user.get("handle")),
            "accounts": accounts,
        }),
    );
    json!({"ok": true})
}

fn nexi_link_start(state: &Arc<AppState>) -> Value {
    let (account, token, error) = token_account(state, "");
    let Some(account) = account else {
        return json!({"ok": false, "error": error, "state": state_value(state)});
    };
    if token.is_empty() {
        return json!({"ok": false, "error": error, "state": state_value(state)});
    }
    let empty_payload = json!({});
    let (ok, data) = nexi_call(
        state,
        "/api/nexi/link/start",
        Some(&empty_payload),
        &token,
        "",
    );
    if !ok {
        return json!({
            "ok": false,
            "error": error_field(&data, "Could not start linking."),
            "state": state_value(state),
        });
    }
    let link_token = util::str_of(data.get("token"));
    if link_token.is_empty() {
        return json!({
            "ok": false,
            "error": "The Nexi site did not return a link.",
            "state": state_value(state),
        });
    }
    let handle_name = {
        let username = util::str_of(account.get("username"));
        if !username.is_empty() {
            username
        } else {
            util::str_of(account.get("nexi_id"))
        }
    };
    let handle = if handle_name.is_empty() {
        String::new()
    } else {
        format!("@{handle_name}")
    };
    let display_name = {
        let name = util::str_of(account.get("name"));
        if name.is_empty() {
            "Nexi ID".to_string()
        } else {
            name
        }
    };
    emit_payload(
        state,
        "nexi_link",
        json!({
            "ok": true,
            "token": link_token,
            "display_name": display_name,
            "nexi_id": util::str_of(account.get("nexi_id")),
            "handle": handle,
            "accounts": link_accounts(state),
        }),
    );
    json!({"ok": true, "state": state_value(state)})
}

fn nexi_link_account(state: &Arc<AppState>, token: &str, account_id: &str) -> Value {
    let token = token.trim().to_string();
    if token.is_empty() {
        return json!({
            "ok": false,
            "error": "The link has expired — start again on the site.",
        });
    }
    let chosen = {
        let core = state.core.lock().unwrap();
        core.account_by_id(account_id).and_then(|account| {
            if util::str_of(account.get("type")) == "microsoft"
                && !util::str_of(account.get("uuid")).is_empty()
                && !util::str_of(account.get("refresh_token")).is_empty()
            {
                let name: String = util::str_of(account.get("name"))
                    .trim()
                    .chars()
                    .take(16)
                    .collect();
                Some(json!({
                    "type": "microsoft",
                    "name": name,
                    "uuid": util::str_of(account.get("uuid")).to_lowercase(),
                }))
            } else {
                None
            }
        })
    };
    let Some(chosen) = chosen else {
        return json!({
            "ok": false,
            "error": "Choose a Microsoft account that is signed in.",
        });
    };
    let path = format!("/api/nexi/link/{}", quote_all(&token));
    let (ok, data) = nexi_call(state, &path, Some(&chosen), "", "");
    if !ok {
        return json!({
            "ok": false,
            "error": error_field(&data, "Could not link the Minecraft account."),
            "state": state_value(state),
        });
    }
    let user = data.get("user").cloned().unwrap_or_else(|| json!({}));
    let nexi_id = util::str_of(user.get("nexi_id"));
    let local = {
        let core = state.core.lock().unwrap();
        core.accounts
            .iter()
            .find(|item| {
                util::str_of(item.get("type")) == "nexi"
                    && util::str_of(item.get("nexi_id")) == nexi_id
            })
            .cloned()
    };
    if let Some(local) = local {
        let _ = nexi_apply_user(state, &local, &user);
    }
    let mc = nexi_mc(user.get("mc"));
    logging::info(
        "nexi",
        &format!(
            "Nexi Minecraft linked via the site: {} ({})",
            util::str_of(mc.get("name")),
            util::str_of(mc.get("type"))
        ),
    );
    emit_refresh(state);
    let mc_name = util::str_of(mc.get("name"));
    let chosen_name = util::str_of(chosen.get("name"));
    let linked = if mc_name.is_empty() { chosen_name } else { mc_name };
    json!({
        "ok": true,
        "message": format!("Linked {linked}."),
        "state": state_value(state),
    })
}

fn set_nexi_base_url(state: &Arc<AppState>, value: &str) -> Value {
    let value = value.trim().trim_end_matches('/').to_string();
    let valid = match parse_uri(&value) {
        Some(parsed) => {
            (parsed.scheme == "http" || parsed.scheme == "https") && !parsed.netloc.is_empty()
        }
        None => false,
    };
    if !valid {
        return json!({
            "ok": false,
            "error": "Enter a full http(s) address, for example http://192.168.0.32:5000.",
            "state": state_value(state),
        });
    }
    {
        let mut core = state.core.lock().unwrap();
        core.nexi_base_url = value.clone();
        core.save();
    }
    logging::info("nexi", &format!("Nexi site address: {value}"));
    json!({"ok": true, "state": state_value(state)})
}

// -- dispatch ----------------------------------------------------------------

pub fn dispatch(
    state: &Arc<AppState>,
    method: &str,
    args: &[Value],
) -> Option<Result<Value, String>> {
    match method {
        "nexi_login" => {
            let login = arg_str(args, 0);
            let password = arg_str(args, 1);
            Some(Ok(nexi_login(state, &login, &password)))
        }
        "nexi_verify" => {
            let code = arg_str(args, 0);
            let login = arg_str(args, 1);
            Some(Ok(nexi_verify(state, &code, &login)))
        }
        "nexi_cancel_login" => Some(Ok(nexi_cancel_login())),
        "nexi_logout" => Some(Ok(nexi_logout(state))),
        "nexi_profile" => {
            let account_id = arg_str(args, 0);
            Some(Ok(nexi_profile(state, &account_id)))
        }
        "nexi_browser_login" => Some(Ok(nexi_browser_login(state))),
        "nexi_browser_login_cancel" => Some(Ok(nexi_browser_login_cancel())),
        "nexi_friends" => Some(Ok(nexi_friends(state))),
        "nexi_friend_accept" => Some(Ok(nexi_friend_action(state, "accept", arg(args, 0)))),
        "nexi_friend_decline" => Some(Ok(nexi_friend_action(state, "decline", arg(args, 0)))),
        "site_profile_url" => Some(Ok(site_profile_url(state))),
        "nexi_send_presence" => {
            let online = if args.is_empty() {
                true
            } else {
                arg_bool(args, 0)
            };
            let account_id = arg_str(args, 1);
            Some(Ok(send_presence(state, online, &account_id)))
        }
        "nexi_sync_profile_playtime" => {
            let seconds = arg(args, 0);
            let profile_id = arg_str(args, 1);
            let account_id = arg_str(args, 2);
            Some(Ok(sync_profile_playtime(
                state,
                seconds,
                &profile_id,
                &account_id,
            )))
        }
        "nexi_send_server_activity" => {
            let address = arg_str(args, 0);
            let account_id = arg_str(args, 1);
            let name = arg_str(args, 2);
            let icon = arg_str(args, 3);
            Some(Ok(send_server_activity(
                state,
                &address,
                &account_id,
                &name,
                &icon,
            )))
        }
        "nexi_send_playtime" => {
            let minutes = arg(args, 0);
            let batch_id = arg_str(args, 1);
            let account_id = arg_str(args, 2);
            Some(Ok(send_playtime(state, minutes, &batch_id, &account_id)))
        }
        "nexi_unlink_minecraft" => Some(Ok(nexi_unlink_minecraft(state))),
        "nexi_handle_link" => {
            let uri = arg_str(args, 0);
            Some(Ok(handle_link(state, &uri)))
        }
        "nexi_link_start" => Some(Ok(nexi_link_start(state))),
        "nexi_link_account" => {
            let token = arg_str(args, 0);
            let account_id = arg_str(args, 1);
            Some(Ok(nexi_link_account(state, &token, &account_id)))
        }
        "set_nexi_base_url" => {
            let value = arg_str(args, 0);
            Some(Ok(set_nexi_base_url(state, &value)))
        }
        _ => None,
    }
}
