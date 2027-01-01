//! Profile extras: optimization, deletion, pack/mod artwork, screenshots
//! clipboard, profile icons/banners and `.mrpack` export
//! (port of the remaining methods of ``ProfilesApi`` in
//! ``nexi/api/profiles.py``).

use std::collections::{BTreeSet, HashMap, HashSet};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{json, Map, Value};
use sha1::{Digest as _, Sha1};
use sha2::{Digest as _, Sha512};

use super::arg_str;
use crate::config;
use crate::instances;
use crate::logging;
use crate::misc;
use crate::net;
use crate::state::{self, AppState};
use crate::system;
use crate::text_utils::safe_filename;
use crate::util;

// Python's ``instances.py`` constants (slightly different from config.rs:
// icons accept BMP on top of the config list; banners include videos).
const PY_ICON_SUFFIXES: [&str; 6] = [".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"];
const PY_BANNER_SUFFIXES: [&str; 7] = [".png", ".jpg", ".jpeg", ".webp", ".gif", ".mp4", ".webm"];
const PY_BANNER_VIDEO_SUFFIXES: [&str; 2] = [".mp4", ".webm"];
const PY_IMAGE_SUFFIXES: [&str; 7] = [".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tga"];
const ICON_MAX_BYTES: u64 = 4 * 1024 * 1024;

fn game_dir(root: &Path) -> PathBuf {
    root.join("minecraft")
}

fn mods_dir(root: &Path) -> PathBuf {
    game_dir(root).join("mods")
}

fn active_root(app: &Arc<AppState>) -> Option<PathBuf> {
    let core = app.core.lock().unwrap();
    let index = core.active_instance_index()?;
    Some(PathBuf::from(util::str_of(core.instances[index].get("_root"))))
}

fn refreshed_state(app: &Arc<AppState>) -> Value {
    let mut core = app.core.lock().unwrap();
    let keep = core.selected_slug.clone();
    core.refresh_instances(Some(keep));
    super::profiles::build_state(&core)
}

/// ``entry.get(key)`` as a Python ``str(... or "")``.
fn field_str(entry: &Value, key: &str) -> String {
    match entry.get(key) {
        Some(value) if util::truthy(Some(value)) => util::str_of(Some(value)),
        _ => String::new(),
    }
}

fn file_name_of(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_default()
}

// ---------------------------------------------------------------- optimize

pub fn instance_optimize(app: &Arc<AppState>) -> Result<Value, String> {
    let (name, ram, mod_count) = {
        let mut core = app.core.lock().unwrap();
        let Some(index) = core.active_instance_index() else {
            let state_value = super::profiles::build_state(&core);
            return Ok(json!({"ok": false, "error": "Select a profile first.", "state": state_value}));
        };
        let root = PathBuf::from(util::str_of(core.instances[index].get("_root")));
        let folder = mods_dir(&root);
        let mut mod_count: i64 = 0;
        if folder.is_dir() {
            if let Ok(entries) = std::fs::read_dir(&folder) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    if path.is_file()
                        && entry.file_name().to_string_lossy().to_lowercase().ends_with(".jar")
                    {
                        mod_count += 1;
                    }
                }
            }
        }
        let ram = misc::jvm_recommended_ram(
            &mod_count.to_string(),
            &system::total_memory_gb().to_string(),
            config::RAM_MIN,
            config::RAM_MAX,
        );
        let args = misc::jvm_preset_args("aikar");
        let name = match core.instances[index].get("name") {
            Some(value) => util::str_of(Some(value)),
            None => "This profile".to_string(),
        };
        let slug = util::str_of(core.instances[index].get("_slug"));
        if let Value::Object(map) = &mut core.instances[index] {
            map.insert("java_args".into(), json!(args));
            map.insert("ram".into(), json!(ram));
        }
        state::write_instance(&root, &core.instances[index]);
        core.ram = ram;
        core.save();
        let _ = slug;
        (name, ram, mod_count)
    };
    logging::info(
        "profiles",
        &format!("Profile optimized: mods={mod_count} ram={ram}"),
    );
    let message = format!(
        "\"{name}\" optimized: {ram} GB and Aikar's flags for {mod_count} mods."
    );
    let state_value = super::profiles::state(app);
    Ok(json!({"ok": true, "message": message, "state": state_value}))
}

// ------------------------------------------------------------------ delete

fn remove_dir_all_ignore(path: &Path) {
    let _ = std::fs::remove_dir_all(path);
}

pub fn delete(app: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let slug = arg_str(args, 0);
    let outcome = {
        let mut core = app.core.lock().unwrap();
        let found = core
            .instances
            .iter()
            .find(|item| util::str_of(item.get("_slug")) == slug)
            .cloned();
        let Some(instance) = found else {
            let state_value = super::profiles::build_state(&core);
            return Ok(json!({"state": state_value}));
        };
        let name = match instance.get("name") {
            Some(value) => util::str_of(Some(value)),
            None => slug.clone(),
        };
        let root = PathBuf::from(util::str_of(instance.get("_root")));
        remove_dir_all_ignore(&root);
        if core.selected_slug == slug {
            core.selected_slug.clear();
        }
        core.refresh_instances(Some(String::new()));
        core.save();
        let state_value = super::profiles::build_state(&core);
        (state_value, name)
    };
    let (state_value, name) = outcome;
    Ok(json!({"state": state_value, "message": format!("Deleted \"{name}\"")}))
}

// ---------------------------------------------------- pack / mod artwork

fn read_packs_state(root: &Path) -> Map<String, Value> {
    match util::read_json(&root.join("installed_packs.json")) {
        Some(Value::Object(map)) => map,
        _ => Map::new(),
    }
}

fn write_packs_state(root: &Path, data: &Value) {
    if let Ok(text) = serde_json::to_string_pretty(data) {
        let _ = std::fs::write(root.join("installed_packs.json"), text);
    }
}

fn curseforge_icon(project_id: &str) -> String {
    if project_id.is_empty() || !project_id.chars().all(|c| c.is_ascii_digit()) {
        return String::new();
    }
    let url = format!("https://api.cfwidget.com/{project_id}");
    match net::http_get_json(&url, 30) {
        Ok(value) => util::str_of(value.get("thumbnail")),
        Err(_) => String::new(),
    }
}

pub fn resolve_pack_icons(app: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let instance_slug = arg_str(args, 0);
    let root = {
        let core = app.core.lock().unwrap();
        let instance = if !instance_slug.is_empty() {
            core.instances
                .iter()
                .find(|item| util::str_of(item.get("_slug")) == instance_slug)
                .cloned()
        } else {
            core.active_instance_index().map(|index| core.instances[index].clone())
        };
        let Some(instance) = instance else {
            return Ok(json!({"ok": false, "error": "Select a profile first."}));
        };
        PathBuf::from(util::str_of(instance.get("_root")))
    };
    let packs_state = read_packs_state(&root);
    let mut resolved = Map::new();
    // (kind, project_id, filename, title, icon_url)
    let mut updates: Vec<(String, String, String, String, String)> = Vec::new();
    let mut changed = false;
    let deadline = Instant::now() + Duration::from_secs(20);
    for kind in ["resourcepack", "shader"] {
        let Some(Value::Object(bucket)) = packs_state.get(kind) else {
            continue;
        };
        let folder = game_dir(&root).join(if kind == "resourcepack" {
            "resourcepacks"
        } else {
            "shaderpacks"
        });
        for (project_id, entry) in bucket {
            if !entry.is_object() {
                continue;
            }
            let filename = field_str(entry, "filename");
            if filename.is_empty() || !folder.join(&filename).is_file() {
                continue;
            }
            let mut icon_url = field_str(entry, "icon_url");
            let mut title = field_str(entry, "title");
            let source = {
                let raw = field_str(entry, "source");
                if raw.is_empty() { "modrinth".to_string() } else { raw }
            };
            if icon_url.is_empty()
                && !project_id.is_empty()
                && Instant::now() < deadline
            {
                if source == "curseforge" {
                    icon_url = curseforge_icon(project_id);
                } else {
                    if let Ok(project) =
                        net::modrinth_get_json(&format!("/project/{project_id}"), "", 8)
                    {
                        let fetched_icon = util::str_of(project.get("icon_url"));
                        let fetched_title = util::str_of(project.get("title"));
                        icon_url = fetched_icon;
                        if !fetched_title.is_empty() {
                            title = fetched_title;
                        }
                    }
                }
            }
            if !title.is_empty() && entry.get("title") != Some(&Value::String(title.clone())) {
                changed = true;
            }
            if !icon_url.is_empty()
                && entry.get("icon_url") != Some(&Value::String(icon_url.clone()))
            {
                changed = true;
            }
            updates.push((
                kind.to_string(),
                project_id.clone(),
                filename.clone(),
                title.clone(),
                icon_url.clone(),
            ));
            resolved.insert(filename, json!({"title": title, "icon_url": icon_url}));
        }
    }
    if changed {
        let mut latest = read_packs_state(&root);
        for (kind, project_id, filename, title, icon_url) in &updates {
            let Some(Value::Object(bucket)) = latest.get_mut(kind.as_str()) else {
                continue;
            };
            let Some(Value::Object(entry)) = bucket.get_mut(project_id.as_str()) else {
                continue;
            };
            if util::str_of(entry.get("filename")) != *filename {
                continue;
            }
            if !title.is_empty() {
                entry.insert("title".into(), json!(title));
            }
            if !icon_url.is_empty() {
                entry.insert("icon_url".into(), json!(icon_url));
            }
        }
        write_packs_state(&root, &Value::Object(latest));
    }
    Ok(json!({"ok": true, "packs": Value::Object(resolved)}))
}

// -------------------------------------------------------------- mod icons

