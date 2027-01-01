//! Plugin management endpoints (port of ``PluginsApi`` + the manifest and
//! state parts of ``nexi/plugins.py``).
//!
//! The Rust backend discovers manifests, enables, deletes and serves page
//! scripts. Python plugin modules still run as Python: they are hosted by the
//! ``backend/plugin_host.py`` child process (see ``crate::plugin_host``), which
//! talks back to this module for state, events, accounts and regular bridge
//! methods.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Map, Value};

use crate::config;
use crate::plugin_host::{self, HostPaths};
use crate::plugins as native;
use crate::state::AppState;
use crate::util;

const API_VERSION: i64 = 1;
const SCRIPT_MAX_BYTES: u64 = 2 * 1024 * 1024;
const IMPORT_MAX_ENTRIES: usize = 2000;
const IMPORT_MAX_FILE: u64 = 32 * 1024 * 1024;
const IMPORT_MAX_TOTAL: u64 = 128 * 1024 * 1024;
const IMPORT_MAX_ARCHIVE: u64 = 64 * 1024 * 1024;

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

    fn public(&self, manifest: &Value, disabled: &BTreeSet<String>, grants: &Value) -> Value {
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
            &grants.to_string(),
        );
        serde_json::from_str::<Value>(&encoded).unwrap_or(Value::Null)
    }

    fn payload(&mut self) -> Value {
        self.ensure_dir();
        self.ensure_discovered();
        let disabled = self.disabled_ids();
        let grants = native::permissions_from_state(&self.state_path.to_string_lossy());
        let mut plugins: Vec<Value> = self
            .manifests
            .values()
            .map(|manifest| self.public(manifest, &disabled, &grants))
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

/// Permissions a declared plugin asks for but the user has not granted yet.
fn missing_permissions(manifest: &Value, state_path: &Path) -> Vec<String> {
    let requested = native::requested_permissions(manifest);
    let grants = native::permissions_from_state(&state_path.to_string_lossy());
    let effective = native::effective_permissions(manifest, &grants);
    requested
        .into_iter()
        .filter(|name| !effective.contains(name))
        .collect()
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
        if enabled {
            let missing = missing_permissions(&manifest, &mgr.state_path);
            if !missing.is_empty() {
                let list = mgr.payload();
                return json!({
                    "ok": false,
                    "error": format!(
                        "This plugin needs permissions: {}",
                        missing.join(", ")
                    ),
                    "missing_permissions": missing,
                    "plugins": plugins_items(&list),
                });
            }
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

fn plugins_set_permissions(
    state: &Arc<AppState>,
    plugin_id: &str,
    permissions: Vec<String>,
) -> Value {
    let ident = plugin_id.trim().to_string();
    let manifest = {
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
    if manifest.get("builtin") == Some(&Value::Bool(true)) {
        let mut mgr = manager().lock().unwrap();
        let list = mgr.payload();
        return json!({
            "ok": false,
            "error": "Built-in plugins are trusted and their permissions cannot be changed.",
            "plugins": plugins_items(&list),
        });
    }
    let requested = native::requested_permissions(&manifest);
    let clean: Vec<String> = native::normalize_permissions(&permissions)
        .into_iter()
        .filter(|name| requested.contains(name))
        .collect();
    let state_path = {
        let mut mgr = manager().lock().unwrap();
        mgr.state_path.clone()
    };
    let current = {
        let grants = native::permissions_from_state(&state_path.to_string_lossy());
        let raw: Vec<String> = grants
            .get(&ident)
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect::<Vec<String>>()
            })
            .unwrap_or_default();
        native::normalize_permissions(&raw)
    };
    if clean != current {
        let label = manifest
            .get("name")
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty())
            .unwrap_or(&ident);
        let mut changes: Vec<String> = Vec::new();
        for name in &clean {
            if !current.contains(name) {
                changes.push(format!("+ {name}"));
            }
        }
        for name in &current {
            if !clean.contains(name) {
                changes.push(format!("- {name}"));
            }
        }
        let text = format!(
            "Plugin \"{label}\" ({ident}) wants to change its permissions:\n\n{}\n\nOnly continue if you made this change in the launcher's Plugins settings.",
            changes.join("\n")
        );
        if !crate::dialog::confirm("Nexi Launcher - plugin permissions", &text) {
            let mut mgr = manager().lock().unwrap();
            let list = mgr.payload();
            return json!({
                "ok": false,
                "cancelled": true,
                "error": "Permission change was cancelled.",
                "plugins": plugins_items(&list),
            });
        }
    }
    let encoded = Value::Array(clean.iter().cloned().map(Value::String).collect()).to_string();
    let outcome = host_command(
        state,
        "set_permissions",
        vec![json!(ident), json!(clean), json!(true)],
    );
    let mut mgr = manager().lock().unwrap();
    match outcome {
        Ok(snapshot) => {
            mgr.apply_snapshot(&snapshot);
        }
        Err(_) => {
            // The Python host may be unavailable (or the plugin has no Python
            // code): save the grants straight into plugins.json.
            native::write_grants(&mgr.state_path.to_string_lossy(), &ident, &encoded);
        }
    }
    let mut data = mgr.payload();
    if let Value::Object(map) = &mut data {
        map.insert("ok".into(), json!(true));
    }
    data
}

fn plugins_set_manifest_permissions(
    state: &Arc<AppState>,
    plugin_id: &str,
    permissions: Vec<String>,
) -> Value {
    let ident = plugin_id.trim().to_string();
    let (manifest, state_path, plugins_folder) = {
        let mut mgr = manager().lock().unwrap();
        mgr.ensure_discovered();
        match mgr.manifests.get(&ident).cloned() {
            Some(manifest) => (
                manifest,
                mgr.state_path.clone(),
                mgr.root.clone(),
            ),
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
    if manifest.get("builtin") == Some(&Value::Bool(true)) {
        let mut mgr = manager().lock().unwrap();
        let list = mgr.payload();
        return json!({
            "ok": false,
            "error": "Built-in plugins are trusted and their permissions cannot be changed.",
            "plugins": plugins_items(&list),
        });
    }
    let clean: Vec<String> = native::normalize_permissions(&permissions);
    let current_set = native::requested_permissions(&manifest);
    let current: Vec<String> = native::PERMISSIONS
        .iter()
        .filter(|name| current_set.contains(**name))
        .map(|name| (*name).to_string())
        .collect();
    if clean != current {
        let label = manifest
            .get("name")
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty())
            .unwrap_or(&ident);
        let mut changes: Vec<String> = Vec::new();
        for name in &clean {
            if !current.contains(name) {
                changes.push(format!("+ {name}"));
            }
        }
        for name in &current {
            if !clean.contains(name) {
                changes.push(format!("- {name}"));
            }
        }
        let text = format!(
            "Plugin \"{label}\" ({ident}) wants to change its permission list in plugin.json:\n\n{}\n\nOnly continue if you made this change in the launcher's Plugins settings.",
            changes.join("\n")
        );
        if !crate::dialog::confirm("Nexi Launcher - plugin permissions", &text) {
            let mut mgr = manager().lock().unwrap();
            let list = mgr.payload();
            return json!({
                "ok": false,
                "cancelled": true,
                "error": "Permission change was cancelled.",
                "plugins": plugins_items(&list),
            });
        }
        let folder = manifest
            .get("_folder")
            .and_then(Value::as_str)
            .map(PathBuf::from)
            .unwrap_or_else(|| plugins_folder.join(&ident));
        let path = folder.join("plugin.json");
        let write_outcome = (|| -> Result<(), String> {
            let text = fs::read_to_string(&path)
                .map_err(|error| format!("Could not read plugin.json: {error}"))?;
            let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
            let mut data: Value = serde_json::from_str(text)
                .map_err(|error| format!("Could not read plugin.json: {error}"))?;
            let Some(map) = data.as_object_mut() else {
                return Err("plugin.json must contain an object.".into());
            };
            map.insert(
                "permissions".to_string(),
                Value::Array(clean.iter().cloned().map(Value::String).collect()),
            );
            let encoded = serde_json::to_string_pretty(&data)
                .map_err(|error| error.to_string())?;
            if !crate::util::atomic_write(&path, &(encoded + "\n")) {
                return Err("Could not save plugin.json.".into());
            }
            Ok(())
        })();
        if let Err(error) = write_outcome {
            let mut mgr = manager().lock().unwrap();
            let list = mgr.payload();
            return json!({
                "ok": false,
                "error": error,
                "plugins": plugins_items(&list),
            });
        }
        // Keep stored grants in line with the new declaration list.
        let grants = native::permissions_from_state(&state_path.to_string_lossy());
        if let Some(items) = grants.get(&ident) {
            let existing: Vec<String> = items
                .as_array()
                .map(|list| {
                    list.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            let kept: Vec<String> = clean
                .iter()
                .filter(|name| existing.contains(name))
                .cloned()
                .collect();
            if kept != existing {
                let encoded = Value::Array(
                    kept.into_iter().map(Value::String).collect(),
                )
                .to_string();
                native::write_grants(&state_path.to_string_lossy(), &ident, &encoded);
            }
        }
        return plugins_reload_one(state, &ident);
    }
    let mut data = {
        let mut mgr = manager().lock().unwrap();
        mgr.payload()
    };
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
    let missing = missing_permissions(&manifest, &mgr.state_path);
    if !missing.is_empty() {
        return json!({
            "ok": false,
            "error": format!(
                "That plugin needs permissions: {}",
                missing.join(", ")
            ),
        });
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
    let grants = native::permissions_from_state(&mgr.state_path.to_string_lossy());
    let public = mgr.public(&manifest, &disabled, &grants);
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
        let missing = missing_permissions(&manifest, &mgr.state_path);
        if !missing.is_empty() {
            return json!({
                "ok": false,
                "error": format!(
                    "Plugin {label} needs permissions: {} (action \"{label_action}\").",
                    missing.join(", ")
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
        let missing = missing_permissions(&manifest, &mgr.state_path);
        if !missing.is_empty() {
            return json!({
                "ok": false,
                "error": format!(
                    "Plugin {label} needs permissions: {} (action \"{label_action}\").",
                    missing.join(", ")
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

/// Check that a bridge call made on behalf of a plugin is covered by the
/// permissions the user granted. ``None`` is the launcher's own host traffic.
fn enforce_permission(ident: &str, method: &str) -> Result<(), String> {
    let permission = native::permission_for_method(method);
    if permission.is_empty() {
        return Ok(());
    }
    let (manifest, state_path) = {
        let mut mgr = manager().lock().unwrap();
        mgr.ensure_discovered();
        (mgr.manifests.get(ident).cloned(), mgr.state_path.clone())
    };
    let Some(manifest) = manifest else {
        return Err(format!(
            "Permission denied: plugin \"{ident}\" is not installed."
        ));
    };
    let grants = native::permissions_from_state(&state_path.to_string_lossy());
    if native::effective_permissions(&manifest, &grants).contains(permission) {
        Ok(())
    } else {
        Err(format!(
            "Permission denied: plugin \"{ident}\" does not have the \
             \"{permission}\" permission (method \"{method}\")."
        ))
    }
}

/// Requests from the Python plugin host that touch the Rust launcher core.
pub fn host_request(
    state: &Arc<AppState>,
    method: &str,
    args: &[Value],
    plugin: Option<&str>,
) -> Result<Value, String> {
    if let Some(ident) = plugin {
        enforce_permission(ident, method)?;
    }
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

fn collect_manifest_dirs(
    folder: &Path,
    depth: usize,
    out: &mut Vec<(usize, PathBuf)>,
) {
    if depth > 3 {
        return;
    }
    let Ok(read) = fs::read_dir(folder) else {
        return;
    };
    let mut dirs: Vec<PathBuf> = read
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| {
            path.is_dir()
                && path
                    .file_name()
                    .and_then(|name| name.to_str())
                    .map(|name| !name.starts_with('.') && name != "__MACOSX")
                    .unwrap_or(false)
        })
        .collect();
    dirs.sort_by_key(|path| path.to_string_lossy().to_lowercase());
    for dir in dirs {
        if dir.join("plugin.json").is_file() {
            out.push((depth, dir.clone()));
        }
        if depth < 3 {
            collect_manifest_dirs(&dir, depth + 1, out);
        }
    }
}

fn plugin_archive_root(payload: &Path) -> Option<PathBuf> {
    if payload.join("plugin.json").is_file() {
        return Some(payload.to_path_buf());
    }
    let mut found = Vec::new();
    collect_manifest_dirs(payload, 1, &mut found);
    found.sort_by(|a, b| {
        a.0.cmp(&b.0)
            .then_with(|| a.1.to_string_lossy().to_lowercase().cmp(&b.1.to_string_lossy().to_lowercase()))
    });
    found.into_iter().next().map(|(_, path)| path)
}

/// After bsdtar has unpacked a .rar or .7z archive, check the result against
/// the same limits as the zip path and make sure nothing escaped the payload.
fn validate_extracted_plugin_tree(payload: &Path) -> Result<(), String> {
    let base = fs::canonicalize(payload)
        .map_err(|error| format!("Could not unpack the plugin archive: {error}"))?;
    let mut entries = 0usize;
    let mut total: u64 = 0;
    let mut stack = vec![payload.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let reader = fs::read_dir(&dir)
            .map_err(|error| format!("Could not unpack the plugin archive: {error}"))?;
        for entry in reader {
            let entry = entry
                .map_err(|error| format!("Could not unpack the plugin archive: {error}"))?;
            let path = entry.path();
            let meta = fs::symlink_metadata(&path)
                .map_err(|error| format!("Could not unpack the plugin archive: {error}"))?;
            if meta.file_type().is_symlink() {
                return Err("The plugin archive contains a symbolic link.".into());
            }
            if meta.is_dir() {
                stack.push(path);
                continue;
            }
            let canonical = fs::canonicalize(&path)
                .map_err(|error| format!("Could not unpack the plugin archive: {error}"))?;
            if !canonical.starts_with(&base) {
                return Err("A file in the plugin archive points outside the plugins folder.".into());
            }
            entries += 1;
            if entries > IMPORT_MAX_ENTRIES {
                return Err("The plugin archive has too many files.".into());
            }
            if meta.len() > IMPORT_MAX_FILE {
                return Err("A file in the plugin archive is too large (max 32 MB).".into());
            }
            total = total.saturating_add(meta.len());
            if total > IMPORT_MAX_TOTAL {
                return Err("The plugin archive unpacks to more than 128 MB.".into());
            }
        }
    }
    Ok(())
}

fn extract_plugin_archive(archive_path: &Path, payload: &Path) -> Result<(), String> {
    let meta = fs::metadata(archive_path)
        .map_err(|error| format!("Could not read the plugin archive: {error}"))?;
    if meta.len() > IMPORT_MAX_ARCHIVE {
        return Err("The plugin archive is too large (max 64 MB).".into());
    }
    // .rar and .7z go through the system bsdtar (the same unpacker the world
    // importer uses); .zip keeps the stricter in-process extractor below.
    if util::suffix_lower(archive_path) != ".zip" {
        crate::api::manage::extract_archive_bsdtar(archive_path, payload)?;
        return validate_extracted_plugin_tree(payload);
    }
    let file = fs::File::open(archive_path)
        .map_err(|error| format!("Could not open the plugin archive: {error}"))?;
    let mut archive = zip::ZipArchive::new(file)
        .map_err(|error| format!("The plugin file is not a valid zip archive: {error}"))?;
    if archive.len() > IMPORT_MAX_ENTRIES {
        return Err("The plugin archive has too many files.".into());
    }
    let payload_text = payload.to_string_lossy().to_string();
    let mut total: u64 = 0;
    for index in 0..archive.len() {
        let mut member = archive
            .by_index(index)
            .map_err(|error| format!("Could not read the plugin archive: {error}"))?;
        if member.is_dir() {
            continue;
        }
        if let Some(mode) = member.unix_mode() {
            if mode & 0o170000 == 0o120000 {
                continue;
            }
        }
        let raw = member.name().replace('\\', "/");
        if raw.starts_with("__MACOSX/") || raw.ends_with(".DS_Store") {
            continue;
        }
        if member.size() > IMPORT_MAX_FILE {
            return Err("A file in the plugin archive is too large (max 32 MB).".into());
        }
        total = total.saturating_add(member.size());
        if total > IMPORT_MAX_TOTAL {
            return Err("The plugin archive unpacks to more than 128 MB.".into());
        }
        let target_text = crate::modpacks::zip_member_target(&payload_text, &raw);
        if target_text.is_empty() {
            continue;
        }
        let target = PathBuf::from(target_text);
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)
                .map_err(|error| format!("Could not unpack the plugin archive: {error}"))?;
        }
        let mut out = fs::File::create(&target)
            .map_err(|error| format!("Could not unpack the plugin archive: {error}"))?;
        let mut limited = (&mut member).take(IMPORT_MAX_FILE + 1);
        let copied = std::io::copy(&mut limited, &mut out)
            .map_err(|error| format!("Could not unpack the plugin archive: {error}"))?;
        if copied > IMPORT_MAX_FILE {
            return Err("A file in the plugin archive is too large (max 32 MB).".into());
        }
    }
    Ok(())
}

fn import_plugin_archive(
    state: &Arc<AppState>,
    archive_path: &Path,
) -> Result<String, String> {
    let root = {
        let mut mgr = manager().lock().unwrap();
        mgr.ensure_dir();
        mgr.ensure_discovered();
        mgr.root.clone()
    };
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_nanos())
        .unwrap_or(0);
    let temp = root.join(format!(".import-{}-{stamp}", std::process::id()));
    fs::create_dir_all(&temp)
        .map_err(|error| format!("Could not prepare the plugin folder: {error}"))?;
    let outcome = (|| -> Result<String, String> {
        let payload = temp.join("payload");
        fs::create_dir_all(&payload)
            .map_err(|error| format!("Could not prepare the plugin folder: {error}"))?;
        extract_plugin_archive(archive_path, &payload)?;
        let plugin_root = plugin_archive_root(&payload)
            .ok_or_else(|| "The archive does not contain a plugin.json manifest.".to_string())?;
        let text = native::read_manifest_json(&plugin_root.to_string_lossy());
        let manifest: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
        if manifest.get("valid") != Some(&Value::Bool(true)) {
            let error = manifest
                .get("error")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .unwrap_or("The plugin manifest is not valid.");
            return Err(error.to_string());
        }
        let ident = manifest
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        if ident.is_empty() {
            return Err("The plugin manifest has no id.".into());
        }
        let existing = {
            let mut mgr = manager().lock().unwrap();
            mgr.ensure_discovered();
            mgr.manifests.get(&ident).cloned()
        };
        if let Some(current) = existing {
            if current.get("builtin") == Some(&Value::Bool(true)) {
                return Err(format!(
                    "\"{ident}\" ships with the launcher and cannot be replaced."
                ));
            }
            // Replacing a plugin keeps its on/off state and already granted
            // permissions, just like the Python importer does.
            let (was_disabled, saved_grants) = {
                let mut mgr = manager().lock().unwrap();
                let was_disabled = mgr.disabled_ids().contains(&ident);
                let grants =
                    native::permissions_from_state(&mgr.state_path.to_string_lossy());
                let saved = grants
                    .get(&ident)
                    .cloned()
                    .filter(|value| value.is_array());
                (was_disabled, saved)
            };
            let deleted = plugins_delete(state, &ident);
            if deleted.get("ok") == Some(&Value::Bool(false)) {
                let error = deleted
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("Could not replace the old plugin.");
                return Err(error.to_string());
            }
            let mut mgr = manager().lock().unwrap();
            let state_path = mgr.state_path.to_string_lossy().to_string();
            if let Some(grants) = saved_grants {
                native::write_grants(&state_path, &ident, &grants.to_string());
            }
            mgr.disabled = None;
            let mut disabled = mgr.disabled_ids();
            if was_disabled {
                disabled.insert(ident.clone());
            } else {
                disabled.remove(&ident);
            }
            mgr.write_disabled(disabled);
        }
        let target = root.join(&ident);
        if target.exists() {
            if target.is_dir() {
                fs::remove_dir_all(&target)
                    .map_err(|error| format!("Could not install the plugin: {error}"))?;
            } else {
                fs::remove_file(&target)
                    .map_err(|error| format!("Could not install the plugin: {error}"))?;
            }
        }
        fs::rename(&plugin_root, &target)
            .map_err(|error| format!("Could not install the plugin: {error}"))?;
        Ok(ident)
    })();
    let _ = fs::remove_dir_all(&temp);
    outcome
}

fn plugins_import_zip(state: &Arc<AppState>, path: &str) -> Value {
    let mut archive = path.trim().to_string();
    if archive.is_empty() {
        let filters = [
            ("Plugin archives", "*.zip;*.rar;*.7z"),
            ("Zip archives", "*.zip"),
            ("RAR archives", "*.rar"),
            ("7-Zip archives", "*.7z"),
            ("All files", "*.*"),
        ];
        match crate::dialog::pick_file("Import plugin archive", &filters, "zip") {
            Ok(picked) => archive = picked,
            Err(error) => {
                return json!({
                    "ok": false,
                    "error": format!("Could not open the file picker: {error}"),
                });
            }
        }
        if archive.trim().is_empty() {
            return json!({"ok": false, "cancelled": true});
        }
    }
    let archive_path = PathBuf::from(archive.trim());
    let suffix = util::suffix_lower(&archive_path);
    if !matches!(suffix.as_str(), ".zip" | ".rar" | ".7z") {
        return json!({"ok": false,
                      "error": "Plugin archives must be .zip, .rar or .7z files."});
    }
    crate::logging::info(
        "plugins",
        &format!("import requested from {}", archive_path.display()),
    );
    match import_plugin_archive(state, &archive_path) {
        Ok(ident) => {
            let mut data = plugins_reload(state);
            if let Value::Object(map) = &mut data {
                map.insert("ok".into(), json!(true));
                map.insert("imported".into(), json!(ident));
            }
            data
        }
        Err(error) => json!({"ok": false, "error": error}),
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
        "plugins_set_permissions" => {
            let permissions: Vec<String> = match args.get(1) {
                Some(Value::Array(items)) => items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect(),
                _ => Vec::new(),
            };
            Some(Ok(plugins_set_permissions(state, &arg_text(0), permissions)))
        }
        "plugins_set_manifest_permissions" => {
            let permissions: Vec<String> = match args.get(1) {
                Some(Value::Array(items)) => items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect(),
                _ => Vec::new(),
            };
            Some(Ok(plugins_set_manifest_permissions(
                state,
                &arg_text(0),
                permissions,
            )))
        }
        "plugins_import_zip" => Some(Ok(plugins_import_zip(state, &arg_text(0)))),
        "plugins_script" => Some(Ok(plugins_script(&arg_text(0)))),
        "plugins_call" => {
            let payload = args.get(2).cloned().unwrap_or(Value::Null);
            Some(Ok(plugins_call(state, &arg_text(0), &arg_text(1), payload)))
        }
        "plugins_open_folder" => Some(Ok(plugins_open_folder(&arg_text(0)))),
        _ => None,
    }
}
