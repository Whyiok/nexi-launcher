//! Rust port of ``nexi/plugins.py``: plugin manifests, discovery and
//! validation.
//!
//! A plugin is a folder with a ``plugin.json`` manifest. Everything here reads
//! and validates that manifest; importing the plugin's Python module and the
//! launcher bridge stay in Python because they need the interpreter state.

use crate::text_utils::atomic_write_text;
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

const API_VERSION: i64 = 1;
const MANIFEST_NAME: &str = "plugin.json";
const MANIFEST_MAX_BYTES: u64 = 256 * 1024;
const I18N_KEY_MAX: usize = 300;
const I18N_TEXT_MAX: usize = 800;
const I18N_ENTRIES_MAX: usize = 500;
const AVATAR_MAX_BYTES: u64 = 4 * 1024 * 1024;
const AVATAR_SUFFIXES: &[&str] = &[".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"];

/// Every permission a plugin can ask for. The order is the order shown to
/// people in the consent dialog; it is grouped from launcher-wide access
/// down to individual launcher areas.
pub const PERMISSIONS: &[&str] = &[
    "state",
    "accounts.read",
    "accounts.manage",
    "accounts.login",
    "accounts.nexi",
    "accounts.nexi.social",
    "plugins.read",
    "plugins.manage",
    "plugins.call",
    "ui.mount",
    "ui.style",
    "game.launch",
    "game.control",
    "game.repair",
    "content.search",
    "content.manage",
    "mods.read",
    "mods.manage",
    "instances.read",
    "instances.manage",
    "instances.settings",
    "files.read",
    "files.manage",
    "worlds.read",
    "worlds.manage",
    "servers.read",
    "servers.manage",
    "packs.read",
    "packs.manage",
    "logs.read",
    "logs.open",
    "network.read",
    "network.manage",
    "skins.read",
    "skins.manage",
    "shared.read",
    "shared.manage",
    "vcs.read",
    "vcs.manage",
    "window.read",
    "window.manage",
    "settings.manage",
    "setup.manage",
    "optimize.manage",
    "update.check",
    "update.install",
    "background.manage",
    "launcher.other",
];

/// Coarse permission names written by older plugin manifests and saved
/// grants. They stay valid and expand to the fine-grained permissions below.
fn legacy_permissions(name: &str) -> Option<&'static [&'static str]> {
    match name {
        "accounts" => Some(&[
            "accounts.read",
            "accounts.manage",
            "accounts.login",
            "accounts.nexi",
            "accounts.nexi.social",
        ]),
        "plugins" => Some(&["plugins.read", "plugins.manage", "plugins.call"]),
        "launcher" => Some(&[
            "game.launch",
            "game.control",
            "game.repair",
            "content.search",
            "content.manage",
            "mods.read",
            "mods.manage",
            "instances.read",
            "instances.manage",
            "instances.settings",
            "files.read",
            "files.manage",
            "worlds.read",
            "worlds.manage",
            "servers.read",
            "servers.manage",
            "packs.read",
            "packs.manage",
            "logs.read",
            "logs.open",
            "network.read",
            "network.manage",
            "skins.read",
            "skins.manage",
            "shared.read",
            "shared.manage",
            "vcs.read",
            "vcs.manage",
            "window.read",
            "window.manage",
            "settings.manage",
            "setup.manage",
            "optimize.manage",
            "update.check",
            "update.install",
            "background.manage",
            "launcher.other",
        ]),
        _ => None,
    }
}

/// Expand legacy umbrella names and drop unknown or duplicate names.
/// The result is always in ``PERMISSIONS`` order.
pub fn normalize_permissions(names: &[String]) -> Vec<String> {
    let mut wanted: HashSet<String> = HashSet::new();
    for raw in names {
        let name = raw.trim();
        if !permission_re().is_match(name) {
            continue;
        }
        if PERMISSIONS.contains(&name) {
            wanted.insert(name.to_string());
        } else if let Some(group) = legacy_permissions(name) {
            for item in group {
                wanted.insert((*item).to_string());
            }
        }
    }
    PERMISSIONS
        .iter()
        .filter(|name| wanted.contains(**name))
        .map(|name| (*name).to_string())
        .collect()
}

/// Internal-only marker for methods no plugin may call (changing grants).
pub const ADMIN_PERMISSION: &str = "admin";

const PERMISSIONS_ERROR: &str = "plugin.json must list the plugin permissions in a \"permissions\" array (use \"permissions\": [] when it needs none).";

fn permission_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-z][a-z0-9.]{0,31}$").unwrap())
}