fn file_sha1(path: &Path) -> String {
    let Ok(mut file) = std::fs::File::open(path) else {
        return String::new();
    };
    let mut hasher = Sha1::new();
    let mut buffer = vec![0u8; 1 << 20];
    loop {
        let Ok(read) = file.read(&mut buffer) else {
            return String::new();
        };
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn hash_file_sha1_sha512(path: &Path) -> std::io::Result<(String, String)> {
    let mut file = std::fs::File::open(path)?;
    let mut sha1 = Sha1::new();
    let mut sha512 = Sha512::new();
    let mut buffer = vec![0u8; 1 << 20];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        sha1.update(&buffer[..read]);
        sha512.update(&buffer[..read]);
    }
    let hex = |bytes: &[u8]| -> String {
        bytes.iter().map(|byte| format!("{byte:02x}")).collect()
    };
    Ok((hex(&sha1.finalize()), hex(&sha512.finalize())))
}

fn is_http_error(error: &str) -> bool {
    error.starts_with("HTTP ")
}

pub fn resolve_mod_icons(app: &Arc<AppState>) -> Result<Value, String> {
    let Some(root) = active_root(app) else {
        return Ok(json!({"ok": false, "error": "Select a profile first."}));
    };
    let contents_text = instances::instance_contents(&root.to_string_lossy());
    let data: Value = match serde_json::from_str(&contents_text) {
        Ok(value) => value,
        Err(error) => return Ok(json!({"ok": false, "error": error.to_string()})),
    };
    let cache_path = root.join("modrinth_cache.json");
    let mut cache = match util::read_json(&cache_path) {
        Some(Value::Object(map)) => map,
        _ => Map::new(),
    };
    for key in ["projects", "files", "jars"] {
        if !matches!(cache.get(key), Some(Value::Object(_))) {
            cache.insert(key.into(), json!({}));
        }
    }
    let mut projects = cache
        .get("projects")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let mut files = cache
        .get("files")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let folder = mods_dir(&root);
    let mut resolved = Map::new();
    let mut offline = false;
    let deadline = Instant::now() + Duration::from_secs(20);
    let mods = data
        .get("mods")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    for item in &mods {
        let filename = field_str(item, "filename");
        let mut pid = field_str(item, "project_id");
        if pid.is_empty() && !filename.is_empty() {
            if let Some(value) = files.get(&filename) {
                pid = util::str_of(Some(value));
            }
        }
        if pid.is_empty() && !filename.is_empty() {
            if offline || Instant::now() > deadline {
                continue;
            }
            let sha1 = file_sha1(&folder.join(&filename));
            if sha1.is_empty() {
                continue;
            }
            match net::modrinth_get_json(&format!("/version_file/{sha1}"), "", 15) {
                Ok(version) => {
                    pid = util::str_of(version.get("project_id"));
                    if !pid.is_empty() {
                        files.insert(filename.clone(), json!(pid));
                    }
                }
                Err(error) => {
                    if !is_http_error(&error) {
                        offline = true;
                    }
                    continue;
                }
            }
        }
        if pid.is_empty() {
            continue;
        }
        let mut info = projects.get(&pid).cloned();
        let has_icon = info
            .as_ref()
            .and_then(|value| value.get("icon_url"))
            .map(|value| util::truthy(Some(value)))
            .unwrap_or(false);
        if !info.as_ref().map(Value::is_object).unwrap_or(false) || !has_icon {
            if offline || Instant::now() > deadline {
                continue;
            }
            match net::modrinth_get_json(&format!("/project/{pid}"), "", 15) {
                Ok(project) => {
                    let fresh = json!({
                        "title": util::str_of(project.get("title")),
                        "slug": util::str_of(project.get("slug")),
                        "icon_url": util::str_of(project.get("icon_url")),
                    });
                    projects.insert(pid.clone(), fresh.clone());
                    info = Some(fresh);
                }
                Err(error) => {
                    if !is_http_error(&error) {
                        offline = true;
                    }
                    continue;
                }
            }
        }
        if let Some(Value::Object(info_map)) = info {
            if !info_map.is_empty() {
                let mut entry = info_map;
                entry.insert("project_id".into(), json!(pid));
                resolved.insert(filename, Value::Object(entry));
            }
        }
    }
    cache.insert("projects".into(), Value::Object(projects));
    cache.insert("files".into(), Value::Object(files));
    if let Ok(text) = serde_json::to_string(&Value::Object(cache)) {
        let _ = util::atomic_write(&cache_path, &text);
    }
    Ok(json!({
        "ok": true,
        "projects": Value::Object(resolved),
        "error": if offline {
            "Modrinth is unreachable — showing names from the mod files."
        } else {
            ""
        },
    }))
}

// ---------------------------------------------------------- screenshot copy

fn lexical_normalize(path: &Path) -> PathBuf {
    let mut parts: Vec<Component> = Vec::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                let can_pop = matches!(
                    parts.last(),
                    Some(Component::Normal(_))
                );
                if can_pop {
                    parts.pop();
                } else if !matches!(
                    parts.last(),
                    Some(Component::RootDir) | Some(Component::Prefix(_))
                ) {
                    parts.push(component);
                }
            }
            other => parts.push(other),
        }
    }
    let mut out = PathBuf::new();
    for part in parts {
        out.push(part.as_os_str());
    }
    out
}

fn is_strictly_inside(base: &Path, target: &Path) -> bool {
    let mut current = target.parent();
    while let Some(dir) = current {
        if dir == base {
            return true;
        }
        current = dir.parent();
    }
    false
}

#[cfg(windows)]
fn copy_image_to_clipboard(path: &Path) -> bool {
    use std::ffi::c_void;

    #[link(name = "user32")]
    extern "system" {
        fn OpenClipboard(hwnd: *mut c_void) -> i32;
        fn EmptyClipboard() -> i32;
        fn CloseClipboard() -> i32;
        fn SetClipboardData(format: u32, mem: *mut c_void) -> *mut c_void;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GlobalAlloc(flags: u32, bytes: usize) -> *mut c_void;
        fn GlobalLock(mem: *mut c_void) -> *mut c_void;
        fn GlobalUnlock(mem: *mut c_void) -> i32;
        fn GlobalFree(mem: *mut c_void) -> *mut c_void;
    }

    const GMEM_MOVEABLE: u32 = 0x0002;
    const CF_DIB: u32 = 8;

    let Ok(bytes) = std::fs::read(path) else {
        return false;
    };
    let Ok(image) = image::load_from_memory(&bytes) else {
        return false;
    };
    let rgba = image.to_rgba8();
    let (width, height) = rgba.dimensions();
    if width == 0 || height == 0 {
        return false;
    }

    // CF_DIB is a BITMAPINFOHEADER followed by bottom-up BGRA pixels. Unlike
    // the old PowerShell route this needs no helper process, so copy is instant.
    let row = width as usize * 4;
    let image_size = row * height as usize;
    let mut dib = vec![0u8; 40 + image_size];
    dib[0..4].copy_from_slice(&40u32.to_le_bytes());
    dib[4..8].copy_from_slice(&(width as i32).to_le_bytes());
    dib[8..12].copy_from_slice(&(height as i32).to_le_bytes());
    dib[12..14].copy_from_slice(&1u16.to_le_bytes());
    dib[14..16].copy_from_slice(&32u16.to_le_bytes());
    dib[16..20].copy_from_slice(&0u32.to_le_bytes());
    dib[20..24].copy_from_slice(&(image_size as u32).to_le_bytes());
    let src = rgba.as_raw();
    for y in 0..height as usize {
        let src_row = (height as usize - 1 - y) * row;
        let dst_row = 40 + y * row;
        for x in 0..width as usize {
            let s = src_row + x * 4;
            let d = dst_row + x * 4;
            dib[d] = src[s + 2];
            dib[d + 1] = src[s + 1];
            dib[d + 2] = src[s];
            dib[d + 3] = src[s + 3];
        }
    }

    let mut opened = false;
    for _ in 0..40 {
        if unsafe { OpenClipboard(std::ptr::null_mut()) } != 0 {
            opened = true;
            break;
        }
        // Another app can hold the clipboard for a moment.
        std::thread::sleep(Duration::from_millis(15));
    }
    if !opened {
        return false;
    }

    unsafe {
        if EmptyClipboard() == 0 {
            CloseClipboard();
            return false;
        }
        let mem = GlobalAlloc(GMEM_MOVEABLE, dib.len());
        if mem.is_null() {
            CloseClipboard();
            return false;
        }
        let ptr = GlobalLock(mem);
        if ptr.is_null() {
            GlobalFree(mem);
            CloseClipboard();
            return false;
        }
        std::ptr::copy_nonoverlapping(dib.as_ptr(), ptr as *mut u8, dib.len());
        GlobalUnlock(mem);
        if SetClipboardData(CF_DIB, mem).is_null() {
            GlobalFree(mem);
            CloseClipboard();
            return false;
        }
        CloseClipboard();
        true
    }
}

#[cfg(not(windows))]
fn copy_image_to_clipboard(_path: &Path) -> bool {
    false
}

pub fn screenshot_copy(app: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let Some(root) = active_root(app) else {
        return Ok(json!({"ok": false, "error": "Select a profile first."}));
    };
    let name = arg_str(args, 0);
    let folder = game_dir(&root).join("screenshots");
    let base = std::fs::canonicalize(&folder).unwrap_or_else(|_| lexical_normalize(&folder));
    let raw_target = base.join(&name);
    let target = std::fs::canonicalize(&raw_target).unwrap_or_else(|_| lexical_normalize(&raw_target));
    let inside = is_strictly_inside(&base, &target);
    let suffix = util::suffix_lower(&target);
    if !inside || !PY_IMAGE_SUFFIXES.contains(&suffix.as_str()) {
        return Ok(json!({"ok": false, "error": "That screenshot is not valid."}));
    }
    if !target.is_file() {
        return Ok(json!({"ok": false, "error": "That screenshot no longer exists."}));
    }
    if !copy_image_to_clipboard(&target) {
        return Ok(json!({"ok": false, "error": "Could not copy the screenshot."}));
    }
    Ok(json!({"ok": true, "message": "Screenshot copied to the clipboard."}))
}

// ------------------------------------------------------- icons and banners

