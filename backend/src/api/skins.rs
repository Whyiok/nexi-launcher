//! Skin preview, upload, history and capes (port of ``SkinsApi`` in
//! ``nexi/api/skins.py`` + the image helpers of ``nexi/skin_images.py``).

use std::collections::HashMap;
use std::io::Cursor;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use super::accounts::{ms_refresh, MC_CAPE_URL, MC_PROFILE_URL, MC_SKIN_URL};
use crate::state::AppState;
use crate::{config, dialog, logging, util};

const SKIN_HISTORY_LIMIT: usize = 24;
const SITE_SKIN_MAX_BYTES: usize = 1024 * 1024;
const CAPE_TEXTURE_MAX_BYTES: usize = 512 * 1024;
const CAPE_TEXTURE_HOST: &str = "textures.minecraft.net";

static HISTORY_LOCK: Mutex<()> = Mutex::new(());

fn cape_cache() -> &'static Mutex<HashMap<String, String>> {
    static CACHE: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// The last cape list fetched for an account. Switching a cape must not hit
/// `/minecraft/profile` again: Mojang rate-limits that endpoint (HTTP 429),
/// and the launcher only needs the list to validate the choice.
#[derive(Clone)]
struct CapeListCache {
    fetched: Instant,
    items: Vec<Value>,
}

const CAPE_LIST_STALE_SECS: u64 = 300;

fn cape_list_cache() -> &'static Mutex<HashMap<String, CapeListCache>> {
    static CACHE: OnceLock<Mutex<HashMap<String, CapeListCache>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn account_cache_key(account: &Value) -> String {
    let id = util::str_of(account.get("id"));
    if !id.is_empty() {
        return id;
    }
    util::str_of(account.get("uuid"))
}

fn cape_rate_limit_message() -> String {
    "Minecraft is rate-limiting requests right now. Wait a minute and try again.".into()
}

/// Mojang answers 429 with a bare `{"path": "..."}` body; do not show that to
/// the player.
fn cape_error_message(error: &str) -> Option<String> {
    if error.starts_with("HTTP 429") {
        Some(cape_rate_limit_message())
    } else {
        None
    }
}

fn history_dir() -> PathBuf {
    config::skins_dir().join("history")
}

fn history_index_path() -> PathBuf {
    history_dir().join("index.json")
}

fn skin_path_for(account_id: &str) -> PathBuf {
    config::skins_dir().join(format!("{account_id}.png"))
}

fn emit_json(state: &Arc<AppState>, kind: &str, value: Value) {
    if let Value::Object(map) = value {
        super::emit(state, kind, map);
    }
}

fn valid_hash(text: &str) -> bool {
    text.len() == 16
        && text
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn data_url(data: &[u8]) -> String {
    format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(data)
    )
}

fn sha256_prefix(data: &[u8]) -> String {
    let digest = format!("{:x}", Sha256::digest(data));
    digest.chars().take(16).collect()
}

fn skin_dimensions(data: &[u8]) -> Option<(u32, u32)> {
    if data.len() < 24 || &data[0..8] != b"\x89PNG\r\n\x1a\n" || &data[12..16] != b"IHDR" {
        return None;
    }
    let width = u32::from_be_bytes([data[16], data[17], data[18], data[19]]);
    let height = u32::from_be_bytes([data[20], data[21], data[22], data[23]]);
    Some((width, height))
}

fn valid_skin_dimensions(data: &[u8]) -> bool {
    matches!(skin_dimensions(data), Some((64, 64)) | Some((64, 32)))
}

