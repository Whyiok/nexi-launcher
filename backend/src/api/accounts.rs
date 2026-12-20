//! Microsoft account sign-in and Minecraft services tokens
//! (port of ``AccountsApi`` in ``nexi/api/accounts.py`` + the auth parts of
//! ``nexi/ms_auth.py``).

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{json, Map, Value};

use super::profiles;
use crate::state::{fresh_id, AppState, Core};
use crate::{logging, util};

pub const MS_SCOPE: &str = "XboxLive.signin offline_access";
pub const MS_CLIENT_ID_DEFAULT: &str = "e0940eeb-b136-4711-ad12-d40ac761cd4d";
pub const MS_DEVICE_CODE_URL: &str =
    "https://login.microsoftonline.com/consumers/oauth2/v2.0/devicecode";
pub const MS_TOKEN_URL: &str = "https://login.microsoftonline.com/consumers/oauth2/v2.0/token";
pub const MS_DEVICE_GRANT: &str = "urn:ietf:params:oauth:grant-type:device_code";
pub const XBL_URL: &str = "https://user.auth.xboxlive.com/user/authenticate";
pub const XSTS_URL: &str = "https://xsts.auth.xboxlive.com/xsts/authorize";
pub const MC_LOGIN_URL: &str = "https://api.minecraftservices.com/authentication/login_with_xbox";
pub const MC_PROFILE_URL: &str = "https://api.minecraftservices.com/minecraft/profile";
pub const MC_ENTITLEMENTS_URL: &str = "https://api.minecraftservices.com/entitlements/mcstore";
pub const MC_SKIN_URL: &str = "https://api.minecraftservices.com/minecraft/profile/skins";
pub const MC_CAPE_URL: &str = "https://api.minecraftservices.com/minecraft/profile/capes/active";

#[derive(Clone)]
pub struct MsError {
    pub payload: Map<String, Value>,
    pub detail: String,
    pub network: bool,
}

impl MsError {
    fn code(&self) -> Option<i64> {
        self.payload.get("http_status").and_then(Value::as_i64)
    }

    fn error_field(&self) -> String {
        util::str_of(self.payload.get("error"))
    }
}

enum AuthError {
    NotOwned(String),
    Request(MsError),
    Message(String),
}

impl From<MsError> for AuthError {
    fn from(error: MsError) -> Self {
        AuthError::Request(error)
    }
}

fn classify_error(raw: String) -> MsError {
    if let Some(rest) = raw.strip_prefix("HTTP ") {
        let (code_part, body) = match rest.find(':') {
            Some(index) => (&rest[..index], rest[index + 1..].trim()),
            None => (rest, ""),
        };
        if let Ok(code) = code_part.trim().parse::<i64>() {
            let mut payload = match serde_json::from_str::<Value>(body) {
                Ok(Value::Object(map)) => map,
                _ => Map::new(),
            };
            if !payload.contains_key("error") {
                payload.insert("error".into(), json!(format!("HTTP {code}")));
            }
            if !payload.contains_key("error_description") {
                let error_message = payload
                    .get("errorMessage")
                    .map(|value| util::str_of(Some(value)))
                    .unwrap_or_default();
                let description = if !error_message.is_empty() {
                    error_message
                } else if !body.is_empty() {
                    body.to_string()
                } else {
                    format!("HTTP {code}")
                };
                payload.insert("error_description".into(), json!(description));
            }
            payload.insert("http_status".into(), json!(code));
            let detail = payload
                .get("error_description")
                .map(|value| util::str_of(Some(value)))
                .filter(|text| !text.is_empty())
                .or_else(|| {
                    payload
                        .get("error")
                        .map(|value| util::str_of(Some(value)))
                        .filter(|text| !text.is_empty())
                })
                .unwrap_or_else(|| "Request failed".into());
            return MsError {
                payload,
                detail,
                network: false,
            };
        }
    }
    let detail = if raw.trim().is_empty() {
        "Request failed".into()
    } else {
        raw
    };
    MsError {
        payload: Map::new(),
        detail,
        network: true,
    }
}