fn remove_matching_files(root: &Path, prefix: &str, suffixes: &[&str], skip: Option<&Path>) {
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_lowercase();
        if !name.starts_with(prefix) {
            continue;
        }
        let suffix = util::suffix_lower(&path);
        if !suffixes.contains(&suffix.as_str()) {
            continue;
        }
        if let Some(skip_path) = skip {
            let resolved = std::fs::canonicalize(&path).unwrap_or_else(|_| path.clone());
            if resolved == skip_path {
                continue;
            }
        }
        let _ = std::fs::remove_file(&path);
    }
}

fn apply_profile_icon(app: &Arc<AppState>, root: &Path, source: &Path) -> Result<Value, String> {
    let suffix = util::suffix_lower(source);
    if !PY_ICON_SUFFIXES.contains(&suffix.as_str()) {
        return Ok(json!({
            "ok": false,
            "error": "Choose a PNG, JPG, WEBP, GIF or BMP image."
        }));
    }
    if !source.is_file() {
        return Ok(json!({"ok": false, "error": "That image no longer exists."}));
    }
    let size = match std::fs::metadata(source) {
        Ok(meta) => meta.len(),
        Err(error) => {
            return Ok(json!({
                "ok": false,
                "error": format!("Could not set the icon: {error}")
            }));
        }
    };
    if size > ICON_MAX_BYTES {
        return Ok(json!({"ok": false, "error": "That image is larger than 4 MB."}));
    }
    let result = (|| -> Result<(), std::io::Error> {
        // The picker already returned a valid file; snapshot only now so
        // cancelling or choosing an invalid file leaves no empty backup.
        super::vcs::auto_backup_quiet(
            root,
            "set_profile_icon",
            "changing the profile icon",
            json!({"source": source.to_string_lossy()}),
        );
        let target = root.join(format!("icon{suffix}"));
        let source_path = std::fs::canonicalize(source)?;
        remove_matching_files(root, "icon.", &PY_ICON_SUFFIXES, Some(&source_path));
        let target_path = std::fs::canonicalize(&target).unwrap_or_else(|_| {
            let root_resolved =
                std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
            root_resolved.join(format!("icon{suffix}"))
        });
        if source_path != target_path {
            std::fs::copy(source, &target)?;
            let root_resolved =
                std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
            if source_path.parent() == Some(root_resolved.as_path())
                && file_name_of(&source_path).to_lowercase().starts_with("icon.")
            {
                let _ = std::fs::remove_file(&source_path);
            }
        }
        Ok(())
    })();
    if let Err(error) = result {
        return Ok(json!({
            "ok": false,
            "error": format!("Could not set the icon: {error}")
        }));
    }
    let Some(mut data) = state::read_instance(root) else {
        return Ok(json!({"ok": false, "error": "The profile could not be read."}));
    };
    if let Value::Object(map) = &mut data {
        map.insert("icon".into(), json!(format!("icon{suffix}")));
    }
    state::write_instance(root, &data);
    Ok(json!({"ok": true, "state": refreshed_state(app)}))
}

pub fn set_profile_icon(app: &Arc<AppState>) -> Result<Value, String> {
    let Some(root) = active_root(app) else {
        return Ok(json!({"ok": false, "error": "Select a profile first."}));
    };
    if !cfg!(windows) {
        return Ok(json!({"ok": false, "error": "The image picker needs Windows."}));
    }
    let picked = match crate::dialog::pick_file(
        "Select a profile icon",
        &[
            ("Images", "*.png;*.jpg;*.jpeg;*.webp;*.gif;*.bmp"),
            ("All files", "*.*"),
        ],
        "",
    ) {
        Ok(path) => path,
        Err(error) => {
            return Ok(json!({
                "ok": false,
                "error": format!("Could not open the file picker: {error}")
            }));
        }
    };
    if picked.is_empty() {
        return Ok(json!({"ok": false, "cancelled": true}));
    }
    apply_profile_icon(app, &root, Path::new(&picked))
}

pub fn clear_profile_icon(app: &Arc<AppState>) -> Result<Value, String> {
    let Some(root) = active_root(app) else {
        return Ok(json!({"ok": false, "error": "Select a profile first."}));
    };
    if let Ok(entries) = std::fs::read_dir(&root) {
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_lowercase();
            if path.is_file()
                && name.starts_with("icon.")
                && PY_ICON_SUFFIXES.contains(&util::suffix_lower(&path).as_str())
            {
                if let Err(error) = std::fs::remove_file(&path) {
                    return Ok(json!({
                        "ok": false,
                        "error": format!("Could not remove the icon: {error}")
                    }));
                }
            }
        }
    }
    if let Some(mut data) = state::read_instance(&root) {
        if let Value::Object(map) = &mut data {
            map.remove("icon");
        }
        state::write_instance(&root, &data);
    }
    Ok(json!({"ok": true, "state": refreshed_state(app)}))
}

fn apply_profile_banner(app: &Arc<AppState>, root: &Path, source: &Path) -> Result<Value, String> {
    let suffix = util::suffix_lower(source);
    if !PY_BANNER_SUFFIXES.contains(&suffix.as_str()) {
        return Ok(json!({
            "ok": false,
            "error": "Choose a PNG, JPG, WEBP, GIF, MP4 or WebM file."
        }));
    }
    let video = PY_BANNER_VIDEO_SUFFIXES.contains(&suffix.as_str());
    let result = (|| -> Result<(), (String, bool)> {
        // bool: true when the message is already a user-facing error
        if !source.is_file() {
            return Err(("That file no longer exists.".to_string(), true));
        }
        let size = std::fs::metadata(source)
            .map_err(|error| (format!("Could not set the banner: {error}"), false))?
            .len();
        if size > if video {
            config::BANNER_VIDEO_MAX_BYTES
        } else {
            config::BANNER_MAX_BYTES
        } {
            return Err((
                if video {
                    "That video is larger than 50 MB.".to_string()
                } else {
                    "That image is larger than 20 MB.".to_string()
                },
                true,
            ));
        }
        // Snapshot once the chosen file passed validation, not when the
        // picker is opened, so cancelling does not create a backup.
        super::vcs::auto_backup_quiet(
            root,
            "set_profile_banner",
            "changing the profile banner",
            json!({"source": source.to_string_lossy()}),
        );
        let target = root.join(format!("banner{suffix}"));
        let source_path = std::fs::canonicalize(source)
            .map_err(|error| (format!("Could not set the banner: {error}"), false))?;
        remove_matching_files(root, "banner.", &PY_BANNER_SUFFIXES, Some(&source_path));
        let target_path = std::fs::canonicalize(&target).unwrap_or_else(|_| {
            let root_resolved =
                std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
            root_resolved.join(format!("banner{suffix}"))
        });
        if source_path != target_path {
            std::fs::copy(source, &target)
                .map_err(|error| (format!("Could not set the banner: {error}"), false))?;
        }
        Ok(())
    })();
    if let Err((text, _)) = result {
        return Ok(json!({"ok": false, "error": text}));
    }
    let Some(mut data) = state::read_instance(root) else {
        return Ok(json!({"ok": false, "error": "The profile could not be read."}));
    };
    if let Value::Object(map) = &mut data {
        map.insert("banner".into(), json!(format!("banner{suffix}")));
    }
    state::write_instance(root, &data);
    Ok(json!({"ok": true, "state": refreshed_state(app)}))
}

pub fn set_profile_banner(app: &Arc<AppState>) -> Result<Value, String> {
    let Some(root) = active_root(app) else {
        return Ok(json!({"ok": false, "error": "Select a profile first."}));
    };
    if !cfg!(windows) {
        return Ok(json!({"ok": false, "error": "The image picker needs Windows."}));
    }
    let picked = match crate::dialog::pick_file(
        "Select a build banner",
        &[
            (
                "Images and videos",
                "*.png;*.jpg;*.jpeg;*.webp;*.gif;*.mp4;*.webm",
            ),
            ("Images", "*.png;*.jpg;*.jpeg;*.webp;*.gif"),
            ("Video", "*.mp4;*.webm"),
            ("All files", "*.*"),
        ],
        "",
    ) {
        Ok(path) => path,
        Err(error) => {
            return Ok(json!({
                "ok": false,
                "error": format!("Could not open the file picker: {error}")
            }));
        }
    };
    if picked.is_empty() {
        return Ok(json!({"ok": false, "cancelled": true}));
    }
    apply_profile_banner(app, &root, Path::new(&picked))
}

pub fn clear_profile_banner(app: &Arc<AppState>) -> Result<Value, String> {
    let Some(root) = active_root(app) else {
        return Ok(json!({"ok": false, "error": "Select a profile first."}));
    };
    if let Ok(entries) = std::fs::read_dir(&root) {
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_lowercase();
            if path.is_file()
                && name.starts_with("banner.")
                && PY_BANNER_SUFFIXES.contains(&util::suffix_lower(&path).as_str())
            {
                if let Err(error) = std::fs::remove_file(&path) {
                    return Ok(json!({
                        "ok": false,
                        "error": format!("Could not remove the banner: {error}")
                    }));
                }
            }
        }
    }
    if let Some(mut data) = state::read_instance(&root) {
        if let Value::Object(map) = &mut data {
            // Remember that the banner was removed on purpose so legacy
            // backfill does not bring a default one back on the next start.
            map.insert("banner".into(), json!(""));
        }
        state::write_instance(&root, &data);
    }
    Ok(json!({"ok": true, "state": refreshed_state(app)}))
}

