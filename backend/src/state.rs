//! Shared launcher state: settings, profiles, accounts and the event queue.
//!
//! This is the Rust counterpart of ``LauncherApi.__init__`` and ``_save`` in
//! ``nexi/api/base.py``. Settings live in ``<data>/settings.json`` (falling
//! back to an old ``settings.json`` next to the exe), account entries in
//! ``<data>/accounts.json``, profiles in ``<data>/instances/<slug>/instance.json``.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

use serde_json::{json, Map, Value};

use crate::config;
use crate::protocol::Bridge;
use crate::util;

pub const THEMES: [&str; 7] = ["mint", "orange", "indigo", "white", "red", "yellow", "custom"];
pub const DESIGNS: [&str; 3] = ["classic", "material", "ore"];
pub const NAV_POSITIONS: [&str; 2] = ["top", "left"];
pub const BUILDS_POSITIONS: [&str; 2] = ["side", "profiles"];
pub const HEADER_POSITIONS: [&str; 2] = ["right", "top"];
pub const PETS: [&str; 1] = ["axi"];
pub const PET_HIDDEN: &str = "none";
pub const SIDE_MIN_WIDTH: i64 = 46;
pub const SIDE_MAX_WIDTH: i64 = 380;
pub const SIDE_DEFAULT_WIDTH: i64 = 232;

pub struct Core {
    pub player: String,
    pub selected_slug: String,
    pub instance_order: Vec<String>,
    pub ram: i64,
    pub default_ram: i64,
    pub default_game_options: Option<Value>,
    pub theme: String,
    pub custom_color: String,
    pub design: String,
    pub color_mode: String,
    pub snow: bool,
    pub hide_brand: bool,
    pub language: String,
    pub nav_position: String,
    pub side_expanded: bool,
    pub side_width: i64,
    pub builds_position: String,
    pub header_position: String,
    pub vcs_folder: String,
    pub instance_template_dir: String,
    pub instance_dirs: Vec<String>,
    pub pet: String,
    pub pet_spot: String,
    pub home_pick: Value,
    pub home_favorites: Vec<String>,
    pub home_hidden: Vec<String>,
    pub onboarded: bool,
    pub legal_accepted: bool,
    pub java_path: String,
    pub background: Value,
    pub background_history: Vec<Value>,
    pub proxy: String,
    pub dns: String,
    pub modrinth_mirror: bool,
    pub mojang_skins: bool,
    pub nexi_base_url: String,
    pub instances: Vec<Value>,
    pub accounts: Vec<Value>,
    pub active_account_id: String,
    pub events: VecDeque<Value>,
    pub busy: String,
    pub launching: bool,
}

pub struct LogTail {
    pub game_log_path: Option<PathBuf>,
    pub game_log_pos: u64,
    pub log_path: Option<PathBuf>,
    pub log_pos: u64,
}

pub struct AppState {
    pub core: Mutex<Core>,
    pub bridge: Arc<Bridge>,
    pub window_open: Mutex<bool>,
    pub logs: Mutex<LogTail>,
    /// Cancellation flag of the task currently running in the background.
    pub cancel: Mutex<Option<Arc<AtomicBool>>>,
}

fn saved(settings: &Value, key: &str) -> Option<Value> {
    settings.get(key).cloned()
}

/// Read ``settings.json`` from the data folder, falling back to the legacy
/// copy next to the exe (merged per key as Python does).
fn load_settings() -> Value {
    let mut merged = Map::new();
    for path in [
        config::app_dir().join("settings.json"),
        config::settings_path(),
    ] {
        if let Some(Value::Object(map)) = util::read_json(&path) {
            for (key, value) in map {
                merged.insert(key, value);
            }
        }
    }
    Value::Object(merged)
}

fn int_or(value: Option<Value>, default: i64) -> i64 {
    util::value_as_i64(value.as_ref()).unwrap_or(default)
}