fn ms_request(
    method: &str,
    url: &str,
    payload: Option<&Value>,
    token: Option<&str>,
    form: bool,
    timeout: u64,
) -> Result<Value, MsError> {
    crate::net::http_json_request(method, url, payload, token, timeout, form)
        .map_err(classify_error)
}

fn ms_device_code(client_id: &str) -> Result<Value, MsError> {
    let payload = json!({"client_id": client_id, "scope": MS_SCOPE});
    ms_request("POST", MS_DEVICE_CODE_URL, Some(&payload), None, true, 60)
}

fn ms_poll_device_code(client_id: &str, device_code: &str) -> Result<Value, MsError> {
    let payload = json!({
        "client_id": client_id,
        "grant_type": MS_DEVICE_GRANT,
        "device_code": device_code,
    });
    ms_request("POST", MS_TOKEN_URL, Some(&payload), None, true, 60)
}

fn xbox_authenticate(ms_access_token: &str) -> Result<(String, String), AuthError> {
    let payload = json!({
        "Properties": {
            "AuthMethod": "RPS",
            "SiteName": "user.auth.xboxlive.com",
            "RpsTicket": format!("d={ms_access_token}"),
        },
        "RelyingParty": "http://auth.xboxlive.com",
        "TokenType": "JWT",
    });
    let data = ms_request("POST", XBL_URL, Some(&payload), None, false, 60)?;
    let token = util::str_of(data.get("Token"));
    let uhs = data
        .pointer("/DisplayClaims/xui/0/uhs")
        .map(|value| util::str_of(Some(value)))
        .unwrap_or_default();
    if token.is_empty() || uhs.is_empty() {
        return Err(AuthError::Message(
            "Xbox Live did not return a token.".into(),
        ));
    }
    Ok((token, uhs))
}

fn xsts_error_message(code: &str) -> String {
    match code {
        "2148916233" => "This Microsoft account has no Xbox profile. Sign in once at xbox.com, then try again.".into(),
        "2148916235" => "Xbox Live is not available in this account's country.".into(),
        "2148916236" | "2148916237" => "This account needs adult verification.".into(),
        "2148916238" => "This is a child account. Ask an adult in your Microsoft family to allow it, then try again.".into(),
        _ => format!(
            "Xbox Live authorization failed (error {}).",
            if code.is_empty() { "unknown" } else { code }
        ),
    }
}

fn xbox_xsts(xbl_token: &str) -> Result<(String, String), AuthError> {
    let payload = json!({
        "Properties": {"SandboxId": "RETAIL", "UserTokens": [xbl_token]},
        "RelyingParty": "rp://api.minecraftservices.com/",
        "TokenType": "JWT",
    });
    let data = match ms_request("POST", XSTS_URL, Some(&payload), None, false, 60) {
        Ok(data) => data,
        Err(error) => {
            if error.network {
                return Err(AuthError::Request(error));
            }
            let code = util::str_of(error.payload.get("XErr"));
            return Err(AuthError::Message(xsts_error_message(&code)));
        }
    };
    let token = util::str_of(data.get("Token"));
    let xuid = data
        .pointer("/DisplayClaims/xui/0/xid")
        .map(|value| util::str_of(Some(value)))
        .unwrap_or_default();
    if token.is_empty() {
        return Err(AuthError::Message(
            "Xbox Live authorization returned no token.".into(),
        ));
    }
    Ok((token, xuid))
}

fn minecraft_login(xsts_token: &str, uhs: &str) -> Result<(String, i64), AuthError> {
    let payload = json!({"identityToken": format!("XBL3.0 x={uhs};{xsts_token}")});
    let data = ms_request("POST", MC_LOGIN_URL, Some(&payload), None, false, 60)?;
    let token = util::str_of(data.get("access_token"));
    if token.is_empty() {
        return Err(AuthError::Message(
            "Minecraft did not return an access token.".into(),
        ));
    }
    let expires = util::value_as_i64(data.get("expires_in")).unwrap_or(86400);
    Ok((token, expires))
}