pub fn pick_image(args: &[Value]) -> Result<Value, String> {
    // Python: ``kind="icon"`` only when the argument is omitted; anything
    // other than the exact string "icon" selects the banner picker.
    let kind = match args.first() {
        None => "icon".to_string(),
        Some(value) => util::str_of(Some(value)),
    };
    if !cfg!(windows) {
        return Ok(json!({"ok": false, "error": "The image picker needs Windows."}));
    }
    let (title, filters): (&str, Vec<(&str, &str)>) = if kind == "icon" {
        (
            "Select a profile icon",
            vec![
                ("Images", "*.png;*.jpg;*.jpeg;*.webp;*.gif;*.bmp"),
                ("All files", "*.*"),
            ],
        )
    } else {
        (
            "Select a build banner",
            vec![
                (
                    "Images and videos",
                    "*.png;*.jpg;*.jpeg;*.webp;*.gif;*.mp4;*.webm",
                ),
                ("Images", "*.png;*.jpg;*.jpeg;*.webp;*.gif"),
                ("Video", "*.mp4;*.webm"),
                ("All files", "*.*"),
            ],
        )
    };
    let picked = match crate::dialog::pick_file(title, &filters, "") {
        Ok(path) => path,
        Err(error) => {
            return Ok(json!({
                "ok": false,
                "error": format!("Could not open the file picker: {error}")
            }));
        }
    };
    if picked.is_empty() {
        return Ok(json!({"ok": false, "cancelled": true}));
    }
    Ok(json!({"ok": true, "path": picked}))
}

// ------------------------------------------------------------ save dialog

#[cfg(windows)]
mod save_dialog {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use std::ptr;
    use std::sync::Mutex;

    type HWND = *mut core::ffi::c_void;
    type HINSTANCE = *mut core::ffi::c_void;

    #[repr(C)]
    struct OpenFileNameW {
        lStructSize: u32,
        hwndOwner: HWND,
        hInstance: HINSTANCE,
        lpstrFilter: *const u16,
        lpstrCustomFilter: *mut u16,
        nMaxCustFilter: u32,
        nFilterIndex: u32,
        lpstrFile: *mut u16,
        nMaxFile: u32,
        lpstrFileTitle: *mut u16,
        nMaxFileTitle: u32,
        lpstrInitialDir: *const u16,
        lpstrTitle: *const u16,
        Flags: u32,
        nFileOffset: u16,
        nFileExtension: u16,
        lpstrDefExt: *const u16,
        lCustData: isize,
        lpfnHook: *mut core::ffi::c_void,
        lpTemplateName: *const u16,
        pvReserved: *mut core::ffi::c_void,
        dwReserved: u32,
        FlagsEx: u32,
    }

    #[link(name = "comdlg32")]
    extern "system" {
        fn GetSaveFileNameW(info: *mut OpenFileNameW) -> i32;
        fn CommDlgExtendedError() -> u32;
    }

    #[link(name = "user32")]
    extern "system" {
        fn GetForegroundWindow() -> HWND;
    }

    #[link(name = "ole32")]
    extern "system" {
        fn CoInitializeEx(reserved: *mut core::ffi::c_void, flags: u32) -> i32;
        fn CoUninitialize();
    }

    const OFN_OVERWRITEPROMPT: u32 = 0x0000_0002;
    const OFN_HIDEREADONLY: u32 = 0x0000_0004;
    const OFN_NOCHANGEDIR: u32 = 0x0000_0008;
    const OFN_PATHMUSTEXIST: u32 = 0x0000_0800;
    const OFN_EXPLORER: u32 = 0x0008_0000;
    const OFN_DONTADDTORECENT: u32 = 0x0200_0000;

    static SAVE_LOCK: Mutex<()> = Mutex::new(());

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn dialog_filter(filters: &[(&str, &str)]) -> Vec<u16> {
        let mut out: Vec<u16> = Vec::new();
        for (label, pattern) in filters {
            out.extend(format!("{label} ({pattern})").encode_utf16());
            out.push(0);
            out.extend(pattern.encode_utf16());
            out.push(0);
        }
        out.push(0);
        out
    }

    unsafe fn run_dialog(
        title: &str,
        filters: &[(&str, &str)],
        default_ext: &str,
        initial_name: &str,
        initial_dir: &str,
    ) -> Result<String, String> {
        let mut buffer = vec![0u16; 32768];
        for (slot, unit) in initial_name.encode_utf16().take(buffer.len() - 1).enumerate() {
            buffer[slot] = unit;
        }
        let filter_text = dialog_filter(filters);
        let title_w = wide(title);
        let ext_w = if default_ext.is_empty() {
            None
        } else {
            Some(wide(default_ext))
        };
        let dir_w = if initial_dir.is_empty() {
            None
        } else {
            Some(wide(initial_dir))
        };
        let mut info: OpenFileNameW = std::mem::zeroed();
        info.lStructSize = std::mem::size_of::<OpenFileNameW>() as u32;
        info.hwndOwner = GetForegroundWindow();
        info.lpstrFilter = filter_text.as_ptr();
        info.nFilterIndex = 1;
        info.lpstrFile = buffer.as_mut_ptr();
        info.nMaxFile = buffer.len() as u32;
        info.lpstrTitle = title_w.as_ptr();
        info.lpstrDefExt = ext_w.as_ref().map(|value| value.as_ptr()).unwrap_or(ptr::null());
        info.lpstrInitialDir = dir_w.as_ref().map(|value| value.as_ptr()).unwrap_or(ptr::null());
        info.Flags = OFN_EXPLORER
            | OFN_OVERWRITEPROMPT
            | OFN_PATHMUSTEXIST
            | OFN_NOCHANGEDIR
            | OFN_HIDEREADONLY
            | OFN_DONTADDTORECENT;
        if GetSaveFileNameW(&mut info) != 0 {
            let len = buffer.iter().position(|&c| c == 0).unwrap_or(buffer.len());
            let text = OsString::from_wide(&buffer[..len])
                .to_string_lossy()
                .to_string();
            return Ok(text);
        }
        let error = CommDlgExtendedError();
        if error != 0 {
            return Err(format!("the file dialog failed (code {error})"));
        }
        Ok(String::new())
    }

    pub fn pick_save(
        title: &str,
        filters: &[(&str, &str)],
        default_ext: &str,
        initial_name: &str,
        initial_dir: &str,
    ) -> Result<String, String> {
        let _guard = SAVE_LOCK.lock().unwrap();
        unsafe {
            let init = CoInitializeEx(ptr::null_mut(), 2);
            let initialised = init >= 0;
            let result = run_dialog(title, filters, default_ext, initial_name, initial_dir);
            if initialised {
                CoUninitialize();
            }
            result
        }
    }
}

#[cfg(windows)]
pub(crate) fn pick_save(
    title: &str,
    filters: &[(&str, &str)],
    default_ext: &str,
    initial_name: &str,
    initial_dir: &str,
) -> Result<String, String> {
    save_dialog::pick_save(title, filters, default_ext, initial_name, initial_dir)
}

#[cfg(not(windows))]
fn pick_save(
    _title: &str,
    _filters: &[(&str, &str)],
    _default_ext: &str,
    _initial_name: &str,
    _initial_dir: &str,
) -> Result<String, String> {
    Ok(String::new())
}

// ---------------------------------------------------------------- export

fn percent_encode(value: &str) -> String {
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

fn export_temp_path() -> PathBuf {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_nanos())
        .unwrap_or(0);
    let seq = NEXT.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!(
        "nexi-export-{}-{stamp}-{seq}.tmp",
        std::process::id()
    ))
}

fn export_commit(temp: &Path, target: &Path) -> Result<(), String> {
    if target.exists() {
        std::fs::remove_file(target)
            .map_err(|error| format!("could not replace {}: {error}", target.display()))?;
    }
    if std::fs::rename(temp, target).is_ok() {
        return Ok(());
    }
    std::fs::copy(temp, target)
        .map_err(|error| format!("could not save {}: {error}", target.display()))?;
    let _ = std::fs::remove_file(temp);
    Ok(())
}

fn export_versions(version_ids: &[String]) -> HashMap<String, Value> {
    let ids: BTreeSet<String> = version_ids
        .iter()
        .filter(|item| !item.is_empty())
        .cloned()
        .collect();
    let ids: Vec<String> = ids.into_iter().collect();
    let mut found = HashMap::new();
    for chunk in ids.chunks(100) {
        let listed: Vec<String> = chunk
            .iter()
            .map(|id| serde_json::to_string(id).unwrap_or_else(|_| format!("\"{id}\"")))
            .collect();
        let payload = format!("[{}]", listed.join(", "));
        let query = format!("ids={}", percent_encode(&payload));
        match net::modrinth_get_json("/versions", &query, 30) {
            Ok(Value::Array(items)) => {
                for item in items {
                    let version_id = util::str_of(item.get("id"));
                    if !version_id.is_empty() {
                        found.insert(version_id, item);
                    }
                }
            }
            Ok(_) => {}
            Err(error) => {
                logging::warn(
                    "profiles",
                    &format!("Export: Modrinth lookup failed: {error}"),
                );
            }
        }
    }
    found
}

fn modrinth_version_by_hash(sha1: &str) -> Option<Value> {
    if sha1.is_empty() {
        return None;
    }
    match net::modrinth_get_json(&format!("/version_file/{sha1}"), "", 30) {
        Ok(value) if value.is_object() => Some(value),
        _ => None,
    }
}

fn modrinth_file_url(version: &Value, filename: &str, sha1: &str) -> String {
    let files = version
        .get("files")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    files
        .iter()
        .find(|item| util::str_of(item.get("filename")) == filename)
        .or_else(|| {
            files.iter().find(|item| {
                item.get("hashes")
                    .and_then(|hashes| hashes.get("sha1"))
                    .and_then(Value::as_str)
                    == Some(sha1)
            })
        })
        .or_else(|| {
            files
                .iter()
                .find(|item| util::truthy(item.get("primary")))
        })
        .or_else(|| files.first())
        .map(|item| util::str_of(item.get("url")))
        .unwrap_or_default()
}

fn modrinth_primary_file(version: &Value) -> Option<Value> {
    let text = misc::modrinth_primary_file(&version.to_string());
    if text == "None" {
        return None;
    }
    serde_json::from_str(&text).ok()
}

