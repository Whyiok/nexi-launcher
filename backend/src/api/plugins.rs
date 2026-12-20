//! Plugin management endpoints (port of ``PluginsApi`` + the manifest and
//! state parts of ``nexi/plugins.py``).
//!
//! The Rust backend discovers manifests, enables, deletes and serves page
//! scripts. Python plugin modules still run as Python: they are hosted by the
//! ``backend/plugin_host.py`` child process (see ``crate::plugin_host``), which
//! talks back to this module for state, events, accounts and regular bridge
//! methods.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};

use serde_json::{json, Map, Value};

use crate::config;
use crate::plugin_host::{self, HostPaths};
use crate::plugins as native;
use crate::state::AppState;
use crate::util;

const API_VERSION: i64 = 1;
const SCRIPT_MAX_BYTES: u64 = 2 * 1024 * 1024;

struct Manager {
    root: PathBuf,
    builtin_root: PathBuf,
    optional_root: PathBuf,
    state_path: PathBuf,
    avatars_root: PathBuf,
    manifests: BTreeMap<String, Value>,
    errors: HashMap<String, String>,
    disabled: Option<BTreeSet<String>>,
    /// Actions registered by Python plugin modules: id -> {name: description}.
    actions: HashMap<String, Value>,
    /// Account type labels registered by plugins: kind -> label.
    account_types: HashMap<String, String>,
}

impl Manager {
    fn new() -> Self {
        let data = config::data_dir();
        let root = env_path("NEXI_PLUGINS_DIR").unwrap_or_else(|| data.join("plugins"));
        let builtin_root =
            env_path("NEXI_BUILTIN_PLUGINS_DIR").unwrap_or_else(config::builtin_plugins_dir);
        let optional_root =
            env_path("NEXI_OPTIONAL_PLUGINS_DIR").unwrap_or_else(config::optional_plugins_dir);
        Self {
            root,
            builtin_root,
            optional_root,
            state_path: data.join("plugins.json"),
            avatars_root: data.join("plugin-avatars"),
            manifests: BTreeMap::new(),
            errors: HashMap::new(),
            disabled: None,
            actions: HashMap::new(),
            account_types: HashMap::new(),
        }
    }

    fn paths(&self) -> HostPaths {
        HostPaths {
            root: self.root.clone(),
            builtin_root: self.builtin_root.clone(),
            optional_root: self.optional_root.clone(),
            state_path: self.state_path.clone(),
            avatars_root: self.avatars_root.clone(),
        }
    }

    fn ensure_dir(&self) {
        if let Err(error) = std::fs::create_dir_all(&self.root) {
            crate::logging::warn(
                "plugins",
                &format!("could not create {}: {error}", self.root.display()),
            );
        }
    }

    fn disabled_ids(&mut self) -> BTreeSet<String> {
        if let Some(cached) = &self.disabled {
            return cached.clone();
        }
        let text = native::disabled_ids(&self.state_path.to_string_lossy());
        let found: BTreeSet<String> = serde_json::from_str::<Vec<String>>(&text)
            .map(|items| items.into_iter().collect())
            .unwrap_or_default();
        self.disabled = Some(found.clone());
        found
    }

    fn write_disabled(&mut self, disabled: BTreeSet<String>) {
        self.disabled = Some(disabled.clone());
        let items: Vec<String> = disabled.into_iter().collect();
        let encoded = Value::Array(items.into_iter().map(Value::String).collect()).to_string();
        native::write_disabled(&self.state_path.to_string_lossy(), &encoded);
    }

    fn discover(&mut self) {
        let text = native::discover(
            &self.root.to_string_lossy(),
            &self.builtin_root.to_string_lossy(),
            &self.optional_root.to_string_lossy(),
            &self.state_path.to_string_lossy(),
        );
        self.disabled = None;
        let mut found = BTreeMap::new();
        if let Ok(Value::Array(items)) = serde_json::from_str::<Value>(&text) {
            for manifest in items {
                if manifest.is_object() {
                    let ident = manifest
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let folder = manifest
                        .get("folder")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let key = if ident.is_empty() {
                        format!("?{folder}")
                    } else {
                        ident.to_string()
                    };
                    found.insert(key, manifest);
                }
            }
        }
        self.manifests = found;
    }