fn minecraft_entitlements(token: &str) -> Result<(), AuthError> {
    let data = ms_request(
        "GET",
        MC_ENTITLEMENTS_URL,
        None,
        Some(token),
        false,
        60,
    )?;
    let has_items = data
        .get("items")
        .and_then(Value::as_array)
        .map(|items| !items.is_empty())
        .unwrap_or(false);
    if !has_items {
        return Err(AuthError::NotOwned(
            "This Microsoft account does not own Minecraft: Java Edition.".into(),
        ));
    }
    Ok(())
}

fn minecraft_profile(token: &str) -> Result<(String, String), AuthError> {
    let data = match ms_request("GET", MC_PROFILE_URL, None, Some(token), false, 60) {
        Ok(data) => data,
        Err(error) => {
            if error.code() == Some(404) {
                return Err(AuthError::NotOwned(
                    "This Microsoft account does not own Minecraft: Java Edition.".into(),
                ));
            }
            return Err(AuthError::Request(error));
        }
    };
    let profile_id = util::str_of(data.get("id"));
    let name = util::str_of(data.get("name"));
    if profile_id.is_empty() || name.is_empty() {
        return Err(AuthError::Message(
            "Minecraft returned an empty profile.".into(),
        ));
    }
    Ok((profile_id, name))
}

fn sign_in_error(error: &MsError) -> String {
    if error.code() == Some(403) {
        return "Microsoft has not approved this launcher build for Minecraft sign-in yet. Install the latest release and try again later.".into();
    }
    if error.code() == Some(429) {
        return "Microsoft is rate-limiting sign-in attempts. Wait a minute and try again.".into();
    }
    if error.detail.is_empty() {
        "Microsoft sign-in failed.".into()
    } else {
        error.detail.clone()
    }
}

struct MsLoginState {
    stop: Option<Arc<AtomicBool>>,
    running: bool,
}

static MS_LOGIN: OnceLock<Mutex<MsLoginState>> = OnceLock::new();

fn ms_login_state() -> &'static Mutex<MsLoginState> {
    MS_LOGIN.get_or_init(|| {
        Mutex::new(MsLoginState {
            stop: None,
            running: false,
        })
    })
}

fn emit_json(state: &Arc<AppState>, kind: &str, value: Value) {
    if let Value::Object(map) = value {
        super::emit(state, kind, map);
    }
}

fn emit_msauth(state: &Arc<AppState>, status: &str, extra: Value) {
    let mut map = match extra {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    map.insert("status".into(), json!(status));
    super::emit(state, "msauth", map);
}

fn emit_refresh(state: &Arc<AppState>) {
    super::emit(state, "refresh", Map::new());
}

fn now_secs() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs_f64())
        .unwrap_or(0.0)
}

fn update_account_field(state: &Arc<AppState>, account_id: &str, key: &str, value: Value) {
    if account_id.is_empty() {
        return;
    }
    let mut core = state.core.lock().unwrap();
    if let Some(index) = core
        .accounts
        .iter()
        .position(|item| util::str_of(item.get("id")) == account_id)
    {
        if let Value::Object(map) = &mut core.accounts[index] {
            map.insert(key.to_string(), value);
        }
    }
}