/// Clean the Home selection: chosen build plus an optional world/server.
pub fn normalize_home_pick(value: Option<Value>) -> Value {
    let Some(Value::Object(map)) = value else {
        return json!({});
    };
    let slug = util::str_of(map.get("slug")).trim().to_string();
    if slug.is_empty() {
        return json!({});
    }
    let kind = util::str_of(map.get("kind")).trim().to_lowercase();
    let wanted = if kind == "world" {
        Some(("world", "world"))
    } else if kind == "server" {
        Some(("server", "server"))
    } else {
        None
    };
    if let Some((field, _)) = wanted {
        let target = util::str_of(map.get(field)).trim().to_string();
        if !target.is_empty() {
            let stored_name = util::str_of(map.get("name")).trim().to_string();
            let name = if stored_name.is_empty() {
                target.clone()
            } else {
                stored_name
            };
            let mut pick = Map::new();
            pick.insert("slug".into(), json!(slug));
            pick.insert("kind".into(), json!(field));
            pick.insert(field.into(), json!(target));
            pick.insert("name".into(), json!(name));
            return Value::Object(pick);
        }
    }
    json!({"slug": slug, "kind": ""})
}

/// Clean a list of Home item keys (favorites / hidden cards).
pub fn normalize_home_keys(value: Option<Value>) -> Vec<String> {
    let Some(Value::Array(items)) = value else {
        return Vec::new();
    };
    let mut out: Vec<String> = Vec::new();
    for item in items {
        let text = util::str_of(Some(&item)).trim().to_string();
        if text.is_empty() || text.chars().count() > 400 {
            continue;
        }
        if out.iter().any(|existing| existing.eq_ignore_ascii_case(&text)) {
            continue;
        }
        out.push(text);
        if out.len() >= 500 {
            break;
        }
    }
    out
}

pub fn normalize_defaults(value: Option<&Value>) -> Value {
    let raw = match value {
        Some(Value::Object(map)) => Value::Object(map.clone()),
        _ => json!({}),
    };
    let text = crate::extras::game_options_normalize(&raw.to_string());
    serde_json::from_str(&text).unwrap_or_else(|_| json!({}))
}

pub fn read_accounts() -> (Vec<Value>, String) {
    let Some(Value::Object(data)) = util::read_json(&config::accounts_path()) else {
        return (Vec::new(), String::new());
    };
    let mut accounts = Vec::new();
    if let Some(Value::Array(items)) = data.get("accounts") {
        for item in items {
            let Some(Value::Object(map)) = Some(item) else { continue };
            let kind = map
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_lowercase();
            if kind.is_empty() {
                continue;
            }
            let mut account = Map::new();
            account.insert(
                "id".into(),
                json!(crate::util::str_of(map.get("id"))),
            );
            if crate::util::str_of(map.get("id")).is_empty() {
                account.insert("id".into(), json!(fresh_id()));
            }
            account.insert("type".into(), json!(kind));
            let name = crate::util::str_of(map.get("name"));
            let name: String = name.trim().chars().take(16).collect();
            account.insert(
                "name".into(),
                json!(if name.is_empty() { "Player".into() } else { name }),
            );
            account.insert("uuid".into(), json!(crate::util::str_of(map.get("uuid"))));
            for (key, value) in map {
                if key.starts_with('_') || account.contains_key(key) || key == "skin_variant" {
                    continue;
                }
                if value.is_string() || value.is_number() || value.is_boolean() || value.is_null() {
                    account.insert(key.clone(), value.clone());
                }
            }
            if let Some(variant) = map.get("skin_variant").and_then(Value::as_str) {
                if variant == "classic" || variant == "slim" {
                    account.insert("skin_variant".into(), json!(variant));
                }
            }
            accounts.push(Value::Object(account));
        }
    }
    let mut active = crate::util::str_of(data.get("active_account"));
    let ids: Vec<String> = accounts
        .iter()
        .map(|item| crate::util::str_of(item.get("id")))
        .collect();
    if !ids.contains(&active) {
        active = ids.first().cloned().unwrap_or_default();
    }
    (accounts, active)
}

pub fn fresh_id() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|dur| dur.as_nanos())
        .unwrap_or(0);
    let pid = std::process::id();
    format!("{:x}{:x}", pid, nanos)
}