/// Permission needed to call one launcher bridge method from a plugin.
/// An empty string means the call is always allowed.
pub fn permission_for_method(method: &str) -> &'static str {
    let name = method.trim();
    match name {
        "_event" => "",
        "plugins_set_permissions" | "plugins_set_manifest_permissions" => ADMIN_PERMISSION,
        "state" | "language" | "_running_slugs" | "poll" => "state",
        "_accounts" | "_account_by_id" | "_active_account" => "accounts.read",
        "_upsert_account" | "_update_account" | "_save" | "account_remove"
        | "account_select" | "account_reorder" => "accounts.manage",
        "ms_login" | "ms_cancel_login" | "ms_logout" | "offline" | "ely" => {
            "accounts.login"
        }
        "nexi" | "nexi_login" | "nexi_verify" | "nexi_cancel_login" | "nexi_logout"
        | "nexi_profile" | "nexi_browser_login" | "nexi_browser_login_cancel"
        | "nexi_unlink_minecraft" | "nexi_link_start" | "nexi_link_account"
        | "nexi_handle_link" | "set_nexi_base_url" => "accounts.nexi",
        "nexi_friends" | "nexi_friend_accept" | "nexi_friend_decline"
        | "site_profile_url" | "nexi_send_presence" | "nexi_sync_profile_playtime"
        | "nexi_send_server_activity" | "nexi_send_playtime" => "accounts.nexi.social",
        "plugins_list" | "plugins_script" | "plugins_open_folder" => "plugins.read",
        "plugins_call" => "plugins.call",
        "plugins_set_enabled" | "plugins_reload" | "plugins_reload_one"
        | "plugins_delete" | "plugins_import_zip" => "plugins.manage",
        "play" => "game.launch",
        "game_stop" | "game_kill" | "game_restart" | "cancel" => "game.control",
        "crash_fix" | "crash_plan" | "crash_apply" | "verify_files" => "game.repair",
        "content_search" | "content_status" | "content_details" | "content_open_url" => {
            "content.search"
        }
        "content_install" | "content_uninstall" | "content_update" | "pack_install"
        | "pack_uninstall" | "pack_update" | "modpack_install" | "loader_install" => {
            "content.manage"
        }
        "mods_search" | "mods_status" | "mods_check_updates" | "mods_versions_available"
        | "mods_conflicts" | "mods_fix_plan" | "mods_find_source" | "modpack_status" => {
            "mods.read"
        }
        "mods_install" | "mods_uninstall" | "mods_update" | "mods_update_all"
        | "mods_change_version" | "mods_toggle" | "mods_ignore_conflict"
        | "mods_fix_conflicts" | "mods_fix_apply" | "mods_install_missing"
        | "modpack_update" => "mods.manage",
        "versions" | "builds" | "active_instance" | "profile_contents"
        | "refresh_instances" | "resolve_pack_icons" | "screenshot_list"
        | "screenshot_copy" | "resolve_mod_icons" | "export_scan" => "instances.read",
        "create" | "update_instance" | "duplicate_profile" | "delete" | "open"
        | "open_instance" | "reorder_instances" | "select" | "export_profile"
        | "import_launcher_instance" | "pick_modrinth_instance" | "pick_prism_instance"
        | "pick_modpack" | "import_modpack" | "import_modpack_upload" | "scan_modpack"
        | "set_profile_icon" | "clear_profile_icon" | "set_profile_banner"
        | "clear_profile_banner" | "pick_image" => "instances.manage",
        "set_player" | "set_ram" | "set_game_defaults" | "apply_game_defaults"
        | "instance_set_java_args" | "instance_apply_jvm" | "instance_optimize"
        | "instance_set_auto_backup" | "instance_set_account" => "instances.settings",
        "profile_files" | "profile_file_read" | "profile_files_search"
        | "profile_file_open" => "files.read",
        "profile_file_write" | "profile_file_rename" | "profile_file_delete"
        | "profile_trash" | "profile_trash_restore" | "profile_trash_empty"
        | "profile_file_mkdir" | "profile_file_create" | "profile_file_import"
        | "profile_file_undo" | "profile_file_redo" => "files.manage",
        "home_state" | "world_map" | "world_info" | "world_tile" | "world_backups" => {
            "worlds.read"
        }
        "world_action" | "world_restore" | "world_export" | "world_import"
        | "world_import_upload" => "worlds.manage",
        "servers_list" | "servers_ping" => "servers.read",
        "servers_save" => "servers.manage",
        "packs_state" => "packs.read",
        "packs_save" | "pack_action" | "pack_toggle" => "packs.manage",
        "game_logs_read" | "logs_read" | "share_game_log" | "share_launcher_log" => {
            "logs.read"
        }
        "game_logs_open" | "logs_open" => "logs.open",
        "network_log" | "network_check" => "network.read",
        "network_clear" | "set_proxy" | "set_dns" => "network.manage",
        "skin_state" | "skin_history" | "skin_capes" | "skin_cape_texture" => "skins.read",
        "skin_history_use" | "skin_history_clear" | "skin_pick" | "skin_set_image"
        | "skin_variant" | "skin_apply" | "skin_cape_set" | "skin_from_site" => {
            "skins.manage"
        }
        "shared_info" | "shared_available" => "shared.read",
        "shared_publish" | "shared_unpublish" | "shared_add_member"
        | "shared_remove_member" | "shared_join" | "shared_sync" | "shared_auto_sync" => {
            "shared.manage"
        }
        "vcs_state" | "vcs_diff" => "vcs.read",
        "vcs_snapshot" | "vcs_restore" | "vcs_delete" | "vcs_connect"
        | "vcs_disconnect" | "vcs_sync" | "vcs_pull" => "vcs.manage",
        "window_state" => "window.read",
        "window_minimize" | "window_toggle_maximize" | "window_activate"
        | "window_close" | "window_resize" => "window.manage",
        "set_default_ram" | "set_theme" | "set_custom_color" | "set_design"
        | "set_color_mode" | "set_snow" | "set_mojang_skins" | "set_side_expanded" | "set_side_width"
        | "set_builds_position" | "set_nav_position" | "set_language" | "set_pet"
        | "set_pet_spot" | "set_home_pick" | "complete_onboarding" | "accept_legal" | "set_java"
        | "pick_java" | "open_shared" | "save_ui_cache" | "load_ui_cache"
        | "log_js" | "on_close" | "busy" => "settings.manage",
        "setup_defaults" | "apply_setup" => "setup.manage",
        "optimize_plan" | "optimize_apply" | "optimize_disable_plan"
        | "optimize_disable" => "optimize.manage",
        "update_check" => "update.check",
        "update_install" | "launcher_restart" => "update.install",
        "background_pick" | "background_use" | "background_remove"
        | "background_open_defaults" | "background_clear" => "background.manage",
        other if other.starts_with("plugins_") => "plugins.manage",
        other if other.starts_with("account_") => "accounts.manage",
        other if other.starts_with("ms_") => "accounts.login",
        other if other.starts_with("nexi_") => "accounts.nexi",
        _ => "launcher.other",
    }
}

/// Validate the manifest's required ``permissions`` array.
/// Returns ``(declared, permissions)``; unknown names are dropped and
/// legacy umbrella names are expanded to their fine-grained permissions.
fn read_permissions(raw: Option<&Value>) -> (bool, Vec<Value>) {
    let Some(Value::Array(items)) = raw else {
        return (false, Vec::new());
    };
    let names: Vec<String> = items
        .iter()
        .filter_map(Value::as_str)
        .map(str::to_string)
        .collect();
    let found: Vec<Value> = normalize_permissions(&names)
        .into_iter()
        .map(Value::String)
        .collect();
    (true, found)
}

fn string_list(value: Option<&Value>) -> BTreeSet<String> {
    let mut found = BTreeSet::new();
    if let Some(Value::Array(items)) = value {
        for item in items {
            if let Some(text) = item.as_str() {
                found.insert(text.to_string());
            }
        }
    }
    found
}

/// Permissions a plugin explicitly asks for in its manifest.
pub fn requested_permissions(manifest: &Value) -> BTreeSet<String> {
    if manifest.get("permissions_declared") != Some(&Value::Bool(true)) {
        return BTreeSet::new();
    }
    let names: Vec<String> = match manifest.get("permissions") {
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect(),
        _ => Vec::new(),
    };
    normalize_permissions(&names).into_iter().collect()
}

/// Permissions a plugin actually has: the requested ones intersected with
/// what the user granted. Built-ins are trusted with all permissions.
pub fn effective_permissions(manifest: &Value, grants: &Value) -> BTreeSet<String> {
    let all: BTreeSet<String> = PERMISSIONS.iter().map(|item| item.to_string()).collect();
    if manifest.get("builtin") == Some(&Value::Bool(true)) {
        return all;
    }
    let ident = manifest.get("id").and_then(Value::as_str).unwrap_or("");
    let granted: BTreeSet<String> = match grants {
        Value::Object(map) => {
            let names: Vec<String> = match map.get(ident) {
                Some(Value::Array(items)) => items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect(),
                _ => Vec::new(),
            };
            normalize_permissions(&names).into_iter().collect()
        }
        _ => BTreeSet::new(),
    };
    requested_permissions(manifest)
        .intersection(&granted)
        .cloned()
        .collect()
}