    fn ensure_discovered(&mut self) {
        if self.manifests.is_empty() {
            self.discover();
        }
    }

    fn folder_for(&self, manifest: &Value) -> Option<PathBuf> {
        manifest
            .get("_folder")
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty())
            .map(PathBuf::from)
    }

    fn apply_snapshot(&mut self, snapshot: &Value) {
        if let Some(map) = snapshot.get("actions").and_then(Value::as_object) {
            self.actions = map
                .iter()
                .map(|(ident, table)| (ident.clone(), table.clone()))
                .collect();
        }
        if let Some(map) = snapshot.get("errors").and_then(Value::as_object) {
            self.errors = map
                .iter()
                .filter_map(|(ident, text)| {
                    text.as_str()
                        .filter(|value| !value.is_empty())
                        .map(|value| (ident.clone(), value.to_string()))
                })
                .collect();
        }
        if let Some(map) = snapshot.get("account_types").and_then(Value::as_object) {
            self.account_types = map
                .iter()
                .filter_map(|(kind, label)| {
                    label
                        .as_str()
                        .filter(|value| !value.is_empty())
                        .map(|value| (kind.clone(), value.to_string()))
                })
                .collect();
        }
    }

    /// Report a host startup failure on every enabled Python plugin.
    fn host_unavailable(&mut self, error: &str) {
        let disabled = self.disabled_ids();
        self.actions.clear();
        self.account_types.clear();
        for (ident, manifest) in &self.manifests {
            if disabled.contains(ident) {
                continue;
            }
            let valid = manifest.get("valid") == Some(&Value::Bool(true));
            let has_python = manifest
                .get("_python")
                .map(Value::is_string)
                .unwrap_or(false);
            if valid && has_python {
                self.errors.insert(
                    ident.clone(),
                    format!("Could not load the plugin: Python plugin host is unavailable ({error})."),
                );
            }
        }
    }

    fn public(&self, manifest: &Value, disabled: &BTreeSet<String>) -> Value {
        let ident = manifest
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let disabled_json =
            Value::Array(disabled.iter().cloned().map(Value::String).collect()).to_string();
        let error = self.errors.get(&ident).map(String::as_str).unwrap_or("");
        let actions = self
            .actions
            .get(&ident)
            .cloned()
            .unwrap_or_else(|| json!({}));
        let encoded = native::public(
            &manifest.to_string(),
            &disabled_json,
            &actions.to_string(),
            error,
        );
        serde_json::from_str::<Value>(&encoded).unwrap_or(Value::Null)
    }

    fn payload(&mut self) -> Value {
        self.ensure_dir();
        self.ensure_discovered();
        let disabled = self.disabled_ids();
        let mut plugins: Vec<Value> = self
            .manifests
            .values()
            .map(|manifest| self.public(manifest, &disabled))
            .filter(|item| item.is_object())
            .collect();
        plugins.sort_by_key(|item| {
            let valid = item.get("valid") == Some(&Value::Bool(true));
            let name = item
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_lowercase();
            let folder = item
                .get("folder")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_lowercase();
            (!valid, name, folder)
        });
        let enabled = plugins
            .iter()
            .filter(|item| item.get("enabled") == Some(&Value::Bool(true)))
            .count();
        let count = plugins.len();
        json!({
            "ok": true,
            "folder": self.root.to_string_lossy(),
            "builtin_folder": self.builtin_root.to_string_lossy(),
            "api": API_VERSION,
            "plugins": plugins,
            "count": count,
            "enabled": enabled,
        })
    }
}

fn env_path(name: &str) -> Option<PathBuf> {
    let value = std::env::var(name).ok()?;
    let trimmed = value.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(PathBuf::from(trimmed))
    }
}