fn default_skin_png() -> &'static [u8] {
    static DEFAULT: OnceLock<Vec<u8>> = OnceLock::new();
    DEFAULT
        .get_or_init(|| {
            let size = 64usize;
            let mut pixels = vec![0u8; size * size * 4];
            {
                let mut fill = |x: usize, y: usize, w: usize, h: usize, color: (u8, u8, u8)| {
                    let (r, g, b) = color;
                    for row in y..y + h {
                        let start = (row * size + x) * 4;
                        for col in (start..start + w * 4).step_by(4) {
                            pixels[col] = r;
                            pixels[col + 1] = g;
                            pixels[col + 2] = b;
                            pixels[col + 3] = 255;
                        }
                    }
                };
                let skin = (242u8, 201u8, 160u8);
                let hair = (43u8, 43u8, 51u8);
                let shirt = (110u8, 231u8, 183u8);
                let shade = (88u8, 199u8, 158u8);
                let pants = (47u8, 59u8, 82u8);
                let shoes = (29u8, 36u8, 51u8);
                let eye = (31u8, 41u8, 55u8);

                // Head: six faces; the hat overlay stays transparent.
                fill(8, 0, 8, 8, hair);
                fill(16, 0, 8, 8, skin);
                for hx in [0usize, 16usize] {
                    fill(hx, 8, 8, 8, skin);
                    fill(hx, 8, 8, 2, hair);
                }
                fill(24, 8, 8, 8, hair);
                fill(24, 14, 8, 2, skin);
                fill(8, 8, 8, 8, skin);
                fill(8, 8, 8, 2, hair);
                fill(8, 8, 1, 4, hair);
                fill(15, 8, 1, 4, hair);
                fill(9, 12, 2, 1, eye);
                fill(13, 12, 2, 1, eye);

                // Torso.
                fill(20, 16, 8, 4, shirt);
                fill(28, 16, 8, 4, shade);
                fill(16, 20, 4, 12, shirt);
                fill(28, 20, 4, 12, shirt);
                fill(32, 20, 8, 12, shirt);
                fill(20, 20, 8, 12, shirt);
                fill(20, 20, 8, 1, shade);
                fill(24, 21, 1, 11, shade);
                fill(20, 28, 8, 2, shade);

                // Arms: sleeve on top, bare hands below.
                let arms = [
                    (
                        (44usize, 16usize),
                        (48usize, 16usize),
                        [(40usize, 20usize), (44, 20), (48, 20), (52, 20)],
                    ),
                    (
                        (36usize, 48usize),
                        (40usize, 48usize),
                        [(32usize, 52usize), (36, 52), (40, 52), (44, 52)],
                    ),
                ];
                for (top, bottom, sides) in arms {
                    fill(top.0, top.1, 4, 4, shirt);
                    fill(bottom.0, bottom.1, 4, 4, skin);
                    for (sx, sy) in sides {
                        fill(sx, sy, 4, 4, shirt);
                        fill(sx, sy + 4, 4, 8, skin);
                    }
                }

                // Legs: jeans with dark shoes.
                let legs = [
                    (
                        (4usize, 16usize),
                        (8usize, 16usize),
                        [(0usize, 20usize), (4, 20), (8, 20), (12, 20)],
                    ),
                    (
                        (20usize, 48usize),
                        (24usize, 48usize),
                        [(16usize, 52usize), (20, 52), (24, 52), (28, 52)],
                    ),
                ];
                for (top, bottom, sides) in legs {
                    fill(top.0, top.1, 4, 4, pants);
                    fill(bottom.0, bottom.1, 4, 4, shoes);
                    for (sx, sy) in sides {
                        fill(sx, sy, 4, 12, pants);
                        fill(sx, sy + 10, 4, 2, shoes);
                    }
                }
            }
            let image = image::RgbaImage::from_raw(64, 64, pixels).expect("skin buffer");
            let dynamic = image::DynamicImage::ImageRgba8(image);
            let mut out = Vec::new();
            dynamic
                .write_to(&mut Cursor::new(&mut out), image::ImageFormat::Png)
                .expect("skin png");
            out
        })
        .as_slice()
}

fn skin_account(state: &Arc<AppState>, account_id: &str) -> Option<Value> {
    let core = state.core.lock().unwrap();
    if let Some(account) = core.account_by_id(account_id) {
        Some(account.clone())
    } else {
        core.active_account().cloned()
    }
}

fn skin_payload(state: &Arc<AppState>, account_id: &str) -> Value {
    let Some(account) = skin_account(state, account_id) else {
        return json!({"ok": false, "error": "Add an account in Settings first."});
    };
    let id = util::str_of(account.get("id"));
    let path = skin_path_for(&id);
    let data = if path.is_file() {
        std::fs::read(&path).ok()
    } else {
        None
    };
    let default = data.is_none();
    let mut variant = util::str_of(account.get("skin_variant"));
    if variant.is_empty() {
        variant = "classic".into();
    }
    if variant != "slim" {
        variant = "classic".into();
    }
    let bytes = data.unwrap_or_else(|| default_skin_png().to_vec());
    let kind = util::str_of(account.get("type"));
    let uuid = util::str_of(account.get("uuid"));
    json!({
        "ok": true,
        "id": id,
        "name": util::str_of(account.get("name")),
        "type": kind,
        "uuid": uuid,
        "online": kind == "microsoft" && !uuid.is_empty(),
        "variant": variant,
        "skin": data_url(&bytes),
        "default": default,
        "path": if default { String::new() } else { path.to_string_lossy().to_string() },
    })
}

// ------------------------------------------------------------ skin history

fn history_index() -> Vec<Value> {
    let parsed = match util::read_json(&history_index_path()) {
        Some(Value::Object(map)) => map,
        _ => return Vec::new(),
    };
    let items = match parsed.get("items").and_then(Value::as_array) {
        Some(items) => items,
        None => return Vec::new(),
    };
    let mut clean = Vec::new();
    for item in items {
        let Some(map) = item.as_object() else { continue };
        let digest = util::str_of(map.get("hash"));
        if !valid_hash(&digest) {
            continue;
        }
        let variant = if util::str_of(map.get("variant")) == "slim" {
            "slim"
        } else {
            "classic"
        };
        let added = util::value_as_i64(map.get("added")).unwrap_or(0);
        clean.push(json!({
            "hash": digest,
            "variant": variant,
            "source": util::str_of(map.get("source")),
            "added": added,
        }));
    }
    clean
}

fn history_write(items: &[Value]) {
    let dir = history_dir();
    if let Err(error) = std::fs::create_dir_all(&dir) {
        logging::warn(
            "skins",
            &format!("Could not write the skin history index: {error}"),
        );
        return;
    }
    let payload = json!({"version": 1, "items": items});
    if !util::write_json(&history_index_path(), &payload) {
        logging::warn("skins", "Could not write the skin history index");
    }
}