pub(crate) fn upsert_account(core: &mut Core, mut account: Value) -> Value {
    let kind = util::str_of(account.get("type"));
    let index = match kind.as_str() {
        "nexi" => {
            let nexi_id = util::str_of(account.get("nexi_id"));
            core.accounts.iter().position(|item| {
                util::str_of(item.get("type")) == "nexi"
                    && util::str_of(item.get("nexi_id")) == nexi_id
            })
        }
        "offline" => {
            let wanted = util::str_of(account.get("name")).trim().to_lowercase();
            if wanted.is_empty() {
                None
            } else {
                core.accounts.iter().position(|item| {
                    util::str_of(item.get("type")) == "offline"
                        && util::str_of(item.get("name")).trim().to_lowercase() == wanted
                })
            }
        }
        _ => {
            let uuid = util::str_of(account.get("uuid"));
            core.accounts.iter().position(|item| {
                util::str_of(item.get("type")) == kind && util::str_of(item.get("uuid")) == uuid
            })
        }
    };
    if let Some(index) = index {
        let incoming = account.as_object().cloned().unwrap_or_default();
        if let Value::Object(existing) = &mut core.accounts[index] {
            for (key, value) in incoming {
                existing.insert(key, value);
            }
        }
        let stored = core.accounts[index].clone();
        core.active_account_id = util::str_of(stored.get("id"));
        return stored;
    }
    if util::str_of(account.get("id")).is_empty() {
        if let Value::Object(map) = &mut account {
            map.insert("id".into(), json!(fresh_id()));
        }
    }
    let id = util::str_of(account.get("id"));
    core.accounts.push(account.clone());
    core.active_account_id = id;
    account
}

fn truncate_name(name: &str) -> String {
    name.chars().take(16).collect()
}

fn finish_ms_login(state: &Arc<AppState>, token: &Value) {
    let result: Result<(String, i64, String, String, String, String), AuthError> = (|| {
        let ms_access = util::str_of(token.get("access_token"));
        if ms_access.is_empty() {
            return Err(AuthError::Message(
                "Microsoft returned no access token.".into(),
            ));
        }
        let (xbl, uhs) = xbox_authenticate(&ms_access)?;
        let (xsts, xuid) = xbox_xsts(&xbl)?;
        let (mc_token, expires) = minecraft_login(&xsts, &uhs)?;
        minecraft_entitlements(&mc_token)?;
        let (profile_id, profile_name) = minecraft_profile(&mc_token)?;
        let refresh_token = util::str_of(token.get("refresh_token"));
        Ok((
            mc_token,
            expires,
            refresh_token,
            profile_name,
            profile_id,
            xuid,
        ))
    })();
    let (mc_token, expires, mut refresh_token, profile_name, profile_id, xuid) = match result {
        Ok(values) => values,
        Err(AuthError::NotOwned(message)) => {
            logging::info("accounts", &format!("MS sign-in rejected: {message}"));
            emit_msauth(state, "error", json!({"message": message}));
            return;
        }
        Err(AuthError::Request(error)) => {
            logging::warn("accounts", &format!("MS sign-in failed: {}", error.detail));
            emit_msauth(state, "error", json!({"message": sign_in_error(&error)}));
            return;
        }
        Err(AuthError::Message(message)) => {
            logging::error("accounts", &format!("MS sign-in failed: {message}"));
            emit_msauth(state, "error", json!({"message": message}));
            return;
        }
    };
    let stored = {
        let mut core = state.core.lock().unwrap();
        if refresh_token.is_empty() {
            if let Some(existing) = core.accounts.iter().find(|item| {
                util::str_of(item.get("type")) == "microsoft"
                    && util::str_of(item.get("uuid")) == profile_id
            }) {
                refresh_token = util::str_of(existing.get("refresh_token"));
            }
        }
        let account = json!({
            "type": "microsoft",
            "name": truncate_name(&profile_name),
            "uuid": profile_id,
            "refresh_token": refresh_token,
            "xuid": xuid,
            "_access": mc_token,
            "_exp": now_secs() + (expires - 60).max(60) as f64,
        });
        let stored = upsert_account(&mut core, account);
        core.save();
        stored
    };
    let name = util::str_of(stored.get("name"));
    let uuid = util::str_of(stored.get("uuid"));
    logging::info(
        "accounts",
        &format!("Microsoft sign-in complete: {name} ({uuid})"),
    );
    emit_msauth(
        state,
        "ok",
        json!({"name": name, "uuid": uuid}),
    );
    emit_refresh(state);
}

