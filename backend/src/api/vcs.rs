//! Build version control bridged to the page (port of ``VcsApi``).
//! The snapshot engine itself lives in ``native/src/snapshots.rs``.

use std::cell::{Cell, RefCell};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{json, Map, Value};

use super::{arg, arg_str};
use crate::instances;
use crate::logging;
use crate::snapshots;
use crate::state::{self, AppState};
use crate::util;

thread_local! {
    static AUTO_BACKUP_PAUSED: Cell<bool> = const { Cell::new(false) };
    /// Snapshot created (or already at head) before the API call currently
    /// being dispatched. ``dispatch`` takes it and exposes it as
    /// ``backup_id`` in the response so the status bar can offer a rollback.
    static LAST_BACKUP_ID: RefCell<Option<String>> = const { RefCell::new(None) };
}

fn remember_backup_id(id: &str) {
    let trimmed = id.trim();
    if !trimmed.is_empty() {
        LAST_BACKUP_ID.with(|slot| *slot.borrow_mut() = Some(trimmed.to_string()));
    }
}

pub fn take_backup_id() -> Option<String> {
    LAST_BACKUP_ID.with(|slot| slot.borrow_mut().take())
}

pub fn clear_backup_id() {
    LAST_BACKUP_ID.with(|slot| *slot.borrow_mut() = None);
}

/// Pauses automatic pre-change backups on the current thread while a batch
/// operation runs under a single backup. Restores the previous state on drop.
pub struct AutoBackupPause {
    previous: bool,
}

impl Drop for AutoBackupPause {
    fn drop(&mut self) {
        AUTO_BACKUP_PAUSED.with(|flag| flag.set(self.previous));
    }
}

/// Suppress nested automatic backups until the returned guard is dropped.
pub fn pause_auto_backup() -> AutoBackupPause {
    let previous = AUTO_BACKUP_PAUSED.with(|flag| {
        let previous = flag.get();
        flag.set(true);
        previous
    });
    AutoBackupPause { previous }
}

fn find_instance(core: &crate::state::Core, slug: &str) -> Option<(Value, String, PathBuf)> {
    let instance = if slug.is_empty() {
        core.active_instance_index().map(|index| core.instances[index].clone())
    } else {
        core.instances
            .iter()
            .find(|item| util::str_of(item.get("_slug")) == slug)
            .cloned()
    }?;
    let slug_value = util::str_of(instance.get("_slug"));
    let root = PathBuf::from(util::str_of(instance.get("_root")));
    Some((instance, slug_value, root))
}

fn current_profile_payload(root: &Path) -> Value {
    let Some(Value::Object(data)) = util::read_json(&root.join("instance.json")) else {
        return json!({});
    };
    let mut map = Map::new();
    for (key, value) in data {
        if !key.starts_with('_') {
            map.insert(key, value);
        }
    }
    Value::Object(map)
}

/// Data needed to recreate content that later goes missing: the profile
/// settings and the mods/packs bookkeeping. Worlds and other runtime folders
/// are deliberately not part of it.
fn content_recipe(root: &Path) -> Value {
    let profile = current_profile_payload(root);
    let mods = util::read_json(&root.join("installed_mods.json")).unwrap_or_else(|| json!({}));
    let packs = util::read_json(&root.join("installed_packs.json")).unwrap_or_else(|| json!({}));
    json!({
        "profile": profile,
        "mods": mods,
        "packs": packs,
    })
}

/// Profile settings without the volatile runtime counters: two profiles with
/// the same settings are the same build even if the game was launched since.
fn stable_profile_payload(root: &Path) -> Value {
    let mut payload = current_profile_payload(root);
    if let Value::Object(map) = &mut payload {
        for key in ["created", "last_played", "playtime", "shared"] {
            map.remove(key);
        }
    }
    payload
}