fn collect_extra_files(game: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if !game.is_dir() {
        return out;
    }
    fn walk(game: &Path, dir: &Path, top_level: bool, out: &mut Vec<PathBuf>) {
        const SKIP: [&str; 10] = [
            "mods",
            "saves",
            "screenshots",
            "logs",
            "crash-reports",
            "debug",
            ".mixin.out",
            ".fabric",
            "downloads",
            ".cache",
        ];
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        let mut dirs: Vec<PathBuf> = Vec::new();
        let mut files: Vec<(PathBuf, String)> = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            let lower = name.to_lowercase();
            if lower.starts_with(".nexi")
                || lower.ends_with(".part")
                || lower.ends_with(".tmp")
            {
                continue;
            }
            if path.is_dir() {
                dirs.push(path);
            } else if path.is_file() {
                files.push((path, name));
            }
        }
        dirs.sort_by_key(|path| file_name_of(path).to_lowercase());
        files.sort_by_key(|(_, name)| name.to_lowercase());
        for (path, _) in files {
            out.push(path);
        }
        for child in dirs {
            let name = file_name_of(&child).to_lowercase();
            // A skipped top-level folder is never entered.
            if top_level && SKIP.contains(&name.as_str()) {
                continue;
            }
            walk(game, &child, false, out);
        }
    }
    walk(game, game, true, &mut out);
    out
}

fn relative_posix(base: &Path, path: &Path) -> String {
    let relative = path.strip_prefix(base).unwrap_or(path);
    relative
        .components()
        .filter_map(|component| match component {
            Component::Normal(part) => Some(part.to_string_lossy().to_string()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/")
}

fn dir_file_count_size(folder: &Path) -> (usize, u64) {
    fn walk(dir: &Path, files: &mut usize, size: &mut u64) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                walk(&path, files, size);
            } else if path.is_file() {
                *files += 1;
                *size += std::fs::metadata(&path).map(|meta| meta.len()).unwrap_or(0);
            }
        }
    }
    let mut files = 0;
    let mut size = 0;
    if folder.is_dir() {
        walk(folder, &mut files, &mut size);
    }
    (files, size)
}

fn collect_files_recursive(folder: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(folder) else {
        return;
    };
    let mut dirs: Vec<PathBuf> = Vec::new();
    let mut files: Vec<PathBuf> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            dirs.push(path);
        } else if path.is_file() {
            files.push(path);
        }
    }
    dirs.sort_by_key(|path| file_name_of(path).to_lowercase());
    files.sort_by_key(|path| file_name_of(path).to_lowercase());
    out.extend(files);
    for dir in dirs {
        collect_files_recursive(&dir, out);
    }
}

/// Files of the selected worlds and screenshots (all of them when `selected`
/// is None), sorted for deterministic archives.
fn export_world_screenshot_files(
    game: &Path,
    selected: Option<&HashSet<String>>,
) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let saves = game.join("saves");
    if saves.is_dir() {
        let mut worlds: Vec<PathBuf> = std::fs::read_dir(&saves)
            .map(|entries| {
                entries
                    .flatten()
                    .map(|entry| entry.path())
                    .filter(|path| path.is_dir())
                    .collect()
            })
            .unwrap_or_default();
        worlds.sort_by_key(|path| file_name_of(path).to_lowercase());
        for world in worlds {
            let key = format!("saves/{}", file_name_of(&world));
            if let Some(selected) = selected {
                if !selected.contains(&key) {
                    continue;
                }
            }
            collect_files_recursive(&world, &mut out);
        }
    }
    let shots = game.join("screenshots");
    if shots.is_dir() {
        let mut files: Vec<PathBuf> = std::fs::read_dir(&shots)
            .map(|entries| {
                entries
                    .flatten()
                    .map(|entry| entry.path())
                    .filter(|path| path.is_file())
                    .collect()
            })
            .unwrap_or_default();
        files.sort_by_key(|path| file_name_of(path).to_lowercase());
        for file in files {
            let key = format!("screenshots/{}", file_name_of(&file));
            if let Some(selected) = selected {
                if !selected.contains(&key) {
                    continue;
                }
            }
            out.push(file);
        }
    }
    out
}

fn export_selection(options: Option<&Value>) -> Option<HashSet<String>> {
    let list = options?.get("files")?.as_array()?;
    Some(
        list.iter()
            .filter_map(|item| item.as_str())
            .map(|item| item.replace('\\', "/"))
            .filter(|item| !item.is_empty())
            .collect(),
    )
}

fn export_other_format(
    kind: &str,
    target: &Path,
    name: &str,
    game: &Path,
    jars: &[PathBuf],
    base: &str,
    loader: &str,
    loader_version: &str,
    pack_version: &str,
    selected: Option<&HashSet<String>>,
) -> Result<Value, String> {
    let safe_loader = if ["fabric", "quilt", "forge", "neoforge"].contains(&loader) {
        loader
    } else {
        ""
    };
    let version = if !loader_version.is_empty() {
        loader_version.to_string()
    } else if !safe_loader.is_empty() {
        "latest".to_string()
    } else {
        String::new()
    };
    let (prefix, headers): (&str, Vec<(String, String)>) = if kind == "curseforge" {
        let mut mod_loaders = Vec::new();
        if !safe_loader.is_empty() && !loader_version.is_empty() {
            mod_loaders.push(json!({
                "id": format!("{safe_loader}-{loader_version}"),
                "primary": true
            }));
        }
        let manifest = json!({
            "minecraft": {"version": base, "modLoaders": mod_loaders},
            "manifestType": "minecraftModpack",
            "manifestVersion": 1,
            "name": name,
            "version": pack_version,
            "author": "Nexi Launcher",
            "files": [],
            "overrides": "overrides",
        });
        (
            "overrides",
            vec![(
                "manifest.json".to_string(),
                serde_json::to_string_pretty(&manifest).map_err(|e| e.to_string())?,
            )],
        )
    } else {
        let mut components = Vec::new();
        if !base.is_empty() {
            components.push(json!({"uid": "net.minecraft", "version": base}));
        }
        let uid = match safe_loader {
            "fabric" => "net.fabricmc.fabric-loader",
            "quilt" => "org.quiltmc.quilt-loader",
            "forge" => "net.minecraftforge",
            "neoforge" => "net.neoforged",
            _ => "",
        };
        if !uid.is_empty() && !version.is_empty() {
            components.push(json!({"uid": uid, "version": version}));
        }
        let pack = json!({"formatVersion": 1, "components": components});
        (
            "minecraft",
            vec![
                (
                    "mmc-pack.json".to_string(),
                    serde_json::to_string_pretty(&pack).map_err(|e| e.to_string())?,
                ),
                (
                    "instance.cfg".to_string(),
                    format!("InstanceType=OneSix\nname={name}\n"),
                ),
            ],
        )
    };
    if let Some(parent) = target.parent() {
        if let Err(error) = std::fs::create_dir_all(parent) {
            return Ok(json!({
                "ok": false,
                "error": format!("Could not write the modpack: {error}")
            }));
        }
    }
    let partial = export_temp_path();
    let mut copied: usize = 0;
    let write_result = (|| -> Result<(), String> {
        let file = std::fs::File::create(&partial).map_err(|e| e.to_string())?;
        let mut archive = zip::ZipWriter::new(file);
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        for (header, text) in &headers {
            archive
                .start_file(header.clone(), options)
                .map_err(|e| e.to_string())?;
            archive.write_all(text.as_bytes()).map_err(|e| e.to_string())?;
        }
        for jar in jars {
            let mut source = match std::fs::File::open(jar) {
                Ok(file) => file,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    logging::warn(
                        "profiles",
                        &format!("Export: skipped missing mod {}", jar.display()),
                    );
                    continue;
                }
                Err(error) => return Err(format!("{}: {error}", jar.display())),
            };
            archive
                .start_file(format!("{prefix}/mods/{}", file_name_of(jar)), options)
                .map_err(|e| e.to_string())?;
            std::io::copy(&mut source, &mut archive).map_err(|e| e.to_string())?;
            copied += 1;
        }
        for extra in collect_extra_files(game)
            .into_iter()
            .chain(export_world_screenshot_files(game, selected))
        {
            let relative = relative_posix(game, &extra);
            if let Some(selected) = selected {
                if !relative.starts_with("saves/")
                    && !relative.starts_with("screenshots/")
                    && !selected.contains(&relative)
                {
                    continue;
                }
            }
            let mut source = match std::fs::File::open(&extra) {
                Ok(file) => file,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    logging::warn(
                        "profiles",
                        &format!("Export: skipped missing file {relative}"),
                    );
                    continue;
                }
                Err(error) => return Err(format!("{}: {error}", extra.display())),
            };
            archive
                .start_file(format!("{prefix}/{relative}"), options)
                .map_err(|e| e.to_string())?;
            std::io::copy(&mut source, &mut archive).map_err(|e| e.to_string())?;
            copied += 1;
        }
        archive.finish().map_err(|e| e.to_string())?;
        export_commit(&partial, target)?;
        Ok(())
    })();
    if let Err(error) = write_result {
        let _ = std::fs::remove_file(&partial);
        return Ok(json!({
            "ok": false,
            "error": format!("Could not write the modpack: {error}")
        }));
    }
    let label = if kind == "curseforge" { "CurseForge" } else { "Prism" };
    logging::info(
        "profiles",
        &format!(
            "Profile exported ({kind}): path=\"{}\" bundled={copied}",
            target.to_string_lossy()
        ),
    );
    Ok(json!({
        "ok": true,
        "format": kind,
        "message": format!("Exported \"{name}\" for {label}: {copied} bundled files."),
        "path": target.to_string_lossy(),
    }))
}