fn ms_device_worker(
    state: Arc<AppState>,
    device_code: String,
    client_id: String,
    mut interval: i64,
    expires: i64,
    stop: Arc<AtomicBool>,
) {
    let deadline = Instant::now() + Duration::from_secs(expires.max(0) as u64);
    let mut result: Option<Value> = None;
    while Instant::now() < deadline {
        let wake_at = Instant::now() + Duration::from_secs(interval.max(0) as u64);
        while Instant::now() < wake_at {
            if stop.load(Ordering::SeqCst) {
                emit_msauth(&state, "cancelled", json!({}));
                result = Some(json!({"status": "cancelled"}));
                break;
            }
            std::thread::sleep(Duration::from_millis(250));
        }
        if result.is_some() {
            break;
        }
        if stop.load(Ordering::SeqCst) {
            emit_msauth(&state, "cancelled", json!({}));
            result = Some(json!({"status": "cancelled"}));
            break;
        }
        match ms_poll_device_code(&client_id, &device_code) {
            Ok(token) => {
                finish_ms_login(&state, &token);
                result = Some(json!({"done": true}));
                break;
            }
            Err(error) => {
                if error.network {
                    logging::warn(
                        "accounts",
                        &format!("Device sign-in poll failed: {}", error.detail),
                    );
                    interval = (interval + 2).min(15);
                    continue;
                }
                let code = error.error_field().to_lowercase();
                if code == "authorization_pending" {
                    continue;
                }
                if code == "slow_down" {
                    interval = (interval + 5).min(30);
                    continue;
                }
                if code == "expired_token" || code == "code_expired" {
                    emit_msauth(
                        &state,
                        "error",
                        json!({"message": "The Microsoft sign-in code expired. Start again."}),
                    );
                    result = Some(json!({"done": true}));
                    break;
                }
                if code == "authorization_declined" || code == "access_denied" {
                    emit_msauth(
                        &state,
                        "error",
                        json!({"message": "Sign-in was cancelled in the browser."}),
                    );
                    result = Some(json!({"done": true}));
                    break;
                }
                if !code.is_empty() {
                    emit_msauth(
                        &state,
                        "error",
                        json!({"message": error.detail}),
                    );
                    result = Some(json!({"done": true}));
                    break;
                }
                logging::warn(
                    "accounts",
                    &format!("Device sign-in poll failed: {}", error.detail),
                );
                interval = (interval + 2).min(15);
            }
        }
    }
    if result.is_none() {
        emit_msauth(
            &state,
            "error",
            json!({"message": "The Microsoft sign-in code expired. Start again."}),
        );
    }
    if let Ok(mut guard) = ms_login_state().lock() {
        guard.running = false;
        guard.stop = None;
    }
}

fn account_select(state: &Arc<AppState>, account_id: &str) -> Value {
    let outcome = {
        let mut core = state.core.lock().unwrap();
        let Some(account) = core.account_by_id(account_id).cloned() else {
            let state_value = profiles::build_state(&core);
            return json!({
                "ok": false,
                "error": "That account no longer exists.",
                "state": state_value,
            });
        };
        let id = util::str_of(account.get("id"));
        core.active_account_id = id;
        if util::str_of(account.get("type")) == "offline" {
            core.player = util::str_of(account.get("name"));
        }
        core.save();
        profiles::build_state(&core)
    };
    json!({"ok": true, "state": outcome})
}