fn build_changed_since(root: &Path, head: &str) -> bool {
    let root_text = root.to_string_lossy().to_string();
    let status: Value =
        serde_json::from_str(&snapshots::status(&root_text, head)).unwrap_or_else(|_| json!({}));
    if util::value_as_i64(status.get("total")).unwrap_or(0) > 0 {
        return true;
    }
    let manifest_text = snapshots::read_manifest(&root_text, head);
    if manifest_text == "None" {
        return true;
    }
    let manifest: Value = serde_json::from_str(&manifest_text).unwrap_or_else(|_| json!({}));
    let mut stored = manifest
        .get("profile")
        .cloned()
        .unwrap_or_else(|| json!({}));
    if let Value::Object(map) = &mut stored {
        for key in ["created", "last_played", "playtime", "shared"] {
            map.remove(key);
        }
    }
    stored != stable_profile_payload(root)
}

/// Create an automatic snapshot of a build before it is changed.
///
/// When the current build already matches the newest saved version (and its
/// profile metadata) the existing version is the backup, so no duplicate is
/// written. Returns ``true`` when a new backup was created.
pub fn auto_backup_before(
    root: &Path,
    action: &str,
    label: &str,
    details: Value,
) -> Result<bool, String> {
    if AUTO_BACKUP_PAUSED.with(|flag| flag.get()) {
        return Ok(false);
    }
    if !root.join("minecraft").is_dir() && !root.join("instance.json").is_file() {
        return Ok(false);
    }
    let root_text = root.to_string_lossy().to_string();
    let index: Value =
        serde_json::from_str(&snapshots::read_index(&root_text)).unwrap_or_else(|_| json!({}));
    let head = util::str_of(index.get("head"));
    if !head.is_empty() && !build_changed_since(root, &head) {
        // The newest saved version already matches the build on disk, so it is
        // the rollback point for the change that is about to happen.
        remember_backup_id(&head);
        return Ok(false);
    }
    let label = label.trim();
    let message = if label.is_empty() {
        format!("Before {action}")
    } else {
        format!("Before {label}")
    };
    let metadata = json!({
        "kind": "auto-backup",
        "action": action,
        "label": label,
        "details": details,
        "recipe": content_recipe(root),
    });
    let entry_text =
        snapshots::create_snapshot_with_metadata(&root_text, &message, &metadata.to_string())?;
    if let Ok(entry) = serde_json::from_str::<Value>(&entry_text) {
        remember_backup_id(&util::str_of(entry.get("id")));
    }
    logging::info(
        "vcs",
        &format!("auto backup before {action}: {message}"),
    );
    Ok(true)
}

/// Best-effort variant for endpoints that cannot fail because of a backup.
pub fn auto_backup_quiet(root: &Path, action: &str, label: &str, details: Value) {
    if let Err(error) = auto_backup_before(root, action, label, details) {
        logging::warn(
            "vcs",
            &format!("auto backup before {action} failed: {error}"),
        );
    }
}

/// Human label for build-changing bridge methods that get an automatic
/// pre-change snapshot from the dispatcher.
fn method_backup_label(method: &str) -> Option<&'static str> {
    Some(match method {
        "content_install" => "installing content",
        "content_uninstall" => "removing content",
        "content_update" => "updating content",
        "pack_install" => "installing a resource pack",
        "pack_uninstall" => "removing a resource pack",
        "pack_update" => "updating a resource pack",
        "profile_file_write" => "saving a file",
        "profile_file_create" => "creating a file",
        "profile_file_mkdir" => "creating a folder",
        "profile_file_rename" => "renaming a file",
        "profile_file_delete" => "deleting a file",
        "profile_file_import" => "importing files",
        "profile_file_undo" => "undoing a file change",
        "profile_file_redo" => "redoing a file change",
        "profile_trash_restore" => "restoring a file",
        "loader_install" => "installing a loader",
        "packs_save" => "saving packs",
        "pack_action" => "changing a resource pack",
        "pack_toggle" => "toggling a resource pack",
        "modpack_update" => "updating the modpack",
        "servers_save" => "saving the server list",
        "optimize_apply" => "applying optimization",
        "optimize_disable" => "disabling optimization",
        "update_instance" => "changing the profile version",
        "verify_files" => "verifying game files",
        "mods_fix_conflicts" => "fixing mod conflicts",
        "apply_game_defaults" => "writing game defaults",
        "instance_set_java_args" => "changing Java arguments",
        "instance_apply_jvm" => "changing JVM flags",
        "instance_set_auto_backup" => "changing the backup option",
        "instance_set_account" => "changing the profile account",
        "instance_optimize" => "optimizing the profile",
        "set_ram" => "changing the profile memory",
        "set_game_defaults" => "changing the game defaults",
        "mods_ignore_conflict" => "ignoring a mod conflict",
        "crash_fix" => "fixing a launch problem",
        "crash_apply" => "applying crash fixes",
        "clear_profile_icon" => "removing the profile icon",
        "clear_profile_banner" => "removing the profile banner",
        "shared_sync" => "syncing the shared build",
        _ => return None,
    })
}