pub fn read_instance(root: &Path) -> Option<Value> {
    let Value::Object(mut data) = util::read_json(&root.join("instance.json"))? else {
        return None;
    };
    let version = crate::util::str_of(data.get("version"));
    if version.is_empty() {
        return None;
    }
    if crate::util::str_of(data.get("name")).is_empty() {
        let name = root
            .file_name()
            .map(|name| name.to_string_lossy().to_string())
            .unwrap_or_default();
        data.insert("name".into(), json!(name));
    }
    data.insert("_root".into(), json!(root.to_string_lossy()));
    let slug = root
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_default();
    data.insert("_slug".into(), json!(slug));
    Some(Value::Object(data))
}

pub fn list_instances(extra_dirs: &[String]) -> Vec<Value> {
    let mut dirs: Vec<PathBuf> = vec![config::instances_dir()];
    for raw in extra_dirs {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let path = PathBuf::from(trimmed);
        if !path.is_dir() {
            continue;
        }
        let key = path.to_string_lossy().to_lowercase();
        if dirs
            .iter()
            .any(|item| item.to_string_lossy().to_lowercase() == key)
        {
            continue;
        }
        dirs.push(path);
    }
    let mut found: Vec<Value> = Vec::new();
    let mut taken: Vec<String> = Vec::new();
    for dir in dirs {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        let mut items: Vec<Value> = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            if let Some(data) = read_instance(&path) {
                items.push(data);
            }
        }
        items.sort_by_key(|item| crate::util::str_of(item.get("name")).to_lowercase());
        for mut data in items {
            let base = crate::util::str_of(data.get("_slug"));
            let mut slug = base.clone();
            let mut suffix = 2;
            while taken.iter().any(|item| item.eq_ignore_ascii_case(&slug)) {
                slug = format!("{base}-{suffix}");
                suffix += 1;
            }
            if slug != base {
                if let Some(map) = data.as_object_mut() {
                    map.insert("_slug".into(), json!(slug));
                }
            }
            taken.push(slug);
            found.push(data);
        }
    }
    found
}

pub fn write_instance(root: &Path, data: &Value) {
    if let Value::Object(map) = data {
        let mut payload = Map::new();
        for (key, value) in map {
            if !key.starts_with('_') {
                payload.insert(key.clone(), value.clone());
            }
        }
        let _ = util::write_json(&root.join("instance.json"), &Value::Object(payload));
    }
}