pub fn export_scan(app: &Arc<AppState>) -> Result<Value, String> {
    let (root, name, summary) = {
        let core = app.core.lock().unwrap();
        let Some(index) = core.active_instance_index() else {
            return Ok(json!({"ok": false, "error": "Select a profile first."}));
        };
        let instance = core.instances[index].clone();
        let root = PathBuf::from(util::str_of(instance.get("_root")));
        let raw_name = util::str_of(instance.get("name"));
        let name = if raw_name.is_empty() {
            file_name_of(&root)
        } else {
            raw_name
        };
        let summary = super::profiles::summarize(&core, &instance);
        (root, name, summary)
    };
    let game = game_dir(&root);
    let folder = mods_dir(&root);
    let mut mods: Vec<Value> = Vec::new();
    if folder.is_dir() {
        if let Ok(entries) = std::fs::read_dir(&folder) {
            let mut found: Vec<PathBuf> = entries
                .flatten()
                .map(|entry| entry.path())
                .filter(|path| {
                    if !path.is_file() {
                        return false;
                    }
                    let lower = file_name_of(path).to_lowercase();
                    lower.ends_with(".jar") || lower.ends_with(".jar.disabled")
                })
                .collect();
            found.sort_by_key(|path| file_name_of(path).to_lowercase());
            for path in found {
                let jar_name = file_name_of(&path);
                let size = std::fs::metadata(&path).map(|meta| meta.len()).unwrap_or(0);
                mods.push(json!({
                    "path": format!("mods/{jar_name}"),
                    "name": jar_name,
                    "size": size,
                    "disabled": jar_name.to_lowercase().ends_with(".jar.disabled"),
                }));
            }
        }
    }
    let mut files: Vec<Value> = Vec::new();
    for extra in collect_extra_files(&game) {
        let relative = relative_posix(&game, &extra);
        let top = relative
            .split_once('/')
            .map(|(top, _)| top)
            .unwrap_or("");
        let size = std::fs::metadata(&extra).map(|meta| meta.len()).unwrap_or(0);
        files.push(json!({
            "path": relative,
            "name": file_name_of(&extra),
            "group": top,
            "size": size,
        }));
    }
    let saves = game.join("saves");
    if saves.is_dir() {
        let mut worlds: Vec<PathBuf> = std::fs::read_dir(&saves)
            .map(|entries| {
                entries
                    .flatten()
                    .map(|entry| entry.path())
                    .filter(|path| path.is_dir())
                    .collect()
            })
            .unwrap_or_default();
        worlds.sort_by_key(|path| file_name_of(path).to_lowercase());
        for world in worlds {
            let world_name = file_name_of(&world);
            let (file_count, size) = dir_file_count_size(&world);
            files.push(json!({
                "path": format!("saves/{world_name}"),
                "name": world_name,
                "group": "saves",
                "size": size,
                "files": file_count,
                "directory": true,
            }));
        }
    }
    let shots = game.join("screenshots");
    if shots.is_dir() {
        let mut shots_list: Vec<PathBuf> = std::fs::read_dir(&shots)
            .map(|entries| {
                entries
                    .flatten()
                    .map(|entry| entry.path())
                    .filter(|path| path.is_file())
                    .collect()
            })
            .unwrap_or_default();
        shots_list.sort_by_key(|path| file_name_of(path).to_lowercase());
        for shot in shots_list {
            let shot_name = file_name_of(&shot);
            let size = std::fs::metadata(&shot).map(|meta| meta.len()).unwrap_or(0);
            files.push(json!({
                "path": format!("screenshots/{shot_name}"),
                "name": shot_name,
                "group": "screenshots",
                "size": size,
            }));
        }
    }
    Ok(json!({
        "ok": true,
        "name": name,
        "version": "1.0.0",
        "minecraft": util::str_of(summary.get("base")),
        "loader": util::str_of(summary.get("loader")),
        "loader_version": util::str_of(summary.get("loader_version")),
        "mods": mods,
        "files": files,
    }))
}