/// Index of the argument that holds the profile slug for methods whose
/// endpoint accepts one. Methods not listed act on the active profile.
fn method_slug_arg(method: &str) -> Option<usize> {
    Some(match method {
        "content_install" | "content_update" | "pack_install" | "pack_update" => 6,
        "content_uninstall" | "pack_uninstall" => 3,
        "mods_install" | "mods_update" | "mods_change_version" => 5,
        "mods_uninstall" | "mods_toggle" | "mods_ignore_conflict"
        | "mods_install_missing" => 2,
        "mods_update_all" | "mods_fix_apply" | "crash_fix" | "crash_apply" => 1,
        "packs_save" | "pack_action" | "pack_toggle" | "modpack_update"
        | "servers_save" => 0,
        "mods_fix_conflicts" => 1,
        _ => return None,
    })
}

/// Create a pre-change snapshot when the dispatched method is known to change
/// build files. No-op for everything else.
pub fn auto_backup_for_method(state: &Arc<AppState>, method: &str, args: &[Value]) {
    let Some(label) = method_backup_label(method) else {
        return;
    };
    if method == "pack_action" && arg_str_at(args, 2) == "open" {
        return;
    }
    // Custom Java is a launcher-wide setting outside the profile snapshot, so
    // a rollback point for it would not undo anything.
    if method == "crash_fix" && arg_str_at(args, 0) == "reset_java" {
        return;
    }
    if method == "content_install" && arg_str_at(args, 0) == "modpack" {
        // Modpacks are installed as new profiles, not into the active build.
        return;
    }
    let requested_slug = method_slug_arg(method)
        .map(|index| arg_str_at(args, index))
        .unwrap_or_default();
    let root = {
        let core = state.core.lock().unwrap();
        find_instance(&core, &requested_slug)
            .map(|(_, _, root)| root)
            .or_else(|| {
                core.active_instance_index()
                    .map(|index| PathBuf::from(util::str_of(core.instances[index].get("_root"))))
            })
    };
    let Some(root) = root else {
        return;
    };
    auto_backup_quiet(
        &root,
        method,
        label,
        json!({"method": method}),
    );
}

fn arg_str_at(args: &[Value], index: usize) -> String {
    args.get(index).map(|value| util::str_of(Some(value))).unwrap_or_default()
}

fn payload(app: &Arc<AppState>, slug: &str, include_status: bool) -> Value {
    let core = app.core.lock().unwrap();
    let Some((_instance, slug_value, root)) = find_instance(&core, slug) else {
        return json!({
            "ok": false,
            "error": "Select a profile first.",
            "snapshots": [],
            "changes": {"total": 0, "counts": {}, "files": [], "truncated": false},
            "head": "",
        });
    };
    let mut data: Value =
        serde_json::from_str(&snapshots::state(&root.to_string_lossy(), include_status))
            .unwrap_or_else(|_| json!({}));
    let folder = core.vcs_folder.clone();
    let folder_ok = !folder.is_empty() && Path::new(&folder).is_dir();
    if let Value::Object(map) = &mut data {
        map.insert("ok".into(), json!(true));
        map.insert("slug".into(), json!(slug_value));
        map.insert("folder".into(), json!(folder));
        map.insert("folder_ok".into(), json!(folder_ok));
    }
    data
}