impl Core {
    pub fn load() -> Self {
        let settings = load_settings();
        let selected_slug = crate::util::str_of(saved(&settings, "instance").as_ref());
        let instance_order = match saved(&settings, "instance_order") {
            Some(Value::Array(items)) => items
                .iter()
                .map(|item| crate::util::str_of(Some(item)))
                .filter(|item| !item.is_empty())
                .collect(),
            _ => Vec::new(),
        };
        let player = {
            let value = crate::util::str_of(saved(&settings, "player").as_ref());
            if value.is_empty() { "Player".into() } else { value }
        };
        let ram = int_or(saved(&settings, "ram"), 2).clamp(config::RAM_MIN, config::RAM_MAX);
        let default_ram = int_or(saved(&settings, "default_ram"), 2)
            .clamp(config::RAM_MIN, config::RAM_MAX);
        let default_game_options = match saved(&settings, "default_game_options") {
            Some(Value::Object(map)) => Some(normalize_defaults(Some(&Value::Object(map)))),
            _ => None,
        };
        let theme = {
            let value = crate::util::str_of(saved(&settings, "theme").as_ref()).trim().to_lowercase();
            if THEMES.contains(&value.as_str()) { value } else { "white".into() }
        };
        let custom_color = {
            let value = crate::util::str_of(saved(&settings, "custom_color").as_ref());
            if value.is_empty() { "#5cd6a4".into() } else { value }
        };
        let design = {
            let value = crate::util::str_of(saved(&settings, "design").as_ref()).trim().to_lowercase();
            if DESIGNS.contains(&value.as_str()) { value } else { "classic".into() }
        };
        let color_mode = {
            let value = crate::util::str_of(saved(&settings, "color_mode").as_ref()).trim().to_lowercase();
            if value == "light" || value == "dark" { value } else { "dark".into() }
        };
        let snow = saved(&settings, "snow").map(|v| util::truthy(Some(&v))).unwrap_or(true);
        let hide_brand = saved(&settings, "hide_brand")
            .map(|v| util::truthy(Some(&v)))
            .unwrap_or(false);
        let language = {
            let value = crate::util::str_of(saved(&settings, "language").as_ref()).trim().to_lowercase();
            if value == "ru" || value == "en" { value } else { "en".into() }
        };
        let nav_position = {
            let value = crate::util::str_of(saved(&settings, "nav_position").as_ref()).trim().to_lowercase();
            if NAV_POSITIONS.contains(&value.as_str()) { value } else { "left".into() }
        };
        let side_expanded = saved(&settings, "side_expanded")
            .map(|v| util::truthy(Some(&v)))
            .unwrap_or(false);
        let side_width = int_or(
            saved(&settings, "side_width"),
            if side_expanded { SIDE_DEFAULT_WIDTH } else { SIDE_MIN_WIDTH },
        )
        .clamp(SIDE_MIN_WIDTH, SIDE_MAX_WIDTH);
        let builds_position = {
            let value = crate::util::str_of(saved(&settings, "builds_position").as_ref()).trim().to_lowercase();
            if BUILDS_POSITIONS.contains(&value.as_str()) { value } else { "side".into() }
        };
        let header_position = {
            let value = crate::util::str_of(saved(&settings, "header_position").as_ref()).trim().to_lowercase();
            if HEADER_POSITIONS.contains(&value.as_str()) { value } else { "right".into() }
        };
        let vcs_folder = crate::util::str_of(saved(&settings, "vcs_folder").as_ref());
        let instance_template_dir =
            crate::util::str_of(saved(&settings, "instance_template_dir").as_ref())
                .trim()
                .to_string();
        let instance_dirs = match saved(&settings, "instance_dirs") {
            Some(Value::Array(items)) => items
                .iter()
                .map(|item| crate::util::str_of(Some(item)).trim().to_string())
                .filter(|item| !item.is_empty())
                .collect(),
            _ => Vec::new(),
        };
        let nexi_base_url = {
            let stored = saved(&settings, "nexi");
            let raw = stored
                .as_ref()
                .and_then(|value| value.get("base_url"))
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_default();
            let mut url = if raw.is_empty() {
                config::NEXI_BASE_URL_DEFAULT.to_string()
            } else {
                raw
            };
            url = url.trim().trim_end_matches('/').to_string();
            if config::NEXI_BASE_URL_LEGACY.contains(&url.as_str()) {
                url = config::NEXI_BASE_URL_DEFAULT.to_string();
            }
            url
        };
        let pet = {
            let value = crate::util::str_of(saved(&settings, "pet").as_ref()).trim().to_lowercase();
            if PETS.contains(&value.as_str()) || value == PET_HIDDEN { value } else { "axi".into() }
        };
        // Axi always sits at the bottom edge of the main panel.
        let pet_spot = "main".to_string();
        // The build, world or server picked on Home; restored on next launch.
        let home_pick = normalize_home_pick(saved(&settings, "home_pick"));
        let home_favorites = normalize_home_keys(saved(&settings, "home_favorites"));
        let home_hidden = normalize_home_keys(saved(&settings, "home_hidden"));
        let onboarded = saved(&settings, "onboarded").map(|v| util::truthy(Some(&v))).unwrap_or(false);
        let legal_accepted = saved(&settings, "legal_accepted")
            .map(|v| util::truthy(Some(&v)))
            .unwrap_or(false);
        let java_path = crate::util::str_of(saved(&settings, "java").as_ref());
        let background = match saved(&settings, "background") {
            Some(value @ Value::Object(_)) => value,
            _ => json!({}),
        };
        let background_history = match saved(&settings, "background_history") {
            Some(Value::Array(items)) => items,
            _ => Vec::new(),
        };
        let proxy = match saved(&settings, "proxy") {
            Some(value) => crate::netops::normalize_proxy(&crate::util::str_of(Some(&value)))
                .unwrap_or_default(),
            None => String::new(),
        };
        let dns = match saved(&settings, "dns") {
            Some(value) => {
                let raw = crate::util::str_of(Some(&value));
                if raw.trim().is_empty() {
                    String::new()
                } else {
                    match crate::netops::parse_dns_servers(&raw) {
                        Ok(list) => {
                            if list.is_empty() { String::new() } else { raw.trim().to_string() }
                        }
                        Err(_) => String::new(),
                    }
                }
            }
            None => String::new(),
        };
        let modrinth_mirror = saved(&settings, "modrinth_mirror")
            .map(|v| util::truthy(Some(&v)))
            .unwrap_or(false);
        // When off, the launcher does not fetch skins from Mojang: no cape
        // list, no cape textures and no avatar heads built from Mojang skins.
        let mojang_skins = saved(&settings, "mojang_skins")
            .map(|v| util::truthy(Some(&v)))
            .unwrap_or(true);
        let (accounts, active_account_id) = read_accounts();
        let mut core = Core {
            player,
            selected_slug,
            instance_order,
            ram,
            default_ram,
            default_game_options,
            theme,
            custom_color,
            design,
            color_mode,
            snow,
            hide_brand,
            language,
            nav_position,
            side_expanded,
            side_width,
            builds_position,
            header_position,
            vcs_folder,
            instance_template_dir,
            instance_dirs,
            pet,
            pet_spot,
            home_pick,
            home_favorites,
            home_hidden,
            onboarded,
            legal_accepted,
            java_path,
            background,
            background_history,
            proxy,
            dns,
            modrinth_mirror,
            mojang_skins,
            nexi_base_url,
            instances: Vec::new(),
            accounts,
            active_account_id,
            events: VecDeque::new(),
            busy: String::new(),
            launching: false,
        };
        core.refresh_instances(Some(core.selected_slug.clone()));
        core
    }