fn history_add(data: &[u8], variant: &str, source: &str) -> String {
    let digest = sha256_prefix(data);
    let _guard = HISTORY_LOCK.lock().unwrap();
    let mut items: Vec<Value> = history_index()
        .into_iter()
        .filter(|item| util::str_of(item.get("hash")) != digest)
        .collect();
    let dir = history_dir();
    if let Err(error) = std::fs::create_dir_all(&dir) {
        logging::warn(
            "skins",
            &format!("Could not keep the skin in history: {error}"),
        );
        return String::new();
    }
    if let Err(error) = std::fs::write(dir.join(format!("{digest}.png")), data) {
        logging::warn(
            "skins",
            &format!("Could not keep the skin in history: {error}"),
        );
        return String::new();
    }
    items.insert(
        0,
        json!({
            "hash": digest,
            "variant": if variant == "slim" { "slim" } else { "classic" },
            "source": source,
            "added": SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0),
        }),
    );
    if items.len() > SKIN_HISTORY_LIMIT {
        for extra in items.drain(SKIN_HISTORY_LIMIT..) {
            let hash = util::str_of(extra.get("hash"));
            let _ = std::fs::remove_file(dir.join(format!("{hash}.png")));
        }
    }
    history_write(&items);
    digest
}

fn history_seed(state: &Arc<AppState>) {
    if history_index_path().exists() {
        return;
    }
    let accounts: Vec<Value> = {
        let core = state.core.lock().unwrap();
        core.accounts.clone()
    };
    for account in accounts {
        let id = util::str_of(account.get("id"));
        let path = skin_path_for(&id);
        let Ok(data) = std::fs::read(&path) else {
            continue;
        };
        let mut variant = util::str_of(account.get("skin_variant"));
        if variant.is_empty() {
            variant = "classic".into();
        }
        history_add(&data, &variant, &util::str_of(account.get("name")));
    }
    let items = history_index();
    history_write(&items);
}

fn skin_history(state: &Arc<AppState>, account_id: &str) -> Value {
    let Some(account) = skin_account(state, account_id) else {
        return json!({
            "ok": false,
            "items": [],
            "error": "Add an account in Settings first.",
        });
    };
    history_seed(state);
    let id = util::str_of(account.get("id"));
    let path = skin_path_for(&id);
    let current_hash = if path.is_file() {
        std::fs::read(&path)
            .map(|data| sha256_prefix(&data))
            .unwrap_or_default()
    } else {
        String::new()
    };
    let dir = history_dir();
    let mut items = Vec::new();
    let mut missing = false;
    for entry in history_index() {
        let hash = util::str_of(entry.get("hash"));
        let data = match std::fs::read(dir.join(format!("{hash}.png"))) {
            Ok(data) => data,
            Err(_) => {
                missing = true;
                continue;
            }
        };
        items.push(json!({
            "hash": hash,
            "variant": util::str_of(entry.get("variant")),
            "source": util::str_of(entry.get("source")),
            "added": entry.get("added").cloned().unwrap_or(json!(0)),
            "active": hash == current_hash,
            "skin": data_url(&data),
        }));
    }
    if missing {
        let cleaned: Vec<Value> = items
            .iter()
            .map(|item| {
                json!({
                    "hash": util::str_of(item.get("hash")),
                    "variant": util::str_of(item.get("variant")),
                    "source": util::str_of(item.get("source")),
                    "added": item.get("added").cloned().unwrap_or(json!(0)),
                })
            })
            .collect();
        history_write(&cleaned);
    }
    json!({"ok": true, "items": items, "limit": SKIN_HISTORY_LIMIT})
}

fn history_use(state: &Arc<AppState>, digest: &str, account_id: &str) -> Value {
    let Some(account) = skin_account(state, account_id) else {
        return json!({"ok": false, "error": "Add an account in Settings first."});
    };
    if util::str_of(account.get("type")) != "microsoft" {
        return json!({
            "ok": false,
            "error": "Skins can only be applied to a Microsoft account.",
        });
    }
    let digest = digest.trim().to_lowercase();
    if !valid_hash(&digest) {
        return json!({"ok": false, "error": "That skin is not in the history."});
    }
    let path = history_dir().join(format!("{digest}.png"));
    let data = match std::fs::read(&path) {
        Ok(data) => data,
        Err(_) => {
            return json!({"ok": false, "error": "That skin is no longer in the history."});
        }
    };
    if !valid_skin_dimensions(&data) {
        return json!({
            "ok": false,
            "error": "The saved skin file is not a Minecraft skin.",
        });
    }
    let id = util::str_of(account.get("id"));
    if let Err(error) = save_skin(&id, &data) {
        return json!({"ok": false, "error": format!("Could not save the skin: {error}")});
    }
    let entry = history_index()
        .into_iter()
        .find(|item| util::str_of(item.get("hash")) == digest);
    if let Some(entry) = entry {
        let variant = util::str_of(entry.get("variant"));
        {
            let mut core = state.core.lock().unwrap();
            if let Some(index) = core
                .accounts
                .iter()
                .position(|item| util::str_of(item.get("id")) == id)
            {
                if let Value::Object(map) = &mut core.accounts[index] {
                    map.insert("skin_variant".into(), json!(variant));
                }
            }
            core.save();
        }
    }
    logging::info(
        "skins",
        &format!(
            "Skin restored from history for account {}",
            util::str_of(account.get("name"))
        ),
    );
    skin_payload(state, &id)
}