fn id_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-z0-9][a-z0-9._-]{1,63}$").unwrap())
}

fn action_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-z0-9][a-z0-9._-]{0,63}$").unwrap())
}

fn account_kind_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-z0-9][a-z0-9._-]{1,31}$").unwrap())
}

fn i18n_code_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[A-Za-z]{2,8}$").unwrap())
}

fn secret_field_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-z0-9_]{1,32}$").unwrap())
}

fn truncate_chars(value: &str, limit: usize) -> String {
    value.chars().take(limit).collect()
}

fn folder_name(folder: &Path) -> String {
    folder
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_default()
}

/// A path as Python's ``str(Path)`` would show it (no ``\\?\`` prefix).
fn path_string(path: &Path) -> String {
    let raw = path.to_string_lossy().to_string();
    match raw.strip_prefix(r"\\?\") {
        Some(rest) => rest.to_string(),
        None => raw,
    }
}

fn py_str(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Bool(true) => "True".to_string(),
        Value::Bool(false) => "False".to_string(),
        Value::Null => String::new(),
        Value::Number(number) => number.to_string(),
        other => other.to_string(),
    }
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(number) => number.as_f64().map(|float| float != 0.0).unwrap_or(true),
        Value::String(text) => !text.is_empty(),
        Value::Array(items) => !items.is_empty(),
        Value::Object(map) => !map.is_empty(),
    }
}

/// ``str(value or "").strip()[:limit]`` from the Python module.
fn text_value(value: Option<&Value>, limit: usize) -> String {
    match value {
        Some(item) if truthy(item) => truncate_chars(py_str(item).trim(), limit),
        _ => String::new(),
    }
}

/// ``_text`` helper for callers that already have a string.
pub fn text(raw: &str, limit: usize) -> String {
    truncate_chars(raw.trim(), limit)
}

/// ``_inside``: resolve a manifest-relative path and keep it inside *folder*.
fn inside(folder: &Path, value: Option<&str>) -> Option<PathBuf> {
    let value = value?;
    let raw = value.trim();
    if raw.is_empty() {
        return None;
    }
    let raw = raw.replace('\\', "/");
    if raw.starts_with('/') || raw.split('/').any(|part| part == "..") {
        return None;
    }
    let root = fs::canonicalize(folder).ok()?;
    let target = root.join(&raw);
    let resolved = fs::canonicalize(&target).unwrap_or_else(|_| target.clone());
    if resolved == root || !resolved.starts_with(&root) {
        return None;
    }
    Some(target)
}

pub fn inside_path(folder: &str, value: Option<&str>) -> Option<String> {
    inside(Path::new(folder), value).as_deref().map(path_string)
}

pub fn is_valid_id(value: &str) -> bool {
    id_re().is_match(value)
}

pub fn is_valid_action(value: &str) -> bool {
    action_re().is_match(value)
}

pub fn is_valid_account_kind(value: &str) -> bool {
    account_kind_re().is_match(value)
}

fn image_suffix(path: &Path) -> String {
    path.extension()
        .map(|ext| format!(".{}", ext.to_string_lossy().to_lowercase()))
        .unwrap_or_default()
}

fn is_avatar_path(path: &Path) -> bool {
    AVATAR_SUFFIXES.contains(&image_suffix(path).as_str())
}

/// Inline data URL for a plugin avatar; avatars are small enough.
pub fn image_data_url(path: Option<&str>) -> String {
    let Some(raw) = path else {
        return String::new();
    };
    if raw.trim().is_empty() {
        return String::new();
    }
    let path = Path::new(raw);
    let suffix = image_suffix(path);
    if !AVATAR_SUFFIXES.contains(&suffix.as_str()) {
        return String::new();
    }
    let Ok(meta) = fs::metadata(path) else {
        return String::new();
    };
    if !meta.is_file() || meta.len() > AVATAR_MAX_BYTES {
        return String::new();
    }
    let Ok(bytes) = fs::read(path) else {
        return String::new();
    };
    let mime = if suffix == ".jpg" || suffix == ".jpeg" {
        "image/jpeg".to_string()
    } else {
        format!("image/{}", &suffix[1..])
    };
    format!("data:{};base64,{}", mime, BASE64.encode(&bytes))
}

/// Validate the manifest's optional ``i18n`` block.
fn read_i18n(raw: Option<&Value>) -> Map<String, Value> {
    let mut found = Map::new();
    let Some(Value::Object(table_map)) = raw else {
        return found;
    };
    for (code, table) in table_map {
        if !i18n_code_re().is_match(code) {
            continue;
        }
        let Value::Object(table) = table else {
            continue;
        };
        let mut clean = Map::new();
        for (key, value) in table.iter().take(I18N_ENTRIES_MAX) {
            let Value::String(text) = value else {
                continue;
            };
            let key = truncate_chars(
                &key.split_whitespace().collect::<Vec<_>>().join(" "),
                I18N_KEY_MAX,
            );
            let value = truncate_chars(text, I18N_TEXT_MAX);
            if !key.is_empty() && !value.is_empty() {
                clean.insert(key, Value::String(value));
            }
        }
        if !clean.is_empty() {
            found.insert(code.to_lowercase(), Value::Object(clean));
        }
    }
    found
}

pub fn read_i18n_json(raw: &str) -> String {
    let data: Value = serde_json::from_str(raw).unwrap_or(Value::Null);
    Value::Object(read_i18n(Some(&data))).to_string()
}

/// Validate the manifest's optional ``account_types`` block.
fn read_account_types(raw: Option<&Value>) -> Vec<Value> {
    let mut found = Vec::new();
    let Some(Value::Array(items)) = raw else {
        return found;
    };
    for item in items.iter().take(8) {
        let Value::Object(item) = item else {
            continue;
        };
        let kind = text_value(item.get("id"), 32).to_lowercase();
        if !account_kind_re().is_match(&kind) {
            continue;
        }
        let secrets: Vec<Value> = match item.get("secret_fields") {
            Some(Value::Array(fields)) => fields
                .iter()
                .filter_map(Value::as_str)
                .filter(|field| secret_field_re().is_match(field))
                .take(8)
                .map(|field| Value::String(field.to_string()))
                .collect(),
            _ => Vec::new(),
        };
        found.push(json!({
            "id": kind,
            "label": text_value(item.get("label"), 40),
            "secret_fields": secrets,
        }));
    }
    found
}

pub fn read_account_types_json(raw: &str) -> String {
    let data: Value = serde_json::from_str(raw).unwrap_or(Value::Null);
    Value::Array(read_account_types(Some(&data))).to_string()
}