fn manager() -> &'static Mutex<Manager> {
    static MANAGER: OnceLock<Mutex<Manager>> = OnceLock::new();
    MANAGER.get_or_init(|| Mutex::new(Manager::new()))
}

fn plugins_items(payload: &Value) -> Value {
    payload
        .get("plugins")
        .cloned()
        .unwrap_or_else(|| Value::Array(Vec::new()))
}

fn plugin_label(manifest: &Value, ident: &str) -> String {
    let name = manifest
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if name.is_empty() || name.eq_ignore_ascii_case(ident) {
        format!("\"{ident}\"")
    } else {
        format!("\"{name}\" ({ident})")
    }
}

fn action_label(action: &str) -> &str {
    if action.is_empty() {
        "(empty)"
    } else {
        action
    }
}

fn manifest_has_python(manifest: &Value) -> bool {
    manifest
        .get("_python")
        .map(Value::is_string)
        .unwrap_or(false)
}

/// Start (if needed) or refresh the Python host and copy its metadata
/// snapshot into the Rust manager. Never holds the manager lock across RPC.
fn refresh_from_host(state: &Arc<AppState>) -> Result<Value, String> {
    let paths = {
        let mut mgr = manager().lock().unwrap();
        mgr.ensure_discovered();
        mgr.paths()
    };
    let snapshot = plugin_host::ensure_loaded(state, &paths)?;
    let mut mgr = manager().lock().unwrap();
    mgr.apply_snapshot(&snapshot);
    Ok(snapshot)
}

fn host_command(
    state: &Arc<AppState>,
    method: &str,
    args: Vec<Value>,
) -> Result<Value, String> {
    refresh_from_host(state)?;
    let snapshot = plugin_host::request(state, method, args)?;
    if let Some(error) = snapshot
        .get("error")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
    {
        return Err(error.to_string());
    }
    Ok(snapshot)
}

fn plugins_list(state: &Arc<AppState>) -> Value {
    let outcome = refresh_from_host(state);
    let mut mgr = manager().lock().unwrap();
    mgr.ensure_discovered();
    if let Err(error) = outcome {
        mgr.host_unavailable(&error);
    }
    mgr.payload()
}

fn plugins_set_enabled(state: &Arc<AppState>, plugin_id: &str, enabled: bool) -> Value {
    let ident = plugin_id.trim().to_string();
    {
        let mut mgr = manager().lock().unwrap();
        mgr.ensure_discovered();
        let Some(manifest) = mgr.manifests.get(&ident).cloned() else {
            let list = mgr.payload();
            return json!({
                "ok": false,
                "error": "That plugin is not installed.",
                "plugins": plugins_items(&list),
            });
        };
        if enabled && manifest.get("valid") != Some(&Value::Bool(true)) {
            let message = manifest
                .get("error")
                .and_then(Value::as_str)
                .filter(|text| !text.is_empty())
                .unwrap_or("This plugin cannot be enabled.")
                .to_string();
            let list = mgr.payload();
            return json!({
                "ok": false,
                "error": message,
                "plugins": plugins_items(&list),
            });
        }
    }
    let outcome = host_command(
        state,
        "set_enabled",
        vec![json!(ident), json!(enabled)],
    );
    let mut mgr = manager().lock().unwrap();
    match outcome {
        Ok(snapshot) => {
            // The Python host wrote plugins.json; drop the Rust cache.
            mgr.disabled = None;
            let _ = mgr.disabled_ids();
            mgr.apply_snapshot(&snapshot);
        }
        Err(error) => {
            let mut disabled = mgr.disabled_ids();
            if enabled {
                disabled.remove(&ident);
            } else {
                disabled.insert(ident.clone());
            }
            mgr.write_disabled(disabled);
            mgr.errors.remove(&ident);
            if enabled {
                let has_python = mgr
                    .manifests
                    .get(&ident)
                    .map(manifest_has_python)
                    .unwrap_or(false);
                if has_python {
                    mgr.errors.insert(
                        ident.clone(),
                        format!(
                            "Could not load the plugin: Python plugin host is unavailable ({error})."
                        ),
                    );
                }
            }
        }
    }
    let mut data = mgr.payload();
    if let Value::Object(map) = &mut data {
        map.insert("ok".into(), json!(true));
    }
    data
}