pub fn vcs_state(app: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    Ok(payload(app, &arg_str(args, 0), true))
}

pub fn vcs_diff(app: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let base_id = arg_str(args, 0);
    let target_id = arg_str(args, 1);
    let core = app.core.lock().unwrap();
    let Some((_instance, _slug, root)) = find_instance(&core, "") else {
        return Ok(json!({"ok": false, "error": "Select a profile first."}));
    };
    match snapshots::diff_snapshots(&root.to_string_lossy(), &base_id, &target_id, 2000) {
        Ok(text) => {
            let diff: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
            Ok(json!({"ok": true, "base": base_id, "target": target_id, "diff": diff}))
        }
        Err(error) => Ok(json!({"ok": false, "error": error})),
    }
}

pub fn vcs_snapshot(app: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let message = arg_str(args, 0);
    let (slug, root) = {
        let core = app.core.lock().unwrap();
        let Some((_instance, slug, root)) = find_instance(&core, "") else {
            return Ok(json!({"ok": false, "error": "Select a profile first."}));
        };
        (slug, root)
    };
    let entry_text = match snapshots::create_snapshot(&root.to_string_lossy(), &message) {
        Ok(text) => text,
        Err(error) => {
            logging::warn("vcs", &format!("snapshot failed for {slug:?}: {error}"));
            return Ok(json!({"ok": false, "error": format!("Could not save the version: {error}")}));
        }
    };
    let entry: Value = serde_json::from_str(&entry_text).unwrap_or_else(|_| json!({}));
    let count = util::value_as_i64(entry.get("files")).unwrap_or(0);
    let label = {
        let text = util::str_of(entry.get("message"));
        if text.is_empty() { "Snapshot".to_string() } else { text }
    };
    logging::info(
        "vcs",
        &format!(
            "snapshot: profile={slug:?} id={} files={count}",
            util::str_of(entry.get("id"))
        ),
    );
    let state_value = super::profiles::state(app);
    Ok(json!({
        "ok": true,
        "message": format!("Saved \"{label}\" - {count} file{}.", if count == 1 { "" } else { "s" }),
        "vcs": payload(app, &slug, true),
        "state": state_value,
    }))
}