fn history_clear() -> Value {
    let dir = history_dir();
    match std::fs::read_dir(&dir) {
        Ok(entries) => {
            for entry in entries.flatten() {
                let path = entry.path();
                let is_png = path
                    .extension()
                    .map(|ext| ext.to_string_lossy().eq_ignore_ascii_case("png"))
                    .unwrap_or(false);
                if !is_png {
                    continue;
                }
                if let Err(error) = std::fs::remove_file(&path) {
                    return json!({
                        "ok": false,
                        "error": format!("Could not clear the skin history: {error}"),
                    });
                }
            }
        }
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
            return json!({
                "ok": false,
                "error": format!("Could not clear the skin history: {error}"),
            });
        }
        Err(_) => {}
    }
    history_write(&[]);
    logging::info("skins", "Skin history cleared");
    json!({"ok": true, "items": []})
}

fn save_skin(account_id: &str, data: &[u8]) -> std::io::Result<PathBuf> {
    let dir = config::skins_dir();
    std::fs::create_dir_all(&dir)?;
    let path = dir.join(format!("{account_id}.png"));
    std::fs::write(&path, data)?;
    Ok(path)
}

fn skin_pick(state: &Arc<AppState>, account_id: &str) -> Value {
    let Some(account) = skin_account(state, account_id) else {
        return json!({"ok": false, "error": "Add an account in Settings first."});
    };
    if util::str_of(account.get("type")) != "microsoft" {
        return json!({
            "ok": false,
            "error": "Sign in with a Microsoft account to change the skin.",
        });
    }
    let picked = match dialog::pick_file(
        "Select a Minecraft skin",
        &[("Minecraft skin", "*.png"), ("All files", "*.*")],
        "png",
    ) {
        Ok(picked) => picked,
        Err(error) => {
            return json!({
                "ok": false,
                "error": format!("Could not open the file picker: {error}"),
            });
        }
    };
    if picked.is_empty() {
        return json!({"ok": false, "cancelled": true});
    }
    let data = match std::fs::read(&picked) {
        Ok(data) => data,
        Err(error) => {
            return json!({
                "ok": false,
                "error": format!("Could not read the image: {error}"),
            });
        }
    };
    if !valid_skin_dimensions(&data) {
        return json!({
            "ok": false,
            "error": "A Minecraft skin must be a 64×64 or 64×32 PNG.",
        });
    }
    let id = util::str_of(account.get("id"));
    if let Err(error) = save_skin(&id, &data) {
        return json!({"ok": false, "error": format!("Could not save the skin: {error}")});
    }
    let mut variant = util::str_of(account.get("skin_variant"));
    if variant.is_empty() {
        variant = "classic".into();
    }
    history_add(&data, &variant, &util::str_of(account.get("name")));
    logging::info(
        "skins",
        &format!(
            "Skin selected for account {}",
            util::str_of(account.get("name"))
        ),
    );
    skin_payload(state, &id)
}

fn skin_set_image(state: &Arc<AppState>, data_url_arg: &str, account_id: &str, variant: &str) -> Value {
    let Some(account) = skin_account(state, account_id) else {
        return json!({"ok": false, "error": "Add an account in Settings first."});
    };
    if util::str_of(account.get("type")) != "microsoft" {
        return json!({
            "ok": false,
            "error": "Sign in with a Microsoft account to change the skin.",
        });
    }
    let payload = data_url_arg
        .strip_prefix("data:image/png;base64,")
        .filter(|text| !text.is_empty());
    let Some(payload) = payload else {
        return json!({"ok": false, "error": "That skin is not a PNG image."});
    };
    let data = match base64::engine::general_purpose::STANDARD.decode(payload.as_bytes()) {
        Ok(data) => data,
        Err(_) => {
            return json!({"ok": false, "error": "That skin is not a PNG image."});
        }
    };
    if !valid_skin_dimensions(&data) {
        return json!({
            "ok": false,
            "error": "A Minecraft skin must be a 64×64 or 64×32 PNG.",
        });
    }
    let id = util::str_of(account.get("id"));
    if let Err(error) = save_skin(&id, &data) {
        return json!({"ok": false, "error": format!("Could not save the skin: {error}")});
    }
    let model = if variant.to_lowercase() == "slim" {
        "slim".to_string()
    } else {
        let current = util::str_of(account.get("skin_variant"));
        if current.is_empty() {
            "classic".to_string()
        } else {
            current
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
                map.insert("skin_variant".into(), json!(model));
            }
        }
        core.save();
    }
    history_add(&data, &model, "Standard");
    logging::info(
        "skins",
        &format!(
            "Standard skin chosen for account {}",
            util::str_of(account.get("name"))
        ),
    );
    skin_payload(state, &id)
}