fn account_reorder(state: &Arc<AppState>, args: &[Value]) -> Value {
    let order = match args.first() {
        Some(Value::Array(items)) => items.clone(),
        _ => {
            let state_value = profiles::state(state);
            return json!({
                "ok": false,
                "error": "Invalid account order.",
                "state": state_value,
            });
        }
    };
    let ids: Vec<String> = order
        .iter()
        .map(|item| util::str_of(Some(item)))
        .collect();
    let outcome = {
        let mut core = state.core.lock().unwrap();
        let existing: Vec<String> = core
            .accounts
            .iter()
            .map(|item| util::str_of(item.get("id")))
            .collect();
        let mut unique: Vec<String> = ids.clone();
        unique.sort();
        unique.dedup();
        let mut expected = existing.clone();
        expected.sort();
        expected.dedup();
        if ids.len() != existing.len()
            || existing.len() != expected.len()
            || unique != expected
        {
            let state_value = profiles::build_state(&core);
            return json!({
                "ok": false,
                "error": "The account list changed.",
                "state": state_value,
            });
        }
        if existing == ids {
            let state_value = profiles::build_state(&core);
            return json!({"ok": true, "state": state_value});
        }
        let mut reordered = Vec::with_capacity(core.accounts.len());
        for id in &ids {
            if let Some(account) = core.account_by_id(id).cloned() {
                reordered.push(account);
            }
        }
        core.accounts = reordered;
        core.save();
        profiles::build_state(&core)
    };
    json!({"ok": true, "state": outcome})
}