pub fn vcs_restore(app: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let snapshot_id = arg_str(args, 0);
    let requested_slug = arg_str(args, 1);
    let (slug, root, manifest_text) = {
        let core = app.core.lock().unwrap();
        let Some((_instance, mut found_slug, mut found_root)) = find_instance(&core, &requested_slug) else {
            return Ok(json!({"ok": false, "error": "Select a profile first."}));
        };
        let mut manifest = snapshots::read_manifest(&found_root.to_string_lossy(), &snapshot_id);
        if manifest == "None" && requested_slug.is_empty() {
            // The change may belong to a profile the user switched away from;
            // snapshots are unique, so restore the profile that owns it.
            for instance in &core.instances {
                let other_slug = util::str_of(instance.get("_slug"));
                if other_slug == found_slug {
                    continue;
                }
                let other_root = util::str_of(instance.get("_root"));
                if other_root.is_empty() {
                    continue;
                }
                let candidate = snapshots::read_manifest(&other_root, &snapshot_id);
                if candidate != "None" {
                    found_slug = other_slug;
                    found_root = PathBuf::from(other_root);
                    manifest = candidate;
                    break;
                }
            }
        }
        (found_slug, found_root, manifest)
    };
    if manifest_text == "None" {
        return Ok(json!({"ok": false, "error": "That version was not found."}));
    }
    let target: Value = serde_json::from_str(&manifest_text).unwrap_or_else(|_| json!({}));
    let root_text = root.to_string_lossy().to_string();
    let index: Value = serde_json::from_str(&snapshots::read_index(&root_text)).unwrap_or_else(|_| json!({}));
    let head = util::str_of(index.get("head"));
    let mut auto_saved = false;
    if !head.is_empty() {
        let current: Value = serde_json::from_str(&snapshots::status(&root_text, &head)).unwrap_or_else(|_| json!({}));
        if util::value_as_i64(current.get("total")).unwrap_or(0) > 0 {
            let label = format!("restoring \"{}\"", util::str_of(target.get("message")));
            let message = format!("Before restoring \"{}\"", util::str_of(target.get("message")));
            let meta = json!({
                "kind": "auto-backup",
                "action": "vcs_restore",
                "label": label,
                "details": {"snapshot": snapshot_id},
                "recipe": content_recipe(&root),
            });
            match snapshots::create_snapshot_with_metadata(
                &root_text,
                &message,
                &meta.to_string(),
            ) {
                Ok(text) => {
                    auto_saved = true;
                    if let Ok(entry) = serde_json::from_str::<Value>(&text) {
                        remember_backup_id(&util::str_of(entry.get("id")));
                    }
                }
                Err(error) => logging::warn("vcs", &format!("pre-restore snapshot failed: {error}")),
            }
        } else {
            // The current build is already the newest saved version, so that
            // version is what undoes this restore.
            remember_backup_id(&head);
        }
    }
    let restored_text = match snapshots::restore_snapshot(&root_text, &snapshot_id) {
        Ok(text) => text,
        Err(error) => {
            logging::warn("vcs", &format!("snapshot restore failed for {slug:?}: {error}"));
            return Ok(json!({"ok": false, "error": error, "vcs": payload(app, &slug, true)}));
        }
    };
    let restored: Value = serde_json::from_str(&restored_text).unwrap_or_else(|_| json!({}));
    {
        let mut core = app.core.lock().unwrap();
        core.refresh_instances(Some(slug.clone()));
        // The memory box reads the global value, while the snapshot restores
        // the profile's own ``ram`` entry. Keep them in sync after a rollback.
        if core.selected_slug == slug {
            if let Some(ram) = core
                .instances
                .iter()
                .find(|item| util::str_of(item.get("_slug")) == slug)
                .and_then(|item| util::value_as_i64(item.get("ram")))
                .map(|ram| ram.clamp(crate::config::RAM_MIN, crate::config::RAM_MAX))
            {
                if ram != core.ram {
                    core.ram = ram;
                    core.save();
                }
            }
        }
    }
    let written = util::value_as_i64(restored.get("written")).unwrap_or(0);
    let removed = util::value_as_i64(restored.get("removed")).unwrap_or(0);
    let raw_label = util::str_of(target.get("message"));
    let label = if raw_label.is_empty() { "Version".to_string() } else { raw_label };
    let mut message = format!(
        "Restored \"{label}\" - {written} file{} written",
        if written == 1 { "" } else { "s" }
    );
    if removed > 0 {
        message.push_str(&format!(", {removed} removed"));
    }
    if auto_saved {
        message.push_str(" (the previous state was saved first)");
    }
    let state_value = super::profiles::state(app);
    Ok(json!({
        "ok": true,
        "message": format!("{message}."),
        "vcs": payload(app, &slug, true),
        "state": state_value,
    }))
}

pub fn vcs_delete(app: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let snapshot_id = arg_str(args, 0);
    let core = app.core.lock().unwrap();
    let Some((_instance, slug, root)) = find_instance(&core, "") else {
        return Ok(json!({"ok": false, "error": "Select a profile first."}));
    };
    drop(core);
    match snapshots::delete_snapshot(&root.to_string_lossy(), &snapshot_id) {
        Ok(_) => Ok(json!({
            "ok": true,
            "message": "Version deleted.",
            "vcs": payload(app, &slug, true),
        })),
        Err(error) => Ok(json!({
            "ok": false,
            "error": error,
            "vcs": payload(app, &slug, true),
        })),
    }
}