fn fail(mut entry: Value, message: impl Into<String>) -> Option<Value> {
    entry["error"] = Value::String(message.into());
    Some(entry)
}

fn manifest_api(data: &Map<String, Value>) -> i64 {
    match data.get("api") {
        None | Some(Value::Null) => API_VERSION,
        Some(value) if !truthy(value) => API_VERSION,
        Some(Value::Number(number)) => number
            .as_i64()
            .or_else(|| number.as_f64().map(|float| float.trunc() as i64))
            .unwrap_or(-1),
        Some(Value::Bool(flag)) => i64::from(*flag),
        Some(Value::String(value)) => value.trim().parse::<i64>().unwrap_or(-1),
        Some(_) => -1,
    }
}

/// Read and validate one plugin folder; ``None`` when it has no manifest.
fn read_manifest(folder: &Path) -> Option<Value> {
    let path = folder.join(MANIFEST_NAME);
    if !path.is_file() {
        return None;
    }
    let base_name = folder_name(folder);
    let mut entry = json!({
        "id": "",
        "name": truncate_chars(&base_name, 80),
        "version": "",
        "description": "",
        "author": "",
        "homepage": "",
        "api": API_VERSION,
        "folder": base_name,
        "valid": false,
        "error": "",
        "builtin": false,
        "i18n": {},
        "panel": {},
        "account_types": [],
        "permissions": [],
        "permissions_declared": false,
        "_folder": path_string(folder),
        "_python": Value::Null,
        "_ui": Value::Null,
        "_avatar": Value::Null,
    });
    let data = match fs::metadata(&path) {
        Err(error) => return fail(entry, format!("Could not read plugin.json: {error}")),
        Ok(meta) if meta.len() > MANIFEST_MAX_BYTES => {
            return fail(entry, "The manifest is too large.")
        }
        Ok(_) => match fs::read(&path) {
            Err(error) => return fail(entry, format!("Could not read plugin.json: {error}")),
            Ok(bytes) => {
                let text = String::from_utf8_lossy(&bytes);
                let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
                match serde_json::from_str::<Value>(text) {
                    Ok(value) => value,
                    Err(error) => {
                        return fail(entry, format!("Could not read plugin.json: {error}"))
                    }
                }
            }
        },
    };
    let Value::Object(data) = data else {
        return fail(entry, "plugin.json must contain an object.");
    };
    let ident = text_value(data.get("id"), 64).to_lowercase();
    if !id_re().is_match(&ident) {
        return fail(
            entry,
            "The id must be 2-64 characters: lower-case letters, digits, dots, \
             dashes or underscores.",
        );
    }
    entry["id"] = Value::String(ident);
    let name = text_value(data.get("name"), 80);
    if !name.is_empty() {
        entry["name"] = Value::String(name);
    }
    entry["version"] = Value::String(text_value(data.get("version"), 40));
    entry["description"] = Value::String(text_value(data.get("description"), 600));
    entry["author"] = Value::String(text_value(data.get("author"), 120));
    entry["homepage"] = Value::String(text_value(data.get("homepage"), 300));
    let api = manifest_api(&data);
    entry["api"] = json!(api);
    if api != API_VERSION {
        return fail(
            entry,
            format!("Requires plugin API {api}; this launcher supports {API_VERSION}."),
        );
    }
    let python = match data.get("python") {
        Some(Value::String(value)) => Some(value.clone()),
        Some(Value::Null) | None => {
            if folder.join("plugin.py").is_file() {
                Some("plugin.py".to_string())
            } else {
                None
            }
        }
        Some(_) => Some(String::new()),
    };
    if let Some(value) = python {
        match inside(folder, Some(&value)) {
            Some(target) if target.is_file() => {
                entry["_python"] = Value::String(path_string(&target));
            }
            _ => return fail(entry, "The Python entry point was not found."),
        }
    }
    if let Some(raw) = data.get("ui").filter(|value| !value.is_null()) {
        let value = raw.as_str().unwrap_or("").to_string();
        match inside(folder, Some(&value)) {
            Some(target) if target.is_file() => {
                entry["_ui"] = Value::String(path_string(&target));
            }
            _ => return fail(entry, "The UI script was not found."),
        }
    }
    if let Some(raw) = data.get("avatar").filter(|value| !value.is_null()) {
        let value = raw.as_str().unwrap_or("").to_string();
        match inside(folder, Some(&value)) {
            Some(target) if target.is_file() => {
                if !is_avatar_path(&target) {
                    return fail(
                        entry,
                        "The avatar must be a PNG, JPG, WEBP, GIF or BMP image.",
                    );
                }
                entry["_avatar"] = Value::String(path_string(&target));
            }
            _ => return fail(entry, "The avatar image was not found."),
        }
    }
    let panel = match data.get("panel") {
        Some(Value::Object(map)) => map.clone(),
        _ => Map::new(),
    };
    let title = text_value(panel.get("title"), 80);
    let title = if title.is_empty() {
        entry["name"].as_str().unwrap_or("").to_string()
    } else {
        title
    };
    entry["panel"] = json!({
        "title": title,
        "subtitle": text_value(panel.get("subtitle"), 200),
    });
    entry["account_types"] = Value::Array(read_account_types(data.get("account_types")));
    entry["i18n"] = Value::Object(read_i18n(data.get("i18n")));
    if !matches!(data.get("permissions"), Some(Value::Array(_))) {
        return fail(entry, PERMISSIONS_ERROR);
    }
    let (declared, permissions) = read_permissions(data.get("permissions"));
    entry["permissions_declared"] = json!(declared);
    entry["permissions"] = Value::Array(permissions);
    fill_manifest_analysis(&mut entry);
    entry["valid"] = json!(true);
    Some(entry)
}

fn strip_js_source(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if ch == '"' || ch == '\'' || ch == '`' {
            let quote = ch;
            out.push(ch);
            i += 1;
            while i < chars.len() {
                let current = chars[i];
                out.push(current);
                i += 1;
                if current == '\\' && i < chars.len() {
                    out.push(chars[i]);
                    i += 1;
                    continue;
                }
                if current == quote {
                    break;
                }
            }
            continue;
        }
        if ch == '/' && i + 1 < chars.len() && chars[i + 1] == '/' {
            while i < chars.len() && chars[i] != '\n' && chars[i] != '\r' {
                i += 1;
            }
            continue;
        }
        if ch == '/' && i + 1 < chars.len() && chars[i + 1] == '*' {
            i += 2;
            while i + 1 < chars.len() && !(chars[i] == '*' && chars[i + 1] == '/') {
                i += 1;
            }
            i = (i + 2).min(chars.len());
            out.push(' ');
            continue;
        }
        out.push(ch);
        i += 1;
    }
    out
}