fn plugins_reload(state: &Arc<AppState>) -> Value {
    crate::logging::info("plugins", "reload requested");
    let outcome = host_command(state, "refresh", Vec::new());
    let mut mgr = manager().lock().unwrap();
    mgr.disabled = None;
    mgr.manifests.clear();
    mgr.actions.clear();
    mgr.account_types.clear();
    match outcome {
        Ok(snapshot) => {
            mgr.discover();
            mgr.apply_snapshot(&snapshot);
        }
        Err(error) => {
            mgr.discover();
            mgr.host_unavailable(&error);
        }
    }
    mgr.payload()
}

fn plugins_reload_one(state: &Arc<AppState>, plugin_id: &str) -> Value {
    let ident = plugin_id.trim().to_string();
    crate::logging::info("plugins", &format!("reload requested for {ident}"));
    let current = {
        let mut mgr = manager().lock().unwrap();
        mgr.ensure_discovered();
        match mgr.manifests.get(&ident).cloned() {
            Some(manifest) => manifest,
            None => {
                let list = mgr.payload();
                return json!({
                    "ok": false,
                    "error": "That plugin is not installed.",
                    "plugins": plugins_items(&list),
                });
            }
        }
    };
    let outcome = host_command(state, "reload_one", vec![json!(ident)]);
    let mut mgr = manager().lock().unwrap();
    match outcome {
        Ok(snapshot) => {
            mgr.discover();
            mgr.apply_snapshot(&snapshot);
        }
        Err(error) => {
            let builtin = current.get("builtin") == Some(&Value::Bool(true));
            let fallback_folder = current
                .get("folder")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            mgr.manifests.remove(&ident);
            mgr.errors.remove(&ident);
            mgr.actions.remove(&ident);
            let refreshed = mgr.folder_for(&current).and_then(|folder| {
                let text = native::read_manifest_json(&folder.to_string_lossy());
                serde_json::from_str::<Value>(&text)
                    .ok()
                    .filter(|value| value.is_object())
            });
            match refreshed {
                None => {
                    mgr.errors
                        .insert(ident.clone(), "The plugin could not be read.".into());
                }
                Some(mut manifest) => {
                    manifest["builtin"] = json!(builtin);
                    let id = manifest
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let key = if id.is_empty() {
                        format!("?{fallback_folder}")
                    } else {
                        id
                    };
                    let has_python = manifest_has_python(&manifest);
                    let valid = manifest.get("valid") == Some(&Value::Bool(true));
                    mgr.manifests.insert(key.clone(), manifest);
                    if valid && has_python {
                        let disabled = mgr.disabled_ids();
                        if !disabled.contains(&key) {
                            mgr.errors.insert(
                                key,
                                format!(
                                    "Could not load the plugin: Python plugin host is unavailable ({error})."
                                ),
                            );
                        }
                    }
                }
            }
        }
    }
    let mut data = mgr.payload();
    if let Value::Object(map) = &mut data {
        map.insert("ok".into(), json!(true));
    }
    data
}