pub fn export_profile(app: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let (root, mut name, summary) = {
        let core = app.core.lock().unwrap();
        let Some(index) = core.active_instance_index() else {
            return Ok(json!({"ok": false, "error": "Select a profile first."}));
        };
        let instance = core.instances[index].clone();
        let root = PathBuf::from(util::str_of(instance.get("_root")));
        let raw_name = util::str_of(instance.get("name"));
        let name = if raw_name.is_empty() {
            file_name_of(&root)
        } else {
            raw_name
        };
        let summary = super::profiles::summarize(&core, &instance);
        (root, name, summary)
    };
    let options = args.get(2).filter(|value| value.is_object());
    if let Some(custom) = options
        .and_then(|value| value.get("name"))
        .map(|value| util::str_of(Some(value)).trim().to_string())
    {
        if !custom.is_empty() {
            name = custom.chars().take(64).collect();
        }
    }
    let pack_version = options
        .and_then(|value| value.get("version"))
        .map(|value| util::str_of(Some(value)).trim().chars().take(32).collect::<String>())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "1.0.0".to_string());
    let selected = export_selection(options);
    let mut path = arg_str(args, 0);
    let mut kind = arg_str(args, 1).trim().to_lowercase();
    if kind.is_empty() && !path.is_empty() {
        kind = if util::suffix_lower(Path::new(&path)) == ".mrpack" {
            "mrpack".to_string()
        } else {
            "curseforge".to_string()
        };
    }
    kind = match kind.as_str() {
        "" | "modrinth" | "mrpack" => "mrpack".to_string(),
        "cf" | "curseforge" => "curseforge".to_string(),
        "multimc" | "prism" => "prism".to_string(),
        other => {
            return Ok(json!({
                "ok": false,
                "error": format!("Unknown export format: {other}")
            }));
        }
    };
    if path.is_empty() {
        let safe = safe_filename(&name);
        let (default_name, default_ext, filters): (String, &str, Vec<(&str, &str)>) =
            match kind.as_str() {
                "mrpack" => (
                    format!("{safe}.mrpack"),
                    "mrpack",
                    vec![
                        ("Modrinth modpack", "*.mrpack"),
                        ("Zip archive", "*.zip"),
                        ("All files", "*.*"),
                    ],
                ),
                "curseforge" => (
                    format!("{safe}-CurseForge.zip"),
                    "zip",
                    vec![("CurseForge modpack", "*.zip"), ("All files", "*.*")],
                ),
                _ => (
                    format!("{safe}-Prism.zip"),
                    "zip",
                    vec![("Prism instance", "*.zip"), ("All files", "*.*")],
                ),
            };
        let home = config::home_dir();
        let downloads = home.join("Downloads");
        let initial = if downloads.is_dir() { downloads } else { home };
        let picked = match pick_save(
            "Export profile",
            &filters,
            default_ext,
            &default_name,
            &initial.to_string_lossy(),
        ) {
            Ok(value) => value,
            Err(error) => {
                return Ok(json!({
                    "ok": false,
                    "error": format!("Could not open the save dialog: {error}")
                }));
            }
        };
        if picked.is_empty() {
            return Ok(json!({"ok": false, "cancelled": true}));
        }
        path = picked;
    }
    let mut target = PathBuf::from(&path);
    let suffix = util::suffix_lower(&target);
    if kind == "mrpack" {
        if suffix != ".mrpack" && suffix != ".zip" {
            target = target.with_extension("mrpack");
        }
    } else if suffix != ".zip" {
        target = target.with_extension("zip");
    }

    let game = game_dir(&root);
    let folder = mods_dir(&root);
    let mut tracked: HashMap<String, Value> = HashMap::new();
    if let Some(Value::Object(state_map)) = util::read_json(&root.join("installed_mods.json")) {
        for (_project_id, entry) in state_map {
            if entry.is_object() && util::truthy(entry.get("filename")) {
                let filename = safe_filename(&util::str_of(entry.get("filename")));
                tracked.insert(filename, entry);
            }
        }
    }

    let mut jars: Vec<PathBuf> = Vec::new();
    if folder.is_dir() {
        if let Ok(entries) = std::fs::read_dir(&folder) {
            let mut found: Vec<PathBuf> = entries
                .flatten()
                .map(|entry| entry.path())
                .filter(|path| {
                    if !path.is_file() {
                        return false;
                    }
                    let lower = file_name_of(path).to_lowercase();
                    lower.ends_with(".jar") || lower.ends_with(".jar.disabled")
                })
                .collect();
            found.sort_by_key(|path| file_name_of(path).to_lowercase());
            jars = found;
        }
    }
    if let Some(selected) = &selected {
        jars.retain(|jar| selected.contains(&format!("mods/{}", file_name_of(jar))));
    }

    let base_early = util::str_of(summary.get("base"));
    let loader_early = {
        let raw = util::str_of(summary.get("loader"));
        if raw.is_empty() { "any".to_string() } else { raw }
    };
    let loader_version_early = util::str_of(summary.get("loader_version"));
    if kind != "mrpack" {
        return export_other_format(
            &kind,
            &target,
            &name,
            &game,
            &jars,
            &base_early,
            &loader_early,
            &loader_version_early,
            &pack_version,
            selected.as_ref(),
        );
    }

    let mut entries: Vec<(PathBuf, Value)> = Vec::new();
    let mut bundled_mods: Vec<PathBuf> = Vec::new();
    let mut version_ids: Vec<String> = Vec::new();
    for jar in jars {
        let jar_name = file_name_of(&jar);
        if jar_name.to_lowercase().ends_with(".jar.disabled") {
            bundled_mods.push(jar);
            continue;
        }
        let Some(entry) = tracked.get(&jar_name) else {
            // A hand-installed jar has no Modrinth version; keep it in the pack.
            bundled_mods.push(jar);
            continue;
        };
        let source = {
            let raw = util::str_of(entry.get("source"));
            if raw.is_empty() { "modrinth".to_string() } else { raw }
        };
        if source != "modrinth" {
            bundled_mods.push(jar);
            continue;
        }
        let version_id = util::str_of(entry.get("version_id"));
        if !version_id.is_empty() {
            version_ids.push(version_id);
        }
        entries.push((jar, entry.clone()));
    }

    // Resource packs, shader packs and data packs downloaded from Modrinth
    // are tracked in installed_packs.json; index them too instead of forcing
    // every pack file into overrides/.
    let packs_state = read_packs_state(&root);
    let mut tracked_packs: Vec<(PathBuf, String, Value)> = Vec::new();
    for (kind, dir_name) in [
        ("resourcepack", "resourcepacks"),
        ("shader", "shaderpacks"),
        ("datapack", "datapacks"),
    ] {
        let Some(Value::Object(bucket)) = packs_state.get(kind) else {
            continue;
        };
        let mut seen: BTreeSet<String> = BTreeSet::new();
        for entry in bucket.values() {
            if !entry.is_object() {
                continue;
            }
            let filename = field_str(entry, "filename");
            if filename.is_empty() {
                continue;
            }
            let relative = format!("{dir_name}/{filename}");
            if !seen.insert(relative.clone()) {
                continue;
            }
            if let Some(selected) = &selected {
                if !selected.contains(&relative) {
                    continue;
                }
            }
            let source = {
                let raw = field_str(entry, "source");
                if raw.is_empty() { "modrinth".to_string() } else { raw }
            };
            if source != "modrinth" {
                continue;
            }
            let path = game.join(dir_name).join(&filename);
            if !path.is_file() {
                continue;
            }
            let version_id = field_str(entry, "version_id");
            if !version_id.is_empty() {
                version_ids.push(version_id);
            }
            tracked_packs.push((path, relative, entry.clone()));
        }
    }
    tracked_packs.sort_by(|a, b| a.1.to_lowercase().cmp(&b.1.to_lowercase()));

    let versions = export_versions(&version_ids);

    let mut files: Vec<Value> = Vec::new();
    let mut indexed_paths: HashSet<String> = HashSet::new();
    for (jar, entry) in &entries {
        let jar_name = file_name_of(jar);
        let (sha1, sha512) = match hash_file_sha1_sha512(jar) {
            Ok(hashes) => hashes,
            Err(error) => {
                logging::warn(
                    "profiles",
                    &format!("Export: cannot hash {jar_name}: {error}"),
                );
                bundled_mods.push(jar.clone());
                continue;
            }
        };
        let version_id = util::str_of(entry.get("version_id"));
        let mut version = versions.get(&version_id).cloned();
        if version.is_none() {
            version = modrinth_version_by_hash(&sha1);
        }
        let url = version
            .as_ref()
            .map(|item| modrinth_file_url(item, &jar_name, &sha1))
            .unwrap_or_default();
        if url.is_empty() {
            bundled_mods.push(jar.clone());
            continue;
        }
        let size = std::fs::metadata(jar).map(|meta| meta.len()).unwrap_or(0);
        files.push(json!({
            "path": format!("mods/{jar_name}"),
            "hashes": {"sha1": sha1, "sha512": sha512},
            "env": {"client": "required", "server": "required"},
            "downloads": [url],
            "fileSize": size,
        }));
    }

    for (path, relative, entry) in &tracked_packs {
        let filename = file_name_of(path);
        let (sha1, sha512) = match hash_file_sha1_sha512(path) {
            Ok(hashes) => hashes,
            Err(error) => {
                logging::warn(
                    "profiles",
                    &format!("Export: cannot hash {relative}: {error}"),
                );
                continue;
            }
        };
        let version_id = field_str(entry, "version_id");
        let mut version = versions.get(&version_id).cloned();
        if version.is_none() {
            version = modrinth_version_by_hash(&sha1);
        }
        let url = version
            .as_ref()
            .map(|item| modrinth_file_url(item, &filename, &sha1))
            .unwrap_or_default();
        if url.is_empty() {
            continue;
        }
        let size = std::fs::metadata(path).map(|meta| meta.len()).unwrap_or(0);
        files.push(json!({
            "path": relative,
            "hashes": {"sha1": sha1, "sha512": sha512},
            "downloads": [url],
            "fileSize": size,
        }));
        indexed_paths.insert(relative.clone());
    }

    let base = util::str_of(summary.get("base"));
    let loader = {
        let raw = util::str_of(summary.get("loader"));
        if raw.is_empty() { "any".to_string() } else { raw }
    };
    let loader_version = util::str_of(summary.get("loader_version"));
    let loader_label = util::str_of(summary.get("loader_label"));
    let summary_text: String = format!(
        "Minecraft {} · {}",
        if base.is_empty() { "?" } else { &base },
        if loader_label.is_empty() { "vanilla" } else { &loader_label }
    )
    .chars()
    .take(256)
    .collect();
    let title: String = name.chars().take(64).collect();
    let mut index = json!({
        "formatVersion": 1,
        "game": "minecraft",
        "versionId": pack_version,
        "name": title,
        "summary": summary_text,
        "files": files,
    });
    let mut dependencies = Map::new();
    if !base.is_empty() {
        dependencies.insert("minecraft".into(), json!(base));
    }
    if ["fabric", "quilt", "forge", "neoforge"].contains(&loader.as_str())
        && !loader_version.is_empty()
    {
        let key = if loader == "fabric" || loader == "quilt" {
            format!("{loader}-loader")
        } else {
            loader.clone()
        };
        dependencies.insert(key, json!(loader_version));
    }
    if !dependencies.is_empty() {
        index["dependencies"] = Value::Object(dependencies);
    }

    let partial = export_temp_path();
    if let Some(parent) = target.parent() {
        if let Err(error) = std::fs::create_dir_all(parent) {
            return Ok(json!({
                "ok": false,
                "error": format!("Could not write the modpack: {error}")
            }));
        }
    }
    let mut copied: usize = 0;
    let write_result = (|| -> Result<(), String> {
        let file = std::fs::File::create(&partial).map_err(|error| error.to_string())?;
        let mut archive = zip::ZipWriter::new(file);
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        let index_text = serde_json::to_string_pretty(&index).map_err(|error| error.to_string())?;
        archive
            .start_file("modrinth.index.json", options)
            .map_err(|error| error.to_string())?;
        archive
            .write_all(index_text.as_bytes())
            .map_err(|error| error.to_string())?;
        for jar in &bundled_mods {
            let jar_name = file_name_of(jar);
            let mut source = match std::fs::File::open(jar) {
                Ok(file) => file,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    logging::warn(
                        "profiles",
                        &format!("Export: skipped missing mod {jar_name}"),
                    );
                    continue;
                }
                Err(error) => return Err(format!("{jar_name}: {error}")),
            };
            archive
                .start_file(format!("overrides/mods/{jar_name}"), options)
                .map_err(|error| error.to_string())?;
            std::io::copy(&mut source, &mut archive).map_err(|error| error.to_string())?;
            copied += 1;
        }
        for extra in collect_extra_files(&game)
            .into_iter()
            .chain(export_world_screenshot_files(&game, selected.as_ref()))
        {
            let relative = relative_posix(&game, &extra);
            if indexed_paths.contains(&relative) {
                continue;
            }
            if let Some(selected) = &selected {
                if !relative.starts_with("saves/")
                    && !relative.starts_with("screenshots/")
                    && !selected.contains(&relative)
                {
                    continue;
                }
            }
            let mut source = match std::fs::File::open(&extra) {
                Ok(file) => file,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    logging::warn(
                        "profiles",
                        &format!("Export: skipped missing file {relative}"),
                    );
                    continue;
                }
                Err(error) => return Err(format!("{relative}: {error}")),
            };
            archive
                .start_file(format!("overrides/{relative}"), options)
                .map_err(|error| error.to_string())?;
            std::io::copy(&mut source, &mut archive).map_err(|error| error.to_string())?;
            copied += 1;
        }
        archive.finish().map_err(|error| error.to_string())?;
        export_commit(&partial, &target)?;
        Ok(())
    })();
    if let Err(error) = write_result {
        let _ = std::fs::remove_file(&partial);
        return Ok(json!({
            "ok": false,
            "error": format!("Could not write the modpack: {error}")
        }));
    }
    let slug = util::str_of(summary.get("slug"));
    logging::info(
        "profiles",
        &format!(
            "Profile exported: slug=\"{slug}\" path=\"{}\" downloads={} bundled={copied}",
            target.to_string_lossy(),
            files.len()
        ),
    );
    let _ = app;
    Ok(json!({
        "ok": true,
        "message": format!(
            "Exported \"{name}\": {} downloads and {copied} bundled files.",
            files.len()
        ),
        "path": target.to_string_lossy(),
    }))
}

// --------------------------------------------------------------- dispatch

fn shortcut_name(name: &str) -> String {
    let mut clean = String::new();
    for ch in name.chars() {
        match ch {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => clean.push(' '),
            value if (value as u32) < 32 => clean.push(' '),
            value => clean.push(value),
        }
    }
    let clean = clean
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .trim()
        .trim_end_matches('.')
        .to_string();
    if clean.is_empty() {
        "Nexi build".to_string()
    } else {
        clean.chars().take(80).collect()
    }
}

/// Wrap PNG bytes into a single-image .ico. Storing the PNG directly keeps
/// the exact colours and alpha of the build icon (Icon.FromHandle produced
/// corrupted palettes).
fn write_png_ico(png: &[u8], target: &Path) -> Result<(), String> {
    const SIG: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    if png.len() < 33 || !png.starts_with(&SIG) || &png[12..16] != b"IHDR" {
        return Err("not a PNG image".into());
    }
    let width = u32::from_be_bytes([png[16], png[17], png[18], png[19]]);
    let height = u32::from_be_bytes([png[20], png[21], png[22], png[23]]);
    let w_byte = if width >= 256 { 0 } else { width as u8 };
    let h_byte = if height >= 256 { 0 } else { height as u8 };
    let mut bytes = Vec::with_capacity(22 + png.len());
    bytes.extend_from_slice(&[0, 0, 1, 0, 1, 0]); // ICONDIR: 1 icon
    bytes.push(w_byte);
    bytes.push(h_byte);
    bytes.push(0); // palette colours
    bytes.push(0); // reserved
    bytes.extend_from_slice(&1u16.to_le_bytes()); // planes
    bytes.extend_from_slice(&32u16.to_le_bytes()); // bit depth
    bytes.extend_from_slice(&(png.len() as u32).to_le_bytes());
    bytes.extend_from_slice(&22u32.to_le_bytes()); // offset
    bytes.extend_from_slice(png);
    std::fs::write(target, bytes).map_err(|error| error.to_string())
}