fn skin_variant(state: &Arc<AppState>, variant: &str, account_id: &str) -> Value {
    let variant = if variant.to_lowercase() == "slim" {
        "slim"
    } else {
        "classic"
    };
    let id = {
        let mut core = state.core.lock().unwrap();
        let account = if let Some(account) = core.account_by_id(account_id) {
            Some(account.clone())
        } else {
            core.active_account().cloned()
        };
        let Some(account) = account else {
            return json!({"ok": false, "error": "Add an account in Settings first."});
        };
        let id = util::str_of(account.get("id"));
        if let Some(index) = core
            .accounts
            .iter()
            .position(|item| util::str_of(item.get("id")) == id)
        {
            if let Value::Object(map) = &mut core.accounts[index] {
                map.insert("skin_variant".into(), json!(variant));
            }
        }
        core.save();
        id
    };
    skin_payload(state, &id)
}

fn skin_apply(state: &Arc<AppState>, account_id: &str) -> Value {
    let Some(account) = skin_account(state, account_id) else {
        return json!({"ok": false, "error": "Add an account in Settings first."});
    };
    let id = util::str_of(account.get("id"));
    let path = skin_path_for(&id);
    let data = if path.is_file() {
        match std::fs::read(&path) {
            Ok(data) => data,
            Err(error) => {
                return json!({
                    "ok": false,
                    "error": format!("Could not read the skin file: {error}"),
                });
            }
        }
    } else {
        default_skin_png().to_vec()
    };
    let mut variant = util::str_of(account.get("skin_variant"));
    if variant.is_empty() {
        variant = "classic".into();
    }
    if variant != "slim" {
        variant = "classic".into();
    }
    if util::str_of(account.get("type")) != "microsoft" {
        return json!({
            "ok": false,
            "error": "Sign in with a Microsoft account to change the in-game skin.",
        });
    }
    let refresh = ms_refresh(state, &account);
    if refresh.token.is_empty() {
        return json!({"ok": false, "error": refresh.message});
    }
    if let Err(error) = upload_skin(MC_SKIN_URL, &refresh.token, &variant, &data) {
        logging::warn("skins", &format!("Skin upload failed: {error}"));
        return json!({"ok": false, "error": format!("Skin upload failed: {error}")});
    }
    let name = util::str_of(account.get("name"));
    logging::info("skins", &format!("Skin applied for account {name}"));
    json!({"ok": true, "message": format!("Skin applied to {name}.")})
}

// ------------------------------------------------------------- capes

fn unique_hex() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let seq = COUNTER.fetch_add(1, Ordering::SeqCst);
    format!("{:x}{:x}{:x}", std::process::id(), nanos, seq)
}

fn upload_skin(url: &str, token: &str, variant: &str, skin: &[u8]) -> Result<(), String> {
    let boundary = format!("----NexiLauncher{}", unique_hex());
    let mut body = Vec::new();
    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"variant\"\r\n\r\n{variant}\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"skin.png\"\r\nContent-Type: image/png\r\n\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(skin);
    body.extend_from_slice(b"\r\n");
    body.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());

    let mut builder = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(60))
        .user_agent(config::USER_AGENT);
    let proxy = crate::net::proxy_url();
    if !proxy.is_empty() {
        if let Ok(parsed) = ureq::Proxy::new(&proxy) {
            builder = builder.proxy(parsed);
        }
    }
    let agent = builder.build();
    let request = agent
        .post(url)
        .set("Authorization", &format!("Bearer {token}"))
        .set(
            "Content-Type",
            &format!("multipart/form-data; boundary={boundary}"),
        );
    match request.send_bytes(&body) {
        Ok(response) => {
            let _ = response.into_string();
            Ok(())
        }
        Err(ureq::Error::Status(code, response)) => {
            let raw = response.into_string().unwrap_or_default();
            let trimmed = raw.trim();
            let message = match serde_json::from_str::<Value>(trimmed) {
                Ok(Value::Object(map)) => {
                    let mut selected = String::new();
                    for key in ["errorMessage", "message", "error_description", "error"] {
                        let value = util::str_of(map.get(key));
                        if !value.is_empty() {
                            selected = value;
                            break;
                        }
                    }
                    if selected.is_empty() {
                        trimmed.to_string()
                    } else {
                        selected
                    }
                }
                _ => trimmed.to_string(),
            };
            if message.is_empty() {
                Err(format!("HTTP {code}"))
            } else {
                Err(message)
            }
        }
        Err(error) => Err(error.to_string()),
    }
}

struct ParsedUrl {
    scheme: String,
    host: String,
    authority: String,
    has_credentials: bool,
}

fn parse_url(raw: &str) -> Option<ParsedUrl> {
    let (scheme, rest) = raw.split_once("://")?;
    let scheme = scheme.to_ascii_lowercase();
    let end = rest
        .find(|ch| ch == '/' || ch == '?' || ch == '#')
        .unwrap_or(rest.len());
    let authority = &rest[..end];
    let has_credentials = authority.contains('@');
    let host_port = authority
        .rsplit_once('@')
        .map(|(_, host)| host)
        .unwrap_or(authority);
    let host = if host_port.starts_with('[') {
        host_port
            .find(']')
            .map(|index| &host_port[1..index])
            .unwrap_or("")
    } else {
        host_port.split(':').next().unwrap_or("")
    };
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    Some(ParsedUrl {
        scheme,
        host,
        authority: authority.to_string(),
        has_credentials,
    })
}