    pub fn active_instance_index(&self) -> Option<usize> {
        self.instances
            .iter()
            .position(|item| util::str_of(item.get("_slug")) == self.selected_slug)
    }

    pub fn refresh_instances(&mut self, select: Option<String>) {
        let mut previous = match select {
            Some(slug) => slug,
            None => self.selected_slug.clone(),
        };
        self.instances = list_instances(&self.instance_dirs);
        let order = self.instance_order.clone();
        self.instances.sort_by(|left, right| {
            let l_slug = util::str_of(left.get("_slug"));
            let r_slug = util::str_of(right.get("_slug"));
            let l_rank = order
                .iter()
                .position(|item| item == &l_slug)
                .unwrap_or(order.len());
            let r_rank = order
                .iter()
                .position(|item| item == &r_slug)
                .unwrap_or(order.len());
            l_rank
                .cmp(&r_rank)
                .then_with(|| {
                    util::str_of(left.get("name"))
                        .to_lowercase()
                        .cmp(&util::str_of(right.get("name")).to_lowercase())
                })
        });
        let known = self
            .instances
            .iter()
            .any(|item| util::str_of(item.get("_slug")) == previous);
        if !known {
            previous = self
                .instances
                .first()
                .map(|item| util::str_of(item.get("_slug")))
                .unwrap_or_default();
        }
        self.selected_slug = previous;
    }

    pub fn push_event(&mut self, event: Value) {
        if self.events.len() < 4000 {
            self.events.push_back(event);
        }
    }

    pub fn account_by_id(&self, account_id: &str) -> Option<&Value> {
        self.accounts
            .iter()
            .find(|item| util::str_of(item.get("id")) == account_id)
    }

    pub fn active_account(&self) -> Option<&Value> {
        self.account_by_id(&self.active_account_id)
    }

    pub fn account_public(&self, account: &Value) -> Value {
        let kind = util::str_of(account.get("type"));
        let id = util::str_of(account.get("id"));
        let label = match kind.as_str() {
            "microsoft" => "Microsoft".to_string(),
            "nexi" => "Nexi".to_string(),
            other => crate::api::plugins::account_label(other),
        };
        let signed_in = kind == "offline"
            || !util::str_of(account.get("token")).is_empty()
            || !util::str_of(account.get("refresh_token")).is_empty()
            || !util::str_of(account.get("access_token")).is_empty();
        let mut public = json!({
            "id": id,
            "type": kind,
            "name": util::str_of(account.get("name")),
            "uuid": util::str_of(account.get("uuid")),
            "label": label,
            "active": id == self.active_account_id,
            "signed_in": signed_in,
        });
        if kind == "nexi" {
            let handle_name = {
                let username = util::str_of(account.get("username"));
                if !username.is_empty() {
                    username
                } else {
                    let nexi_id = util::str_of(account.get("nexi_id"));
                    if !nexi_id.is_empty() {
                        nexi_id
                    } else {
                        util::str_of(account.get("account_name"))
                    }
                }
            };
            let handle = if handle_name.is_empty() {
                String::new()
            } else {
                format!("@{handle_name}")
            };
            public["nexi_id"] = json!(util::str_of(account.get("nexi_id")));
            public["handle"] = json!(handle);
            public["mc"] = account.get("mc").cloned().unwrap_or_else(|| json!({}));
        }
        public
    }