pub fn create_shortcut(state: &Arc<AppState>, _args: &[Value]) -> Result<Value, String> {
    let instance = {
        let core = state.core.lock().unwrap();
        core.active_instance_index()
            .map(|index| core.instances[index].clone())
    };
    let Some(instance) = instance else {
        return Ok(json!({"ok": false, "error": "Select a build first."}));
    };
    let slug = util::str_of(instance.get("_slug"));
    let raw_name = util::str_of(instance.get("name"));
    let name = if raw_name.trim().is_empty() {
        slug.clone()
    } else {
        raw_name
    };
    #[cfg(not(windows))]
    {
        let _ = (&slug, &name);
        Ok(json!({
            "ok": false,
            "error": "Desktop shortcuts are only supported on Windows."
        }))
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let target = std::env::var("NEXI_TAURI_EXE")
            .ok()
            .map(|value| value.trim().trim_matches('"').to_string())
            .filter(|value| !value.is_empty())
            .or_else(|| {
                let exe = std::env::current_exe().ok()?;
                let file = exe
                    .file_name()
                    .map(|name| name.to_string_lossy().to_lowercase())
                    .unwrap_or_default();
                if file.starts_with("nexi-backend") {
                    if let Some(parent) = exe.parent() {
                        for candidate in ["nexi-launcher.exe", "NEXILauncher.exe"] {
                            let path = parent.join(candidate);
                            if path.is_file() {
                                return Some(path.display().to_string());
                            }
                        }
                    }
                }
                Some(exe.display().to_string())
            })
            .unwrap_or_default();
        if target.is_empty() {
            return Ok(json!({
                "ok": false,
                "error": "Could not find the launcher executable."
            }));
        }
        let workdir = Path::new(&target)
            .parent()
            .map(|path| path.display().to_string())
            .unwrap_or_default();
        let file_name = shortcut_name(&name);
        let safe_slug: String = slug
            .chars()
            .filter(|ch| ch.is_ascii_alphanumeric() || *ch == '-' || *ch == '_')
            .collect();
        if safe_slug.is_empty() {
            return Ok(json!({"ok": false, "error": "Unknown build."}));
        }
        // A tiny launcher script: forward the launch request to the running
        // launcher when it is open (no second window), otherwise start the
        // launcher with --launch-profile so the game starts right away.
        let data = config::data_dir();
        let scripts_dir = data.join("shortcut-launchers");
        if let Err(error) = std::fs::create_dir_all(&scripts_dir) {
            return Ok(json!({
                "ok": false,
                "error": format!("Could not prepare the shortcut: {error}")
            }));
        }
        let ps1_path = scripts_dir.join(format!("{safe_slug}.ps1"));
        let quote_ps = |value: &str| value.replace('\'', "''");
        let ps1 = format!(
            "\u{feff}$ErrorActionPreference = 'SilentlyContinue'\r\n\
$slug = '{slug}'\r\n\
$exe = '{exe}'\r\n\
$forwarded = $false\r\n\
try {{\r\n\
  $client = New-Object System.Net.Sockets.TcpClient\r\n\
  $client.Connect('127.0.0.1', 47821)\r\n\
  $stream = $client.GetStream()\r\n\
  $bytes = [System.Text.Encoding]::UTF8.GetBytes(\"NEXI-LINK nexi://launch/$slug`n\")\r\n\
  $stream.Write($bytes, 0, $bytes.Length)\r\n\
  $stream.Flush()\r\n\
  $buf = New-Object byte[] 2\r\n\
  $stream.ReadTimeout = 2000\r\n\
  $read = $stream.Read($buf, 0, 2)\r\n\
  if ($read -ge 2 -and $buf[0] -eq 79 -and $buf[1] -eq 75) {{ $forwarded = $true }}\r\n\
  $client.Close()\r\n\
}} catch {{}}\r\n\
if (-not $forwarded) {{\r\n\
  Start-Process -FilePath $exe -ArgumentList @('--launch-profile', \"`\"$slug`\"\")\r\n\
}}\r\n",
            slug = quote_ps(&slug),
            exe = quote_ps(&target),
        );
        if let Err(error) = std::fs::write(&ps1_path, ps1.as_bytes()) {
            return Ok(json!({
                "ok": false,
                "error": format!("Could not write the shortcut launcher: {error}")
            }));
        }
        // Convert the build's own icon to .ico for the shortcut; fall back to
        // the launcher icon when the build has none or conversion fails.
        let mut icon_source = String::new();
        let root_dir = PathBuf::from(util::str_of(instance.get("_root")));
        let icon_field = util::str_of(instance.get("icon"));
        if !icon_field.is_empty() {
            let candidate = root_dir.join(&icon_field);
            if candidate.is_file() {
                icon_source = candidate.display().to_string();
            }
        }
        let ico_dir = data.join("shortcut-icons");
        let _ = std::fs::create_dir_all(&ico_dir);
        let ico_path = ico_dir.join(format!("{safe_slug}.ico"));
        let system_root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".to_string());
        let powershell = Path::new(&system_root)
            .join("System32")
            .join("WindowsPowerShell")
            .join("v1.0")
            .join("powershell.exe");
        let powershell = if powershell.is_file() {
            powershell.display().to_string()
        } else {
            "powershell.exe".to_string()
        };
        // Build a proper .ico from the profile icon. PNG files are embedded
        // as-is; other formats are first converted to a 64px PNG by
        // System.Drawing.
        let mut icon_ico = String::new();
        if !icon_source.is_empty() {
            if let Ok(bytes) = std::fs::read(&icon_source) {
                let png_sig: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
                let png_bytes = if bytes.starts_with(&png_sig) {
                    Some(bytes)
                } else {
                    let temp_png = ico_dir.join(format!("{safe_slug}-tmp.png"));
                    let convert = r#"Add-Type -AssemblyName System.Drawing
$src = [System.Drawing.Image]::FromFile($env:NEXI_ICON_SRC)
$size = 64
$bmp = New-Object System.Drawing.Bitmap $size, $size
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$g.DrawImage($src, 0, 0, $size, $size)
$g.Dispose()
$src.Dispose()
$bmp.Save($env:NEXI_ICON_PNG, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()"#;
                    let converted = std::process::Command::new(&powershell)
                        .args([
                            "-NoProfile",
                            "-NonInteractive",
                            "-ExecutionPolicy",
                            "Bypass",
                            "-Command",
                            convert,
                        ])
                        .env("NEXI_ICON_SRC", &icon_source)
                        .env("NEXI_ICON_PNG", &temp_png)
                        .creation_flags(CREATE_NO_WINDOW)
                        .status()
                        .map(|status| status.success())
                        .unwrap_or(false);
                    let result = if converted {
                        std::fs::read(&temp_png).ok()
                    } else {
                        None
                    };
                    let _ = std::fs::remove_file(&temp_png);
                    result
                };
                if let Some(png) = png_bytes {
                    if write_png_ico(&png, &ico_path).is_ok() {
                        icon_ico = ico_path.display().to_string();
                    }
                }
            }
        }
        let ps_args = format!(
            "-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File \"{}\"",
            ps1_path.display()
        );
        let script = r#"$ws = New-Object -ComObject WScript.Shell
$desktop = [Environment]::GetFolderPath('Desktop')
if (-not $desktop) { $desktop = Join-Path $env:USERPROFILE 'Desktop' }
$path = Join-Path $desktop ($env:NEXI_LNK_NAME + '.lnk')
$iconLoc = $env:NEXI_LNK_LAUNCHER + ',0'
if ($env:NEXI_LNK_ICO -and (Test-Path $env:NEXI_LNK_ICO)) { $iconLoc = $env:NEXI_LNK_ICO + ',0' }
$s = $ws.CreateShortcut($path)
$s.TargetPath = $env:NEXI_LNK_TARGET
$s.Arguments = $env:NEXI_LNK_ARGS
$s.WorkingDirectory = $env:NEXI_LNK_WORKDIR
$s.Description = $env:NEXI_LNK_DESC
$s.IconLocation = $iconLoc
$s.Save()
Write-Output $path"#;
        let output = std::process::Command::new(&powershell)
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-Command",
                script,
            ])
            .env("NEXI_LNK_NAME", &file_name)
            .env("NEXI_LNK_TARGET", &powershell)
            .env("NEXI_LNK_LAUNCHER", &target)
            .env("NEXI_LNK_ARGS", &ps_args)
            .env("NEXI_LNK_WORKDIR", &workdir)
            .env("NEXI_LNK_DESC", format!("Launch {name} in Nexi Launcher"))
            .env("NEXI_LNK_ICO", &icon_ico)
            .creation_flags(CREATE_NO_WINDOW)
            .output();
        match output {
            Ok(out) if out.status.success() => {
                let path = String::from_utf8_lossy(&out.stdout).trim().to_string();
                let message = format!(
                    "Shortcut \"{file_name}.lnk\" created on the desktop."
                );
                logging::info("shortcut", &message);
                Ok(json!({"ok": true, "message": message, "path": path}))
            }
            Ok(out) => {
                let error = String::from_utf8_lossy(&out.stderr).trim().to_string();
                let error = if error.is_empty() {
                    "PowerShell could not save the shortcut.".to_string()
                } else {
                    error
                };
                Ok(json!({
                    "ok": false,
                    "error": format!("Could not create the shortcut: {error}")
                }))
            }
            Err(error) => Ok(json!({
                "ok": false,
                "error": format!("Could not create the shortcut: {error}")
            })),
        }
    }
}

pub fn dispatch(
    state: &Arc<AppState>,
    method: &str,
    args: &[Value],
) -> Option<Result<Value, String>> {
    match method {
        "instance_optimize" => Some(instance_optimize(state)),
        "delete" => Some(delete(state, args)),
        "resolve_pack_icons" => Some(resolve_pack_icons(state, args)),
        "screenshot_copy" => Some(screenshot_copy(state, args)),
        "resolve_mod_icons" => Some(resolve_mod_icons(state)),
        "set_profile_icon" => Some(set_profile_icon(state)),
        "clear_profile_icon" => Some(clear_profile_icon(state)),
        "set_profile_banner" => Some(set_profile_banner(state)),
        "clear_profile_banner" => Some(clear_profile_banner(state)),
        "pick_image" => Some(pick_image(args)),
        "export_scan" => Some(export_scan(state)),
        "export_profile" => Some(export_profile(state, args)),
        "create_shortcut" => Some(create_shortcut(state, args)),
        _ => None,
    }
}