fn normalize_cape_url(url: &str) -> String {
    let trimmed = url.trim();
    if let Some(rest) = trimmed.strip_prefix("http://") {
        format!("https://{rest}")
    } else {
        trimmed.to_string()
    }
}

fn cached_cape_texture(url: &str) -> String {
    let url = normalize_cape_url(url);
    cape_cache()
        .lock()
        .unwrap()
        .get(&url)
        .cloned()
        .unwrap_or_default()
}

fn cape_texture(url: &str) -> String {
    let url = normalize_cape_url(url);
    if let Some(cached) = cape_cache().lock().unwrap().get(&url) {
        return cached.clone();
    }
    let Some(parsed) = parse_url(&url) else {
        return String::new();
    };
    if parsed.scheme != "https"
        || parsed.host != CAPE_TEXTURE_HOST
        || parsed.has_credentials
        || parsed.authority.is_empty()
    {
        return String::new();
    }
    let data = match crate::net::http_get(&url, 20) {
        Ok(data) => data,
        Err(error) => {
            logging::warn(
                "skins",
                &format!("Could not download a cape texture: {error}"),
            );
            return String::new();
        }
    };
    if data.len() > CAPE_TEXTURE_MAX_BYTES || skin_dimensions(&data).is_none() {
        return String::new();
    }
    let encoded = data_url(&data);
    cape_cache().lock().unwrap().insert(url, encoded.clone());
    encoded
}

fn minecraft_capes(token: &str) -> Result<Vec<Value>, String> {
    let data = crate::net::http_json_request(
        "GET",
        MC_PROFILE_URL,
        None,
        Some(token),
        60,
        false,
    )?;
    let Some(capes) = data.get("capes").and_then(Value::as_array) else {
        return Ok(Vec::new());
    };
    let mut items = Vec::new();
    for cape in capes {
        let Some(map) = cape.as_object() else {
            continue;
        };
        let cape_id = util::str_of(map.get("id")).trim().to_string();
        let mut url = util::str_of(map.get("url")).trim().to_string();
        if let Some(rest) = url.strip_prefix("http://") {
            url = format!("https://{rest}");
        }
        if cape_id.is_empty() || !url.starts_with("https://") {
            continue;
        }
        items.push(json!({
            "id": cape_id,
            "url": url,
            "alias": util::str_of(map.get("alias")).trim(),
            "state": util::str_of(map.get("state")).trim(),
        }));
    }
    Ok(items)
}

fn minecraft_set_cape(token: &str, cape_id: &str) -> Result<Value, String> {
    let cape_id = cape_id.trim();
    if !cape_id.is_empty() {
        let payload = json!({"capeId": cape_id});
        crate::net::http_json_request(
            "PUT",
            MC_CAPE_URL,
            Some(&payload),
            Some(token),
            60,
            false,
        )
    } else {
        crate::net::http_json_request("DELETE", MC_CAPE_URL, None, Some(token), 60, false)
    }
}

fn skin_capes(state: &Arc<AppState>, account_id: &str) -> Value {
    let Some(account) = skin_account(state, account_id) else {
        return json!({"ok": true, "items": [], "online": false, "active": ""});
    };
    if util::str_of(account.get("type")) != "microsoft"
        || util::str_of(account.get("uuid")).is_empty()
    {
        return json!({"ok": true, "items": [], "online": false, "active": ""});
    }
    if !state.core.lock().unwrap().mojang_skins {
        return json!({
            "ok": false,
            "items": [],
            "online": true,
            "error": "Fetching skins from Mojang is disabled in Settings.",
        });
    }
    let refresh = ms_refresh(state, &account);
    if refresh.token.is_empty() {
        return json!({
            "ok": false,
            "items": [],
            "online": true,
            "error": refresh.message,
        });
    }
    let cache_key = account_cache_key(&account);
    let capes = match minecraft_capes(&refresh.token) {
        Ok(capes) => {
            if let Ok(mut cache) = cape_list_cache().lock() {
                cache.insert(
                    cache_key.clone(),
                    CapeListCache {
                        fetched: Instant::now(),
                        items: capes.clone(),
                    },
                );
            }
            capes
        }
        Err(error) => {
            logging::warn("skins", &format!("Could not read the cape list: {error}"));
            // A recent list is still useful when Mojang rate-limits the
            // profile endpoint: the player can keep switching capes.
            let cached = cape_list_cache()
                .lock()
                .ok()
                .and_then(|cache| cache.get(&cache_key).map(|entry| entry.clone()))
                .filter(|entry| entry.fetched.elapsed() < Duration::from_secs(CAPE_LIST_STALE_SECS))
                .map(|entry| entry.items);
            match cached {
                Some(items) => items,
                None => {
                    let message = cape_error_message(&error)
                        .unwrap_or_else(|| format!("Could not load the capes: {error}"));
                    return json!({
                        "ok": false,
                        "items": [],
                        "online": true,
                        "error": message,
                    });
                }
            }
        }
    };
    let mut items = Vec::new();
    let mut active = String::new();
    for cape in capes {
        let id = util::str_of(cape.get("id"));
        let is_active = util::str_of(cape.get("state")).to_uppercase() == "ACTIVE";
        if is_active {
            active = id.clone();
        }
        let url = util::str_of(cape.get("url"));
        items.push(json!({
            "id": id,
            "alias": util::str_of(cape.get("alias")),
            "active": is_active,
            "url": url,
            "texture": cached_cape_texture(&url),
        }));
    }
    json!({"ok": true, "items": items, "online": true, "active": active})
}