fn strip_python_source(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if ch == '#' {
            while i < chars.len() && chars[i] != '\n' && chars[i] != '\r' {
                i += 1;
            }
            continue;
        }
        if ch == '"' || ch == '\'' {
            let triple = i + 2 < chars.len()
                && chars[i + 1] == ch
                && chars[i + 2] == ch;
            if triple {
                i += 3;
                while i < chars.len() {
                    if i + 2 < chars.len()
                        && chars[i] == ch
                        && chars[i + 1] == ch
                        && chars[i + 2] == ch
                    {
                        i += 3;
                        break;
                    }
                    if chars[i] == '\\' {
                        i += 2;
                    } else {
                        i += 1;
                    }
                }
                out.push(' ');
                continue;
            }
            out.push(ch);
            i += 1;
            while i < chars.len() {
                let current = chars[i];
                out.push(current);
                i += 1;
                if current == '\\' && i < chars.len() {
                    out.push(chars[i]);
                    i += 1;
                    continue;
                }
                if current == ch {
                    break;
                }
            }
            continue;
        }
        out.push(ch);
        i += 1;
    }
    out
}

fn js_state_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\.\s*state\s*\(").unwrap())
}

fn js_mount_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\.\s*mount\s*\(").unwrap())
}

fn js_style_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\.\s*style\s*\(").unwrap())
}

fn js_launcher_literal_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r#"\.\s*launcher\s*\(\s*["']([^"']+)["']"#).unwrap()
    })
}

fn js_launcher_call_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\.\s*launcher\s*\(\s*([^\s)])").unwrap())
}

fn py_receiver() -> &'static str {
    r"(?:_api|api|self\._api|self\.api|ctx)"
}

fn py_state_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(&format!(r"{}\s*\.\s*state\s*\(", py_receiver())).unwrap()
    })
}

fn py_accounts_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(&format!(
            r"{}\s*\.\s*(?:add_account|register_account_type|register_auth_provider)\s*\(",
            py_receiver()
        ))
        .unwrap()
    })
}

fn py_alias_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"(?m)^[ \t]*([A-Za-z_]\w*)[ \t]*=[ \t]*(?:self\.)?(?:_api|api|ctx)[ \t]*\.[ \t]*launcher\b",
        )
        .unwrap()
    })
}

fn py_alias_getattr_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r#"(?m)^[ \t]*([A-Za-z_]\w*)[ \t]*=[ \t]*getattr\([ \t]*(?:self\.)?(?:_api|api|ctx)[ \t]*,[ \t]*["']launcher["']"#,
        )
        .unwrap()
    })
}

fn py_direct_launcher_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(&format!(
            r"{}\s*\.\s*launcher\s*\.\s*([A-Za-z_]\w*)\s*\(",
            py_receiver()
        ))
        .unwrap()
    })
}

fn read_analysis_source(path: &str) -> Option<String> {
    let target = Path::new(path);
    let meta = fs::metadata(target).ok()?;
    if !meta.is_file() || meta.len() > 4 * 1024 * 1024 {
        return None;
    }
    let bytes = fs::read(target).ok()?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

fn add_method_permission(needed: &mut BTreeSet<String>, method: &str) {
    let permission = permission_for_method(method);
    if !permission.is_empty() && permission != ADMIN_PERMISSION {
        needed.insert(permission.to_string());
    }
}

/// Permissions a plugin's Python/UI code appears to call, plus whether the
/// static scan was confident (no unreadable file, no dynamic dispatch).
fn analyze_permissions(
    python_path: Option<&str>,
    ui_path: Option<&str>,
) -> (BTreeSet<String>, bool) {
    let mut needed = BTreeSet::new();
    let mut analyzed = true;
    if let Some(path) = ui_path.filter(|value| !value.trim().is_empty()) {
        match read_analysis_source(path) {
            None => analyzed = false,
            Some(source) => {
                let source = strip_js_source(&source);
                if js_state_re().is_match(&source) {
                    needed.insert("state".to_string());
                }
                if js_mount_re().is_match(&source) {
                    needed.insert("ui.mount".to_string());
                }
                if js_style_re().is_match(&source) {
                    needed.insert("ui.style".to_string());
                }
                for capture in js_launcher_literal_re().captures_iter(&source) {
                    if let Some(method) = capture.get(1) {
                        add_method_permission(&mut needed, method.as_str());
                    }
                }
                for capture in js_launcher_call_re().captures_iter(&source) {
                    let first = capture.get(1).map(|m| m.as_str()).unwrap_or("");
                    if !matches!(first, "\"" | "'" | "`") {
                        analyzed = false;
                    }
                }
            }
        }
    }
    if let Some(path) = python_path.filter(|value| !value.trim().is_empty()) {
        match read_analysis_source(path) {
            None => analyzed = false,
            Some(source) => {
                let source = strip_python_source(&source);
                if py_state_re().is_match(&source) {
                    needed.insert("state".to_string());
                }
                if py_accounts_re().is_match(&source) {
                    needed.insert("accounts.manage".to_string());
                }
                let mut aliases: BTreeSet<String> = BTreeSet::new();
                for capture in py_alias_re().captures_iter(&source) {
                    if let Some(name) = capture.get(1) {
                        aliases.insert(name.as_str().to_string());
                    }
                }
                for capture in py_alias_getattr_re().captures_iter(&source) {
                    if let Some(name) = capture.get(1) {
                        aliases.insert(name.as_str().to_string());
                    }
                }
                for capture in py_direct_launcher_re().captures_iter(&source) {
                    if let Some(method) = capture.get(1) {
                        add_method_permission(&mut needed, method.as_str());
                    }
                }
                for alias in &aliases {
                    let escaped = regex::escape(alias);
                    let call_pattern =
                        format!(r"\b{escaped}\s*\.\s*([A-Za-z_]\w*)\s*\(");
                    if let Ok(pattern) = Regex::new(&call_pattern) {
                        for capture in pattern.captures_iter(&source) {
                            if let Some(method) = capture.get(1) {
                                add_method_permission(&mut needed, method.as_str());
                            }
                        }
                    }
                    let attr_pattern = format!(r"\b{escaped}\s*\.\s*([A-Za-z_]\w*)\b");
                    if let Ok(pattern) = Regex::new(&attr_pattern) {
                        for capture in pattern.captures_iter(&source) {
                            let Some(attr) = capture.get(1) else { continue };
                            let permission = match attr.as_str() {
                                "_accounts" | "_account_by_id" | "_active_account" => {
                                    Some("accounts.read")
                                }
                                "_upsert_account" | "_update_account" | "_save" => {
                                    Some("accounts.manage")
                                }
                                "_running_slugs" | "language" => Some("state"),
                                _ => None,
                            };
                            if let Some(permission) = permission {
                                needed.insert(permission.to_string());
                            }
                        }
                    }
                }
                let mut targets: Vec<String> =
                    aliases.iter().map(|alias| regex::escape(alias)).collect();
                targets.push(r"(?:self\.)?(?:_api|api|ctx)".to_string());
                targets.push(r"_host\s*\(\s*\)".to_string());
                for target in targets {
                    let pattern = format!(
                        r#"getattr\s*\(\s*{target}\s*,\s*[^"'\s)]"#
                    );
                    if let Ok(regex) = Regex::new(&pattern) {
                        if regex.is_match(&source) {
                            analyzed = false;
                            break;
                        }
                    }
                }
            }
        }
    }
    (needed, analyzed)
}

fn fill_manifest_analysis(entry: &mut Value) {
    let python = entry.get("_python").and_then(Value::as_str);
    let ui = entry.get("_ui").and_then(Value::as_str);
    let (needed_set, analyzed) = analyze_permissions(python, ui);
    let needed: Vec<Value> = PERMISSIONS
        .iter()
        .filter(|name| needed_set.contains(**name))
        .map(|name| Value::String((*name).to_string()))
        .collect();
    let requested = string_list(entry.get("permissions"));
    let unused: Vec<Value> = if analyzed {
        PERMISSIONS
            .iter()
            .filter(|name| requested.contains(**name) && !needed_set.contains(**name))
            .map(|name| Value::String((*name).to_string()))
            .collect()
    } else {
        Vec::new()
    };
    let undeclared: Vec<Value> = if analyzed {
        PERMISSIONS
            .iter()
            .filter(|name| needed_set.contains(**name) && !requested.contains(**name))
            .map(|name| Value::String((*name).to_string()))
            .collect()
    } else {
        Vec::new()
    };
    if let Some(map) = entry.as_object_mut() {
        map.insert("needed_permissions".to_string(), Value::Array(needed));
        map.insert("permissions_analyzed".to_string(), json!(analyzed));
        map.insert("unused_permissions".to_string(), Value::Array(unused));
        map.insert(
            "undeclared_permissions".to_string(),
            Value::Array(undeclared),
        );
    }
}

pub fn read_manifest_json(folder: &str) -> String {
    match read_manifest(Path::new(folder)) {
        Some(entry) => entry.to_string(),
        None => "null".to_string(),
    }
}

/// Manifests inside one plugin folder, sorted by folder name.
fn scan(folder: &str) -> Vec<Value> {
    let folder = Path::new(folder);
    if !folder.is_dir() {
        return Vec::new();
    }
    let Ok(read) = fs::read_dir(folder) else {
        return Vec::new();
    };
    let mut entries: Vec<PathBuf> = read
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.is_dir() && !folder_name(path).starts_with('.'))
        .collect();
    entries.sort_by_key(|path| folder_name(path).to_lowercase());
    entries.iter().filter_map(|path| read_manifest(path)).collect()
}