fn plugins_delete(state: &Arc<AppState>, plugin_id: &str) -> Value {
    let ident = plugin_id.trim().to_string();
    crate::logging::info("plugins", &format!("delete requested for {ident}"));
    let folder = {
        let mut mgr = manager().lock().unwrap();
        mgr.ensure_discovered();
        let Some(manifest) = mgr.manifests.get(&ident).cloned() else {
            return json!({"ok": false, "error": "That plugin is not installed."});
        };
        if manifest.get("builtin") == Some(&Value::Bool(true)) {
            return json!({"ok": false, "error": "Built-in plugins cannot be deleted."});
        }
        mgr.folder_for(&manifest)
    };
    let outcome = host_command(state, "delete", vec![json!(ident)]);
    let mut mgr = manager().lock().unwrap();
    match outcome {
        Ok(snapshot) => {
            mgr.manifests.remove(&ident);
            mgr.errors.remove(&ident);
            mgr.actions.remove(&ident);
            mgr.disabled = None;
            let _ = mgr.disabled_ids();
            mgr.apply_snapshot(&snapshot);
            native::remove_avatar_files(&mgr.avatars_root.to_string_lossy(), &ident);
        }
        Err(_) => {
            // The Python host may be unavailable (or the plugin had no Python
            // code); remove the folder and state locally.
            mgr.manifests.remove(&ident);
            mgr.errors.remove(&ident);
            mgr.actions.remove(&ident);
            let mut disabled = mgr.disabled_ids();
            if disabled.remove(&ident) {
                mgr.write_disabled(disabled);
            }
            if let Some(folder) = &folder {
                if folder.exists() {
                    if let Err(error) = std::fs::remove_dir_all(folder) {
                        return json!({
                            "ok": false,
                            "error": format!("Could not delete the plugin: {error}"),
                        });
                    }
                }
            }
            native::remove_avatar_files(&mgr.avatars_root.to_string_lossy(), &ident);
        }
    }
    mgr.payload()
}

fn plugins_script(plugin_id: &str) -> Value {
    let ident = plugin_id.trim();
    let mut mgr = manager().lock().unwrap();
    mgr.ensure_discovered();
    let Some(manifest) = mgr.manifests.get(ident).cloned() else {
        return json!({"ok": false, "error": "That plugin is not installed."});
    };
    if manifest.get("valid") != Some(&Value::Bool(true)) {
        let message = manifest
            .get("error")
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty())
            .unwrap_or("This plugin is not valid.")
            .to_string();
        return json!({"ok": false, "error": message});
    }
    let disabled = mgr.disabled_ids();
    if disabled.contains(ident) {
        return json!({"ok": false, "error": "That plugin is disabled."});
    }
    let Some(path) = manifest
        .get("_ui")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
    else {
        return json!({"ok": false, "error": "This plugin has no page script."});
    };
    let encoded = native::read_script(path, SCRIPT_MAX_BYTES);
    let result: Value = serde_json::from_str(&encoded).unwrap_or(Value::Null);
    if result.get("ok") != Some(&Value::Bool(true)) {
        let message = result
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("Could not read the script.");
        return json!({"ok": false, "error": message});
    }
    let source = result.get("js").and_then(Value::as_str).unwrap_or("");
    let public = mgr.public(&manifest, &disabled);
    json!({"ok": true, "js": source, "manifest": public})
}