fn skin_cape_texture(state: &Arc<AppState>, url: &str, account_id: &str) -> Value {
    let account = skin_account(state, account_id);
    let Some(account) = account else {
        return json!({
            "ok": false,
            "error": "Sign in with a Microsoft account to see the capes.",
        });
    };
    if util::str_of(account.get("type")) != "microsoft" {
        return json!({
            "ok": false,
            "error": "Sign in with a Microsoft account to see the capes.",
        });
    }
    if !state.core.lock().unwrap().mojang_skins {
        return json!({
            "ok": false,
            "error": "Fetching skins from Mojang is disabled in Settings.",
        });
    }
    let texture = cape_texture(url);
    if texture.is_empty() {
        return json!({"ok": false, "error": "Could not load that cape texture."});
    }
    json!({"ok": true, "texture": texture})
}

fn skin_cape_set(state: &Arc<AppState>, cape_id: &str, account_id: &str) -> Value {
    let Some(account) = skin_account(state, account_id) else {
        return json!({"ok": false, "error": "Add an account in Settings first."});
    };
    if util::str_of(account.get("type")) != "microsoft" {
        return json!({
            "ok": false,
            "error": "Sign in with a Microsoft account to change the cape.",
        });
    }
    if !state.core.lock().unwrap().mojang_skins {
        return json!({
            "ok": false,
            "error": "Fetching skins from Mojang is disabled in Settings.",
        });
    }
    let cape_id = cape_id.trim();
    let refresh = ms_refresh(state, &account);
    if refresh.token.is_empty() {
        return json!({"ok": false, "error": refresh.message});
    }
    let cache_key = account_cache_key(&account);
    // Validate the choice against the list already loaded by the editor
    // instead of fetching `/minecraft/profile` before every switch.
    let cached = cape_list_cache()
        .lock()
        .ok()
        .and_then(|cache| cache.get(&cache_key).map(|entry| entry.items.clone()));
    if !cape_id.is_empty() {
        if let Some(items) = &cached {
            if !items
                .iter()
                .any(|item| util::str_of(item.get("id")) == cape_id)
            {
                return json!({
                    "ok": false,
                    "error": "This account does not own that cape.",
                });
            }
        }
    }
    let outcome: Result<Value, String> = (|| {
        minecraft_set_cape(&refresh.token, cape_id)?;
        Ok(json!({"ok": true}))
    })();
    match outcome {
        Ok(_) => {
            if let Ok(mut cache) = cape_list_cache().lock() {
                if let Some(entry) = cache.get_mut(&cache_key) {
                    for item in entry.items.iter_mut() {
                        if let Some(map) = item.as_object_mut() {
                            let active = util::str_of(map.get("id")) == cape_id && !cape_id.is_empty();
                            map.insert(
                                "state".into(),
                                json!(if active { "ACTIVE" } else { "INACTIVE" }),
                            );
                        }
                    }
                    entry.fetched = Instant::now();
                }
            }
            let label = if cape_id.is_empty() { "hidden" } else { cape_id };
            logging::info(
                "skins",
                &format!(
                    "Cape {label} for account {}",
                    util::str_of(account.get("name"))
                ),
            );
            json!({
                "ok": true,
                "message": if cape_id.is_empty() { "Cape hidden." } else { "Cape updated." },
            })
        }
        Err(error) => {
            logging::warn("skins", &format!("Cape change failed: {error}"));
            let message = cape_error_message(&error)
                .unwrap_or_else(|| format!("Could not change the cape: {error}"));
            json!({"ok": false, "error": message})
        }
    }
}

// ------------------------------------------------- skins handed by the site

fn skin_source_allowed(state: &Arc<AppState>, host: &str) -> bool {
    if host.is_empty() {
        return false;
    }
    let base = {
        let core = state.core.lock().unwrap();
        core.nexi_base_url.clone()
    };
    let Some(site) = parse_url(base.trim()) else {
        return false;
    };
    let site_host = site.host.trim_end_matches('.').to_ascii_lowercase();
    if !site_host.is_empty() && host == site_host {
        return true;
    }
    let local_hosts = ["localhost", "127.0.0.1", "::1"];
    if local_hosts.contains(&host) && local_hosts.contains(&site_host.as_str()) {
        return true;
    }
    false
}