pub fn scan_json(folder: &str) -> String {
    Value::Array(scan(folder)).to_string()
}

#[cfg(windows)]
mod dpapi {
    use std::ptr;

    #[repr(C)]
    struct DataBlob {
        cb_data: u32,
        pb_data: *mut u8,
    }

    #[link(name = "crypt32")]
    extern "system" {
        fn CryptProtectData(
            data_in: *const DataBlob,
            description: *const u16,
            entropy: *const DataBlob,
            reserved: *mut core::ffi::c_void,
            prompt: *mut core::ffi::c_void,
            flags: u32,
            data_out: *mut DataBlob,
        ) -> i32;
        fn CryptUnprotectData(
            data_in: *const DataBlob,
            description: *mut *mut u16,
            entropy: *const DataBlob,
            reserved: *mut core::ffi::c_void,
            prompt: *mut core::ffi::c_void,
            flags: u32,
            data_out: *mut DataBlob,
        ) -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn LocalFree(ptr: *mut core::ffi::c_void) -> *mut core::ffi::c_void;
    }

    // Same entropy as nexi/secret_store.py, so both backends can unseal the
    // same value when the launcher switches between them.
    const ENTROPY: &[u8] = b"nexi-launcher/accounts/v1";
    const UI_FORBIDDEN: u32 = 0x1;

    fn blob(data: &[u8]) -> (DataBlob, Vec<u8>) {
        let mut copy = data.to_vec();
        let out = DataBlob {
            cb_data: copy.len() as u32,
            pb_data: copy.as_mut_ptr(),
        };
        (out, copy)
    }

    pub fn protect(data: &[u8]) -> Option<Vec<u8>> {
        let (input, _keep) = blob(data);
        let (entropy, _keep_entropy) = blob(ENTROPY);
        let mut output = DataBlob { cb_data: 0, pb_data: ptr::null_mut() };
        let ok = unsafe {
            CryptProtectData(
                &input,
                ptr::null(),
                &entropy,
                ptr::null_mut(),
                ptr::null_mut(),
                UI_FORBIDDEN,
                &mut output,
            )
        };
        if ok == 0 || output.pb_data.is_null() {
            return None;
        }
        let result = unsafe { std::slice::from_raw_parts(output.pb_data, output.cb_data as usize) }.to_vec();
        unsafe { LocalFree(output.pb_data as *mut core::ffi::c_void) };
        Some(result)
    }

    pub fn unprotect(data: &[u8]) -> Option<Vec<u8>> {
        let (input, _keep) = blob(data);
        let (entropy, _keep_entropy) = blob(ENTROPY);
        let mut output = DataBlob { cb_data: 0, pb_data: ptr::null_mut() };
        let ok = unsafe {
            CryptUnprotectData(
                &input,
                ptr::null_mut(),
                &entropy,
                ptr::null_mut(),
                ptr::null_mut(),
                UI_FORBIDDEN,
                &mut output,
            )
        };
        if ok == 0 || output.pb_data.is_null() {
            return None;
        }
        let result = unsafe { std::slice::from_raw_parts(output.pb_data, output.cb_data as usize) }.to_vec();
        unsafe { LocalFree(output.pb_data as *mut core::ffi::c_void) };
        Some(result)
    }
}

fn seal_grants(grants: &Value) -> String {
    let text = grants.to_string();
    #[cfg(windows)]
    {
        if let Some(blob) = dpapi::protect(text.as_bytes()) {
            return format!("enc:v1:{}", BASE64.encode(blob));
        }
    }
    text
}

fn unseal_grants(blob: &str) -> Value {
    #[cfg(windows)]
    if let Some(rest) = blob.strip_prefix("enc:v1:") {
        return BASE64
            .decode(rest)
            .ok()
            .and_then(|bytes| dpapi::unprotect(&bytes))
            .and_then(|bytes| String::from_utf8(bytes).ok())
            .and_then(|text| serde_json::from_str::<Value>(&text).ok())
            .unwrap_or(Value::Null);
    }
    serde_json::from_str::<Value>(blob).unwrap_or(Value::Null)
}