fn plugins_call(
    state: &Arc<AppState>,
    plugin_id: &str,
    action: &str,
    payload: Value,
) -> Value {
    let ident = plugin_id.trim();
    let action = action.trim();
    let label_action = action_label(action);
    if ident.is_empty() {
        return json!({
            "ok": false,
            "error": format!(
                "Plugin action \"{label_action}\" failed: no plugin id was supplied."
            ),
            "action": action,
        });
    }
    {
        let mut mgr = manager().lock().unwrap();
        mgr.ensure_discovered();
        let Some(manifest) = mgr.manifests.get(ident).cloned() else {
            return json!({
                "ok": false,
                "error": format!(
                    "Plugin \"{ident}\": not installed (action \"{label_action}\")."
                ),
                "plugin": ident,
                "action": action,
            });
        };
        let label = plugin_label(&manifest, ident);
        let disabled = mgr.disabled_ids();
        if disabled.contains(ident) {
            return json!({
                "ok": false,
                "error": format!(
                    "Plugin {label} is disabled (action \"{label_action}\")."
                ),
                "plugin": ident,
                "action": action,
            });
        }
        if let Some(error) = mgr.errors.get(ident).cloned() {
            return json!({
                "ok": false,
                "error": format!("Plugin {label}: {error} (action \"{label_action}\")."),
                "plugin": ident,
                "action": action,
            });
        }
        if !manifest_has_python(&manifest) {
            return json!({
                "ok": false,
                "error": format!(
                    "Plugin {label} does not provide an action named \"{label_action}\"."
                ),
                "plugin": ident,
                "action": action,
            });
        }
    }
    if let Err(error) = refresh_from_host(state) {
        let label = {
            let mut mgr = manager().lock().unwrap();
            mgr.ensure_discovered();
            mgr.manifests
                .get(ident)
                .map(|manifest| plugin_label(manifest, ident))
                .unwrap_or_else(|| format!("\"{ident}\""))
        };
        return json!({
            "ok": false,
            "error": format!(
                "Plugin {label}: action \"{label_action}\" failed: Python plugin host is unavailable ({error})."
            ),
            "plugin": ident,
            "action": action,
        });
    }
    // The fresh snapshot may carry a load error or a changed state.
    {
        let mut mgr = manager().lock().unwrap();
        mgr.ensure_discovered();
        let Some(manifest) = mgr.manifests.get(ident).cloned() else {
            return json!({
                "ok": false,
                "error": format!(
                    "Plugin \"{ident}\": not installed (action \"{label_action}\")."
                ),
                "plugin": ident,
                "action": action,
            });
        };
        let label = plugin_label(&manifest, ident);
        let disabled = mgr.disabled_ids();
        if disabled.contains(ident) {
            return json!({
                "ok": false,
                "error": format!(
                    "Plugin {label} is disabled (action \"{label_action}\")."
                ),
                "plugin": ident,
                "action": action,
            });
        }
        if let Some(error) = mgr.errors.get(ident).cloned() {
            return json!({
                "ok": false,
                "error": format!("Plugin {label}: {error} (action \"{label_action}\")."),
                "plugin": ident,
                "action": action,
            });
        }
    }
    match plugin_host::request(
        state,
        "call",
        vec![json!(ident), json!(action), payload],
    ) {
        Ok(Value::Object(map)) => Value::Object(map),
        Ok(Value::Null) => json!({"ok": true}),
        Ok(other) => json!({"ok": true, "result": other}),
        Err(error) => {
            let label = {
                let mut mgr = manager().lock().unwrap();
                mgr.ensure_discovered();
                mgr.manifests
                    .get(ident)
                    .map(|manifest| plugin_label(manifest, ident))
                    .unwrap_or_else(|| format!("\"{ident}\""))
            };
            json!({
                "ok": false,
                "error": format!(
                    "Plugin {label}: action \"{label_action}\" failed: {error}"
                ),
                "plugin": ident,
                "action": action,
            })
        }
    }
}

fn plugins_open_folder(plugin_id: &str) -> Value {
    let ident = plugin_id.trim();
    let mut mgr = manager().lock().unwrap();
    let target: PathBuf = if ident.is_empty() {
        mgr.ensure_dir();
        mgr.root.clone()
    } else {
        let manifest = mgr.manifests.get(ident).cloned();
        match manifest.and_then(|item| mgr.folder_for(&item)) {
            Some(path) => path,
            None => return json!({"ok": false, "error": "That plugin is not installed."}),
        }
    };
    if !target.is_dir() {
        return json!({"ok": false, "error": "The plugin folder is missing."});
    }
    util::open_in_system(&target);
    json!({"ok": true, "path": target.to_string_lossy()})
}

/// Label of an account type declared by a plugin (for ``account_public``).
pub fn account_label(kind: &str) -> String {
    let mgr = manager().lock().unwrap();
    mgr.account_types.get(kind).cloned().unwrap_or_default()
}

/// Ask the Python plugins for launch credentials for a custom account type.
/// Returns ``None`` when no plugin handles the account, or an object that is
/// either credentials (``name``/``uuid``/``token``/``kind``/``authlib``) or
/// ``{"error": "..."}`` when a provider rejected it.
pub fn auth_for(
    state: &Arc<AppState>,
    account: &Value,
    instance: Option<&Value>,
) -> Option<Value> {
    if refresh_from_host(state).is_err() {
        return None;
    }
    let args = vec![
        account.clone(),
        instance.cloned().unwrap_or(Value::Null),
    ];
    match plugin_host::request(state, "auth_for", args) {
        Ok(Value::Object(map)) if !map.is_empty() => Some(Value::Object(map)),
        Ok(_) => None,
        Err(error) => Some(json!({
            "error": format!("The Python plugin host failed: {error}"),
        })),
    }
}