pub fn vcs_connect(app: &Arc<AppState>) -> Result<Value, String> {
    let home = crate::config::home_dir();
    let picked = match crate::dialog::pick_folder(
        "Choose a folder for build versions (for example Google Drive)",
    ) {
        Ok(path) => path,
        Err(error) => {
            return Ok(json!({
                "ok": false,
                "error": format!("Could not open the folder picker: {error}"),
            }));
        }
    };
    if picked.trim().is_empty() {
        return Ok(json!({
            "ok": false,
            "cancelled": true,
            "vcs": payload(app, "", true),
        }));
    }
    {
        let mut core = app.core.lock().unwrap();
        core.vcs_folder = picked.trim().to_string();
        core.save();
        logging::info("vcs", &format!("sync folder: {:?}", core.vcs_folder));
    }
    let state_value = super::profiles::state(app);
    let _ = home;
    Ok(json!({
        "ok": true,
        "message": format!("Versions will sync through {}.", picked.trim()),
        "vcs": payload(app, "", true),
        "state": state_value,
    }))
}

pub fn vcs_disconnect(app: &Arc<AppState>) -> Result<Value, String> {
    {
        let mut core = app.core.lock().unwrap();
        core.vcs_folder.clear();
        core.save();
    }
    let state_value = super::profiles::state(app);
    Ok(json!({
        "ok": true,
        "message": "Sync folder disconnected.",
        "vcs": payload(app, "", true),
        "state": state_value,
    }))
}

pub fn vcs_sync(app: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let requested = arg_str(args, 0);
    let core = app.core.lock().unwrap();
    let Some((_instance, slug, root)) = find_instance(&core, &requested) else {
        return Ok(json!({"ok": false, "error": "Select a profile first."}));
    };
    let folder = core.vcs_folder.clone();
    drop(core);
    if folder.is_empty() {
        return Ok(json!({"ok": false, "error": "Connect a sync folder first."}));
    }
    match snapshots::push_to_folder(&root.to_string_lossy(), &folder, &slug) {
        Ok(text) => {
            let result: Value = serde_json::from_str(&text).unwrap_or_else(|_| json!({}));
            let uploaded = util::value_as_i64(result.get("uploaded")).unwrap_or(0);
            let missing = util::value_as_i64(result.get("missing")).unwrap_or(0);
            let mut message = format!(
                "Uploaded {uploaded} version{} to the sync folder.",
                if uploaded == 1 { "" } else { "s" }
            );
            if missing > 0 {
                message.push_str(&format!(
                    " {missing} version(s) were skipped because their files are missing."
                ));
            }
            Ok(json!({"ok": true, "message": message, "vcs": payload(app, &slug, true)}))
        }
        Err(error) => Ok(json!({"ok": false, "error": error, "vcs": payload(app, &slug, true)})),
    }
}

pub fn vcs_pull(app: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let requested = arg_str(args, 0);
    let core = app.core.lock().unwrap();
    let Some((_instance, slug, root)) = find_instance(&core, &requested) else {
        return Ok(json!({"ok": false, "error": "Select a profile first."}));
    };
    let folder = core.vcs_folder.clone();
    drop(core);
    if folder.is_empty() {
        return Ok(json!({"ok": false, "error": "Connect a sync folder first."}));
    }
    match snapshots::pull_from_folder(&root.to_string_lossy(), &folder, &slug) {
        Ok(text) => {
            let result: Value = serde_json::from_str(&text).unwrap_or_else(|_| json!({}));
            let imported = util::value_as_i64(result.get("imported")).unwrap_or(0);
            let missing = util::value_as_i64(result.get("missing")).unwrap_or(0);
            let mut message = format!(
                "Imported {imported} version{} from the sync folder.",
                if imported == 1 { "" } else { "s" }
            );
            if missing > 0 {
                message.push_str(&format!(
                    " {missing} version(s) were skipped because their files are missing."
                ));
            }
            Ok(json!({"ok": true, "message": message, "vcs": payload(app, &slug, true)}))
        }
        Err(error) => Ok(json!({"ok": false, "error": error, "vcs": payload(app, &slug, true)})),
    }
}