fn read_json(path: &Path) -> Value {
    fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .unwrap_or(Value::Null)
}

fn disabled_set(state: &Value) -> BTreeSet<String> {
    string_list(state.get("disabled"))
}

pub fn disabled_ids(state_path: &str) -> String {
    let state = read_json(Path::new(state_path));
    let ids: Vec<String> = disabled_set(&state).into_iter().collect();
    Value::Array(ids.into_iter().map(Value::String).collect()).to_string()
}

/// ``{"id": [permission, ...]}`` saved (sealed on Windows) in ``plugins.json``.
/// A plain ``permissions`` object written by hand is deliberately ignored.
pub fn permissions_from_state(state_path: &str) -> Value {
    let state = read_json(Path::new(state_path));
    match state.get("permissions_sealed") {
        Some(Value::String(blob)) => match unseal_grants(blob) {
            Value::Object(map) => Value::Object(map),
            _ => Value::Object(Map::new()),
        },
        _ => Value::Object(Map::new()),
    }
}

/// Save the granted permissions of one plugin in ``plugins.json``.
pub fn write_grants(state_path: &str, ident: &str, perms_json: &str) -> bool {
    let perms: Vec<String> = serde_json::from_str::<Value>(perms_json)
        .ok()
        .map(|value| string_list(Some(&value)).into_iter().collect())
        .unwrap_or_default();
    let mut state = match read_json(Path::new(state_path)) {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    let mut table = match permissions_from_state(state_path) {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    let clean: Vec<Value> = normalize_permissions(&perms)
        .into_iter()
        .map(Value::String)
        .collect();
    if clean.is_empty() {
        table.remove(ident);
    } else {
        table.insert(ident.to_string(), Value::Array(clean));
    }
    state.remove("permissions");
    if table.is_empty() {
        state.remove("permissions_sealed");
    } else {
        state.insert(
            "permissions_sealed".to_string(),
            Value::String(seal_grants(&Value::Object(table))),
        );
    }
    match serde_json::to_string_pretty(&Value::Object(state)) {
        Ok(text) => atomic_write_text(state_path, &text),
        Err(_) => false,
    }
}

pub fn write_disabled(state_path: &str, disabled_json: &str) -> bool {
    let ids = serde_json::from_str::<Value>(disabled_json)
        .ok()
        .map(|value| string_list(Some(&value)))
        .unwrap_or_default();
    let mut state = match read_json(Path::new(state_path)) {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    let items: Vec<Value> = ids.into_iter().map(Value::String).collect();
    state.insert("disabled".to_string(), Value::Array(items));
    match serde_json::to_string_pretty(&Value::Object(state)) {
        Ok(text) => atomic_write_text(state_path, &text),
        Err(_) => false,
    }
}

fn copy_tree(from: &Path, to: &Path) -> std::io::Result<()> {
    fs::create_dir_all(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let target = to.join(entry.file_name());
        let meta = match fs::symlink_metadata(entry.path()) {
            Ok(meta) => meta,
            Err(_) => continue,
        };
        if meta.is_dir() {
            copy_tree(&entry.path(), &target)?;
        } else if fs::copy(entry.path(), &target).is_err() {
            continue;
        }
    }
    Ok(())
}

/// Copy optional plugins into the user's folder, switched off once.
pub fn install_optional(optional_root: &str, root: &str, state_path: &str) -> bool {
    let optional_root = Path::new(optional_root);
    if !optional_root.is_dir() {
        return false;
    }
    let root = Path::new(root);
    let state_path = Path::new(state_path);
    let mut state = match read_json(state_path) {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    let mut installed = string_list(state.get("optional_installed"));
    let mut disabled = disabled_set(&Value::Object(state.clone()));
    let mut existing: HashSet<String> = HashSet::new();
    if let Ok(read) = fs::read_dir(root) {
        for entry in read.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            if let Some(manifest) = read_manifest(&path) {
                if manifest.get("valid") == Some(&Value::Bool(true)) {
                    if let Some(ident) = manifest.get("id").and_then(Value::as_str) {
                        existing.insert(ident.to_string());
                    }
                }
            }
        }
    }
    let Ok(read) = fs::read_dir(optional_root) else {
        return false;
    };
    let mut folders: Vec<PathBuf> = read
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.is_dir())
        .collect();
    folders.sort_by_key(|path| folder_name(path));
    let mut changed = false;
    for folder in folders {
        let Some(manifest) = read_manifest(&folder) else {
            continue;
        };
        if manifest.get("valid") != Some(&Value::Bool(true)) {
            continue;
        }
        let ident = manifest
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if ident.is_empty() {
            continue;
        }
        if installed.contains(&ident) || existing.contains(&ident) {
            if !installed.contains(&ident) {
                installed.insert(ident);
                changed = true;
            }
            continue;
        }
        let target = root.join(folder_name(&folder));
        if !target.exists() {
            if copy_tree(&folder, &target).is_err() {
                continue;
            }
            disabled.insert(ident.clone());
        }
        installed.insert(ident);
        changed = true;
    }
    if changed {
        let items: Vec<Value> = disabled.iter().cloned().map(Value::String).collect();
        state.insert("disabled".to_string(), Value::Array(items));
        let items: Vec<Value> = installed.iter().cloned().map(Value::String).collect();
        state.insert("optional_installed".to_string(), Value::Array(items));
        if let Ok(text) = serde_json::to_string_pretty(&Value::Object(state)) {
            let _ = atomic_write_text(&path_string(state_path), &text);
        }
    }
    changed
}

/// Read every manifest without importing plugin code.
pub fn discover(root: &str, builtin_root: &str, optional_root: &str, state_path: &str) -> String {
    let _ = fs::create_dir_all(Path::new(root));
    install_optional(optional_root, root, state_path);
    let mut found: Vec<Value> = Vec::new();
    let mut index: HashMap<String, usize> = HashMap::new();
    for (base, builtin) in [(builtin_root, true), (root, false)] {
        for mut manifest in scan(base) {
            manifest["builtin"] = json!(builtin);
            let ident = manifest
                .get("id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let key = if ident.is_empty() {
                format!(
                    "?{}",
                    manifest
                        .get("folder")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                )
            } else {
                ident
            };
            if let Some(&position) = index.get(&key) {
                let previous_builtin =
                    found[position].get("builtin") == Some(&Value::Bool(true));
                if builtin && !previous_builtin {
                    found[position] = manifest;
                }
                continue;
            }
            index.insert(key, found.len());
            found.push(manifest);
        }
    }
    Value::Array(found).to_string()
}

fn public_account_types(manifest: &Value) -> Vec<Value> {
    let mut found = Vec::new();
    if let Some(Value::Array(items)) = manifest.get("account_types") {
        for item in items {
            let label = item.get("label").and_then(Value::as_str).unwrap_or("");
            found.push(json!({
                "id": item.get("id").cloned().unwrap_or(Value::Null),
                "label": label,
            }));
        }
    }
    found
}

/// The page-facing view of one manifest.
pub fn public(
    manifest_json: &str,
    disabled_json: &str,
    actions_json: &str,
    error: &str,
    grants_json: &str,
) -> String {
    let manifest: Value = serde_json::from_str(manifest_json).unwrap_or(Value::Null);
    if !manifest.is_object() {
        return "null".to_string();
    }
    let text_field = |key: &str| {
        manifest
            .get(key)
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    };
    let ident = text_field("id");
    let valid = manifest.get("valid") == Some(&Value::Bool(true));
    let disabled = serde_json::from_str::<Value>(disabled_json)
        .ok()
        .map(|value| string_list(Some(&value)))
        .unwrap_or_default();
    let grants: Value = serde_json::from_str(grants_json).unwrap_or(Value::Null);
    let requested = requested_permissions(&manifest);
    let effective = effective_permissions(&manifest, &grants);
    let missing: Vec<Value> = PERMISSIONS
        .iter()
        .filter(|name| requested.contains(**name) && !effective.contains(**name))
        .map(|name| Value::String((*name).to_string()))
        .collect();
    let enabled = valid && !disabled.contains(&ident) && missing.is_empty();
    let mut actions: Vec<Value> = Vec::new();
    if enabled && !ident.is_empty() {
        if let Value::Object(map) = serde_json::from_str::<Value>(actions_json).unwrap_or(Value::Null)
        {
            let mut names: Vec<&String> = map.keys().collect();
            names.sort();
            for name in names {
                let description = map.get(name).and_then(Value::as_str).unwrap_or("");
                actions.push(json!({"name": name, "description": description}));
            }
        }
    }
    let name = {
        let value = text_field("name");
        if value.is_empty() {
            text_field("folder")
        } else {
            value
        }
    };
    let has = |key: &str| manifest.get(key).map(|value| !value.is_null()).unwrap_or(false);
    let needed = string_list(manifest.get("needed_permissions"));
    let analyzed = manifest.get("permissions_analyzed") == Some(&Value::Bool(true));
    let unused: Vec<Value> = if analyzed {
        PERMISSIONS
            .iter()
            .filter(|name| requested.contains(**name) && !needed.contains(**name))
            .map(|name| Value::String((*name).to_string()))
            .collect()
    } else {
        Vec::new()
    };
    let undeclared: Vec<Value> = if analyzed {
        PERMISSIONS
            .iter()
            .filter(|name| needed.contains(**name) && !requested.contains(**name))
            .map(|name| Value::String((*name).to_string()))
            .collect()
    } else {
        Vec::new()
    };
    let stored_error = text_field("error");
    let error_text = if error.is_empty() { stored_error } else { error.to_string() };
    let entry = json!({
        "id": ident,
        "name": name,
        "version": text_field("version"),
        "description": text_field("description"),
        "author": text_field("author"),
        "homepage": text_field("homepage"),
        "api": manifest.get("api").cloned().unwrap_or(json!(API_VERSION)),
        "folder": text_field("folder"),
        "path": text_field("_folder"),
        "valid": valid,
        "builtin": manifest.get("builtin") == Some(&Value::Bool(true)),
        "enabled": enabled,
        "has_ui": has("_ui"),
        "has_python": has("_python"),
        "panel": manifest
            .get("panel")
            .filter(|value| value.is_object())
            .cloned()
            .unwrap_or_else(|| json!({})),
        "avatar": image_data_url(manifest.get("_avatar").and_then(Value::as_str)),
        "i18n": manifest
            .get("i18n")
            .filter(|value| value.is_object())
            .cloned()
            .unwrap_or_else(|| json!({})),
        "account_types": public_account_types(&manifest),
        "permissions": PERMISSIONS
            .iter()
            .filter(|name| requested.contains(**name))
            .map(|name| Value::String((*name).to_string()))
            .collect::<Vec<Value>>(),
        "permissions_declared": manifest.get("permissions_declared") == Some(&Value::Bool(true)),
        "needed_permissions": PERMISSIONS
            .iter()
            .filter(|name| needed.contains(**name))
            .map(|name| Value::String((*name).to_string()))
            .collect::<Vec<Value>>(),
        "permissions_analyzed": analyzed,
        "unused_permissions": unused,
        "undeclared_permissions": undeclared,
        "granted_permissions": PERMISSIONS
            .iter()
            .filter(|name| effective.contains(**name))
            .map(|name| Value::String((*name).to_string()))
            .collect::<Vec<Value>>(),
        "missing_permissions": missing,
        "actions": actions,
        "error": error_text,
    });
    entry.to_string()
}

pub fn read_script(path: &str, max_bytes: u64) -> String {
    let path = Path::new(path);
    match fs::metadata(path) {
        Err(error) => json!({"ok": false, "error": format!("Could not read the script: {error}")})
            .to_string(),
        Ok(meta) if meta.len() > max_bytes => {
            json!({"ok": false, "error": "The UI script is too large."}).to_string()
        }
        Ok(_) => match fs::read(path) {
            Err(error) => {
                json!({"ok": false, "error": format!("Could not read the script: {error}")})
                    .to_string()
            }
            Ok(bytes) => {
                let text = String::from_utf8_lossy(&bytes);
                let text = text.strip_prefix('\u{feff}').unwrap_or(&text).to_string();
                json!({"ok": true, "js": text}).to_string()
            }
        },
    }
}

/// Drop avatar images older launcher versions copied to the data dir.
pub fn remove_avatar_files(avatars_root: &str, ident: &str) -> bool {
    let Ok(read) = fs::read_dir(Path::new(avatars_root)) else {
        return false;
    };
    let prefix = format!("{}.", ident);
    let mut ok = true;
    for entry in read.flatten() {
        let path = entry.path();
        if !folder_name(&path).starts_with(&prefix) || !is_avatar_path(&path) {
            continue;
        }
        if path.is_file() && fs::remove_file(&path).is_err() {
            ok = false;
        }
    }
    ok
}

/// Per-user data folder for a bundled plugin, migrating a legacy one once.
pub fn builtin_data_dir(data_dir: &str, ident: &str, folder: Option<&str>) -> String {
    let target = Path::new(data_dir).join("plugin-data").join(ident);
    if !target.exists() {
        if let Some(folder) = folder {
            let legacy = Path::new(folder).join("data");
            if legacy.is_dir() {
                let _ = copy_tree(&legacy, &target);
            }
        }
    }
    let _ = fs::create_dir_all(&target);
    path_string(&target)
}