fn account_id_arg(args: &[Value]) -> String {
    args.first().map(|value| util::str_of(Some(value))).unwrap_or_default()
}

/// Requests from the Python plugin host that touch the Rust launcher core.
pub fn host_request(
    state: &Arc<AppState>,
    method: &str,
    args: &[Value],
) -> Result<Value, String> {
    match method {
        "_event" => {
            let kind = args.first().and_then(Value::as_str).unwrap_or("");
            let mut event = match args.get(1) {
                Some(Value::Object(map)) => map.clone(),
                _ => Map::new(),
            };
            event.insert("t".into(), json!(kind));
            state
                .core
                .lock()
                .unwrap()
                .push_event(Value::Object(event));
            Ok(Value::Null)
        }
        "state" => Ok(super::profiles::state(state)),
        "language" => Ok(json!(state.core.lock().unwrap().language)),
        "_running_slugs" => Ok(json!(super::launch::running_slugs())),
        "_upsert_account" => {
            let entry = args.first().cloned().unwrap_or(Value::Null);
            let mut core = state.core.lock().unwrap();
            let stored = super::accounts::upsert_account(&mut core, entry);
            if util::str_of(stored.get("type")) == "offline" {
                core.player = util::str_of(stored.get("name"));
            }
            Ok(stored)
        }
        "_update_account" => {
            let Some(Value::Object(entry)) = args.first() else {
                return Ok(Value::Null);
            };
            let id = util::str_of(entry.get("id"));
            let mut core = state.core.lock().unwrap();
            if let Some(index) = core
                .accounts
                .iter()
                .position(|item| util::str_of(item.get("id")) == id)
            {
                core.accounts[index] = Value::Object(entry.clone());
            }
            Ok(Value::Null)
        }
        "_account_by_id" => {
            let id = account_id_arg(args);
            let core = state.core.lock().unwrap();
            Ok(core.account_by_id(&id).cloned().unwrap_or(Value::Null))
        }
        "_active_account" => {
            let core = state.core.lock().unwrap();
            Ok(core.active_account().cloned().unwrap_or(Value::Null))
        }
        "_accounts" => {
            let accounts = state.core.lock().unwrap().accounts.clone();
            Ok(Value::Array(accounts))
        }
        "_save" => {
            state.core.lock().unwrap().save();
            Ok(Value::Null)
        }
        "account_remove" => {
            let id = account_id_arg(args);
            Ok(super::accounts::account_remove(state, &id))
        }
        other => {
            if other.is_empty() || other.starts_with('_') {
                return Err(format!("AttributeError: Unknown bridge method: {other}"));
            }
            super::dispatch(state, other, args)
        }
    }
}

pub fn dispatch(
    state: &Arc<AppState>,
    method: &str,
    args: &[Value],
) -> Option<Result<Value, String>> {
    let arg_text = |index: usize| super::arg_str(args, index);
    match method {
        "plugins_list" => Some(Ok(plugins_list(state))),
        "plugins_set_enabled" => {
            let enabled = super::arg_bool(args, 1);
            Some(Ok(plugins_set_enabled(state, &arg_text(0), enabled)))
        }
        "plugins_reload" => Some(Ok(plugins_reload(state))),
        "plugins_reload_one" => Some(Ok(plugins_reload_one(state, &arg_text(0)))),
        "plugins_delete" => Some(Ok(plugins_delete(state, &arg_text(0)))),
        "plugins_script" => Some(Ok(plugins_script(&arg_text(0)))),
        "plugins_call" => {
            let payload = args.get(2).cloned().unwrap_or(Value::Null);
            Some(Ok(plugins_call(state, &arg_text(0), &arg_text(1), payload)))
        }
        "plugins_open_folder" => Some(Ok(plugins_open_folder(&arg_text(0)))),
        _ => None,
    }
}