pub(crate) fn skin_from_site(
    state: &Arc<AppState>,
    url: &str,
    variant: &str,
    name: &str,
    account_id: &str,
) -> Value {
    let mut account = skin_account(state, account_id);
    let is_microsoft = account
        .as_ref()
        .map(|item| util::str_of(item.get("type")) == "microsoft")
        .unwrap_or(false);
    if !is_microsoft {
        let fallback = {
            let core = state.core.lock().unwrap();
            core.accounts
                .iter()
                .find(|item| {
                    util::str_of(item.get("type")) == "microsoft"
                        && (!util::str_of(item.get("refresh_token")).is_empty()
                            || !util::str_of(item.get("access_token")).is_empty())
                })
                .cloned()
        };
        account = fallback;
    }
    let Some(account) = account else {
        return json!({
            "ok": false,
            "error": "Sign in with a Microsoft account first — skins from the site are applied to it.",
        });
    };
    let url = url.trim();
    let Some(parsed) = parse_url(url) else {
        return json!({"ok": false, "error": "The skin link from the site is broken."});
    };
    if !matches!(parsed.scheme.as_str(), "http" | "https")
        || parsed.authority.is_empty()
        || parsed.has_credentials
    {
        return json!({"ok": false, "error": "The skin link from the site is broken."});
    }
    if !skin_source_allowed(state, &parsed.host) {
        logging::warn(
            "skins",
            &format!("Rejected a skin handover from {}", parsed.host),
        );
        return json!({
            "ok": false,
            "error": "The skin link does not come from your Nexi site.",
        });
    }
    let data = match crate::net::http_get(url, 20) {
        Ok(data) => data,
        Err(error) => {
            logging::warn(
                "skins",
                &format!("Skin download from the site failed: {error}"),
            );
            return json!({"ok": false, "error": format!("Could not download the skin: {error}")});
        }
    };
    if data.len() > SITE_SKIN_MAX_BYTES {
        return json!({"ok": false, "error": "The skin file is too large."});
    }
    if !valid_skin_dimensions(&data) {
        return json!({"ok": false, "error": "The site sent an invalid skin file."});
    }
    let id = util::str_of(account.get("id"));
    if let Err(error) = save_skin(&id, &data) {
        return json!({"ok": false, "error": format!("Could not save the skin: {error}")});
    }
    let chosen = if variant.to_lowercase() == "slim" {
        "slim"
    } else {
        "classic"
    };
    {
        let mut core = state.core.lock().unwrap();
        if let Some(index) = core
            .accounts
            .iter()
            .position(|item| util::str_of(item.get("id")) == id)
        {
            if let Value::Object(map) = &mut core.accounts[index] {
                map.insert("skin_variant".into(), json!(chosen));
            }
        }
        core.save();
    }
    let trimmed_name = name.trim();
    let mut label: String = trimmed_name.chars().take(40).collect();
    if label.is_empty() {
        label = util::str_of(account.get("name"));
    }
    history_add(&data, chosen, &label);
    let account_name = util::str_of(account.get("name"));
    logging::info(
        "skins",
        &format!("Skin from the site saved for account {account_name}"),
    );
    let mut payload = Map::new();
    payload.insert("ok".into(), json!(true));
    payload.insert("account".into(), json!(id));
    payload.insert("name".into(), json!(label));
    payload.insert("variant".into(), json!(chosen));
    payload.insert(
        "message".into(),
        json!("Skin loaded from the site. Press \"Apply to account\" to use it in game."),
    );
    super::emit(state, "nexi_skin", payload);
    json!({"ok": true, "account": id})
}

pub fn dispatch(
    state: &Arc<AppState>,
    method: &str,
    args: &[Value],
) -> Option<Result<Value, String>> {
    let text = |index: usize| super::arg_str(args, index);
    match method {
        "skin_state" => {
            let value = skin_payload(state, &text(0));
            Some(Ok(value))
        }
        "skin_history" => {
            let value = skin_history(state, &text(0));
            Some(Ok(value))
        }
        "skin_history_use" => {
            let value = history_use(state, &text(0), &text(1));
            Some(Ok(value))
        }
        "skin_history_clear" => {
            let _ = text(0);
            Some(Ok(history_clear()))
        }
        "skin_pick" => {
            let value = skin_pick(state, &text(0));
            Some(Ok(value))
        }
        "skin_set_image" => {
            let value = skin_set_image(state, &text(0), &text(1), &text(2));
            Some(Ok(value))
        }
        "skin_variant" => {
            let value = skin_variant(state, &text(0), &text(1));
            Some(Ok(value))
        }
        "skin_apply" => {
            let value = skin_apply(state, &text(0));
            Some(Ok(value))
        }
        "skin_capes" => {
            let value = skin_capes(state, &text(0));
            Some(Ok(value))
        }
        "skin_cape_texture" => {
            let value = skin_cape_texture(state, &text(0), &text(1));
            Some(Ok(value))
        }
        "skin_cape_set" => {
            let value = skin_cape_set(state, &text(0), &text(1));
            Some(Ok(value))
        }
        "skin_from_site" => {
            let value = skin_from_site(state, &text(0), &text(1), &text(2), &text(3));
            Some(Ok(value))
        }
        _ => None,
    }
}