    /// Persist preferences to ``settings.json`` and accounts to ``accounts.json``.
    pub fn save(&self) {
        let mut data = Map::new();
        data.insert("player".into(), json!(self.player));
        data.insert("ram".into(), json!(self.ram));
        data.insert("default_ram".into(), json!(self.default_ram));
        data.insert("theme".into(), json!(self.theme));
        data.insert("custom_color".into(), json!(self.custom_color));
        data.insert("design".into(), json!(self.design));
        data.insert("color_mode".into(), json!(self.color_mode));
        data.insert("snow".into(), json!(self.snow));
        data.insert("hide_brand".into(), json!(self.hide_brand));
        data.insert("language".into(), json!(self.language));
        data.insert("nav_position".into(), json!(self.nav_position));
        data.insert("side_expanded".into(), json!(self.side_expanded));
        data.insert("side_width".into(), json!(self.side_width));
        data.insert("builds_position".into(), json!(self.builds_position));
        data.insert("header_position".into(), json!(self.header_position));
        data.insert("vcs_folder".into(), json!(self.vcs_folder));
        data.insert(
            "instance_template_dir".into(),
            json!(self.instance_template_dir),
        );
        data.insert("instance_dirs".into(), json!(self.instance_dirs));
        data.insert("pet".into(), json!(self.pet));
        data.insert("pet_spot".into(), json!(self.pet_spot));
        data.insert("home_pick".into(), self.home_pick.clone());
        data.insert("home_favorites".into(), json!(self.home_favorites));
        data.insert("home_hidden".into(), json!(self.home_hidden));
        data.insert("onboarded".into(), json!(self.onboarded));
        data.insert("legal_accepted".into(), json!(self.legal_accepted));
        data.insert("java".into(), json!(self.java_path));
        data.insert("instance".into(), json!(self.selected_slug));
        data.insert("instance_order".into(), json!(self.instance_order));
        data.insert("background".into(), self.background.clone());
        data.insert("background_history".into(), json!(self.background_history));
        data.insert("proxy".into(), json!(self.proxy));
        data.insert("dns".into(), json!(self.dns));
        data.insert("modrinth_mirror".into(), json!(self.modrinth_mirror));
        data.insert("mojang_skins".into(), json!(self.mojang_skins));
        data.insert("nexi".into(), json!({"base_url": self.nexi_base_url}));
        if let Some(options) = &self.default_game_options {
            if options.is_object() {
                data.insert(
                    "default_game_options".into(),
                    normalize_defaults(Some(options)),
                );
            }
        }
        let _ = util::write_json(&config::settings_path(), &Value::Object(data));

        let accounts: Vec<Value> = self
            .accounts
            .iter()
            .map(|account| {
                let mut copy = account.clone();
                if let Value::Object(map) = &mut copy {
                    map.retain(|key, _| !key.starts_with('_'));
                }
                copy
            })
            .collect();
        let store = json!({"accounts": accounts, "active_account": self.active_account_id});
        let _ = util::write_json(&config::accounts_path(), &store);
    }
}

impl AppState {
    pub fn new() -> Arc<Self> {
        let bridge = Bridge::new();
        let core = Core::load();
        crate::net::set_proxy(&core.proxy);
        crate::net::set_dns(&core.dns);
        crate::net::set_modrinth_mirror(core.modrinth_mirror);
        Arc::new(Self {
            core: Mutex::new(core),
            bridge,
            window_open: Mutex::new(true),
            logs: Mutex::new(LogTail {
                game_log_path: None,
                game_log_pos: 0,
                log_path: None,
                log_pos: 0,
            }),
            cancel: Mutex::new(None),
        })
    }

    pub fn program_dir(&self) -> PathBuf {
        config::root_dir()
    }
}
