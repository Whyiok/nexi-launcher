//! Build version control bridged to the page (port of ``VcsApi``).
//! The snapshot engine itself lives in ``native/src/snapshots.rs``.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{json, Value};

use super::{arg, arg_str};
use crate::instances;
use crate::logging;
use crate::snapshots;
use crate::state::{self, AppState};
use crate::util;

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
    let (slug, root) = {
        let core = app.core.lock().unwrap();
        let Some((_instance, slug, root)) = find_instance(&core, "") else {
            return Ok(json!({"ok": false, "error": "Select a profile first."}));
        };
        (slug, root)
    };
    let root_text = root.to_string_lossy().to_string();
    let manifest_text = snapshots::read_manifest(&root_text, &snapshot_id);
    if manifest_text == "None" {
        return Ok(json!({"ok": false, "error": "That version was not found."}));
    }
    let target: Value = serde_json::from_str(&manifest_text).unwrap_or_else(|_| json!({}));
    let index: Value = serde_json::from_str(&snapshots::read_index(&root_text)).unwrap_or_else(|_| json!({}));
    let head = util::str_of(index.get("head"));
    let mut auto_saved = false;
    if !head.is_empty() {
        let current: Value = serde_json::from_str(&snapshots::status(&root_text, &head)).unwrap_or_else(|_| json!({}));
        if util::value_as_i64(current.get("total")).unwrap_or(0) > 0 {
            let message = format!("Before restoring \"{}\"", util::str_of(target.get("message")));
            match snapshots::create_snapshot(&root_text, &message) {
                Ok(_) => auto_saved = true,
                Err(error) => logging::warn("vcs", &format!("pre-restore snapshot failed: {error}")),
            }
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