pub(crate) fn account_remove(state: &Arc<AppState>, account_id: &str) -> Value {
    let removed = {
        let mut core = state.core.lock().unwrap();
        let Some(account) = core.account_by_id(account_id).cloned() else {
            let state_value = profiles::build_state(&core);
            return json!({
                "ok": false,
                "error": "That account no longer exists.",
                "state": state_value,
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
        (util::str_of(account.get("name")), util::str_of(account.get("type")))
    };
    logging::info(
        "accounts",
        &format!("Account removed: {} ({})", removed.0, removed.1),
    );
    emit_refresh(state);
    let state_value = profiles::state(state);
    json!({"ok": true, "state": state_value})
}

fn ms_login(state: &Arc<AppState>) -> Value {
    let client_id = MS_CLIENT_ID_DEFAULT;
    if client_id.is_empty() {
        return json!({
            "ok": false,
            "error": "Microsoft sign-in is not configured in this build.",
        });
    }
    {
        let mut guard = ms_login_state().lock().unwrap();
        if guard.running {
            return json!({"ok": false, "error": "Sign-in is already in progress."});
        }
        guard.running = true;
    }
    let device = match ms_device_code(client_id) {
        Ok(device) => device,
        Err(error) => {
            if let Ok(mut guard) = ms_login_state().lock() {
                guard.running = false;
            }
            if error.network {
                return json!({
                    "ok": false,
                    "error": format!("Could not reach Microsoft: {}", error.detail),
                });
            }
            logging::warn(
                "accounts",
                &format!("Microsoft device-code request failed: {}", error.detail),
            );
            return json!({
                "ok": false,
                "error": format!("Could not start Microsoft sign-in: {}", error.detail),
            });
        }
    };
    let device_code = util::str_of(device.get("device_code"));
    let user_code = util::str_of(device.get("user_code"));
    let mut url = util::str_of(device.get("verification_uri"));
    if url.is_empty() {
        url = "https://microsoft.com/devicelogin".into();
    }
    if device_code.is_empty() || user_code.is_empty() {
        if let Ok(mut guard) = ms_login_state().lock() {
            guard.running = false;
        }
        return json!({
            "ok": false,
            "error": "Microsoft did not return a sign-in code.",
        });
    }
    let interval = util::value_as_i64(device.get("interval"))
        .unwrap_or(5)
        .max(2);
    let expires = util::value_as_i64(device.get("expires_in"))
        .unwrap_or(900)
        .max(60);
    let stop = Arc::new(AtomicBool::new(false));
    {
        let mut guard = ms_login_state().lock().unwrap();
        guard.stop = Some(stop.clone());
    }
    let worker_state = state.clone();
    let worker_url = url.clone();
    let worker_client = client_id.to_string();
    let worker_device = device_code.clone();
    std::thread::Builder::new()
        .name("ms-login".into())
        .spawn(move || {
            ms_device_worker(
                worker_state,
                worker_device,
                worker_client,
                interval,
                expires,
                stop,
            );
        })
        .ok();
    util::open_in_system(Path::new(&worker_url));
    logging::info(
        "accounts",
        &format!("Microsoft device sign-in started (code {user_code})"),
    );
    emit_msauth(
        state,
        "device",
        json!({
            "user_code": user_code,
            "verification_uri": url,
            "expires_in": expires,
        }),
    );
    json!({
        "ok": true,
        "device": true,
        "user_code": user_code,
        "verification_uri": url,
        "expires_in": expires,
    })
}

fn ms_cancel_login() -> Value {
    if let Ok(guard) = ms_login_state().lock() {
        if let Some(stop) = guard.stop.as_ref() {
            stop.store(true, Ordering::SeqCst);
        }
    }
    json!({"ok": true})
}

fn ms_logout(state: &Arc<AppState>) -> Value {
    if let Ok(guard) = ms_login_state().lock() {
        if let Some(stop) = guard.stop.as_ref() {
            stop.store(true, Ordering::SeqCst);
        }
    }
    let target = {
        let core = state.core.lock().unwrap();
        let active = core.active_account().cloned();
        if let Some(active) = active {
            if util::str_of(active.get("type")) == "microsoft" {
                Some(util::str_of(active.get("id")))
            } else {
                core.accounts
                    .iter()
                    .find(|item| util::str_of(item.get("type")) == "microsoft")
                    .map(|item| util::str_of(item.get("id")))
            }
        } else {
            core.accounts
                .iter()
                .find(|item| util::str_of(item.get("type")) == "microsoft")
                .map(|item| util::str_of(item.get("id")))
        }
    };
    if let Some(id) = target {
        let _ = account_remove(state, &id);
    }
    emit_msauth(state, "signed_out", json!({}));
    logging::info("accounts", "Microsoft account removed");
    let state_value = profiles::state(state);
    json!({"ok": true, "state": state_value})
}

pub struct RefreshResult {
    pub token: String,
    pub message: String,
}

pub fn refresh_failure_message(state: &Arc<AppState>, account: &Value) -> String {
    let id = util::str_of(account.get("id"));
    let (no_entitlement, reauth) = {
        let core = state.core.lock().unwrap();
        let current = if id.is_empty() {
            None
        } else {
            core.account_by_id(&id)
        }
        .unwrap_or(account);
        (
            util::truthy(current.get("_no_entitlement")),
            util::truthy(current.get("_reauth")),
        )
    };
    if no_entitlement {
        return "This Microsoft account does not own Minecraft: Java Edition.".into();
    }
    if reauth {
        return "This Microsoft account needs to sign in again. Remove it and add it from Settings.".into();
    }
    "Could not refresh the Microsoft sign-in. Check your internet connection and try again."
        .into()
}

/// Return a fresh Minecraft access token, or a failure message.
pub fn ms_refresh(state: &Arc<AppState>, account: &Value) -> RefreshResult {
    let id = util::str_of(account.get("id"));
    let (cached, exp, refresh_token) = {
        let core = state.core.lock().unwrap();
        let current = if id.is_empty() {
            None
        } else {
            core.account_by_id(&id)
        }
        .unwrap_or(account);
        (
            util::str_of(current.get("_access")),
            current.get("_exp").and_then(Value::as_f64).unwrap_or(0.0),
            util::str_of(current.get("refresh_token")),
        )
    };
    if !cached.is_empty() && now_secs() < exp {
        return RefreshResult {
            token: cached,
            message: String::new(),
        };
    }
    if refresh_token.is_empty() || MS_CLIENT_ID_DEFAULT.is_empty() {
        update_account_field(state, &id, "_reauth", json!(true));
        return RefreshResult {
            token: String::new(),
            message: refresh_failure_message(state, account),
        };
    }
    let payload = json!({
        "client_id": MS_CLIENT_ID_DEFAULT,
        "grant_type": "refresh_token",
        "refresh_token": refresh_token,
        "scope": MS_SCOPE,
    });
    let outcome: Result<(String, i64, Option<String>, String, String, String), AuthError> = (|| {
        let data = ms_request("POST", MS_TOKEN_URL, Some(&payload), None, true, 60)?;
        let ms_access = util::str_of(data.get("access_token"));
        let (xbl, uhs) = xbox_authenticate(&ms_access)?;
        let (xsts, xuid) = xbox_xsts(&xbl)?;
        let (mc_token, expires) = minecraft_login(&xsts, &uhs)?;
        minecraft_entitlements(&mc_token)?;
        let (profile_id, profile_name) = minecraft_profile(&mc_token)?;
        let new_refresh = data
            .get("refresh_token")
            .map(|value| util::str_of(Some(value)))
            .filter(|text| !text.is_empty());
        Ok((
            mc_token,
            expires,
            new_refresh,
            profile_name,
            profile_id,
            xuid,
        ))
    })();
    let (mc_token, expires, new_refresh, profile_name, profile_id, xuid) = match outcome {
        Ok(values) => values,
        Err(AuthError::NotOwned(message)) => {
            logging::info(
                "accounts",
                &format!("Microsoft entitlement check failed: {message}"),
            );
            update_account_field(state, &id, "_no_entitlement", json!(true));
            return RefreshResult {
                token: String::new(),
                message: refresh_failure_message(state, account),
            };
        }
        Err(AuthError::Request(error)) => {
            logging::warn(
                "accounts",
                &format!("Microsoft token refresh failed: {}", error.detail),
            );
            let code = error.error_field();
            if matches!(
                code.as_str(),
                "invalid_grant" | "interaction_required" | "consent_required" | "unauthorized_client"
            ) {
                update_account_field(state, &id, "_reauth", json!(true));
            }
            return RefreshResult {
                token: String::new(),
                message: refresh_failure_message(state, account),
            };
        }
        Err(AuthError::Message(message)) => {
            logging::warn(
                "accounts",
                &format!("Microsoft token refresh failed: {message}"),
            );
            return RefreshResult {
                token: String::new(),
                message: refresh_failure_message(state, account),
            };
        }
    };
    {
        let mut core = state.core.lock().unwrap();
        if let Some(index) = core
            .accounts
            .iter()
            .position(|item| util::str_of(item.get("id")) == id)
        {
            if let Value::Object(map) = &mut core.accounts[index] {
                map.insert("_access".into(), json!(mc_token));
                map.insert(
                    "_exp".into(),
                    json!(now_secs() + (expires - 60).max(60) as f64),
                );
                map.insert("_reauth".into(), json!(false));
                map.insert("_no_entitlement".into(), json!(false));
                if let Some(refresh) = new_refresh {
                    map.insert("refresh_token".into(), json!(refresh));
                }
                map.insert("name".into(), json!(truncate_name(&profile_name)));
                map.insert("uuid".into(), json!(profile_id));
                map.insert("xuid".into(), json!(xuid));
            }
        }
        core.save();
    }
    RefreshResult {
        token: mc_token,
        message: String::new(),
    }
}

pub fn dispatch(
    state: &Arc<AppState>,
    method: &str,
    args: &[Value],
) -> Option<Result<Value, String>> {
    match method {
        "account_select" => {
            let account_id = super::arg_str(args, 0);
            Some(Ok(account_select(state, &account_id)))
        }
        "account_reorder" => Some(Ok(account_reorder(state, args))),
        "account_remove" => {
            let account_id = super::arg_str(args, 0);
            Some(Ok(account_remove(state, &account_id)))
        }
        "ms_login" => Some(Ok(ms_login(state))),
        "ms_cancel_login" => Some(Ok(ms_cancel_login())),
        "ms_logout" => Some(Ok(ms_logout(state))),
        _ => None,
    }
}
