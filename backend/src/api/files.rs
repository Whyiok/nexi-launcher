//! File browser and safe file operations for the active profile
//! (port of ``FilesApi`` in ``nexi/api/files.py``).

use std::ffi::OsString;
use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use serde_json::{json, Map, Value};
use sha1::{Digest, Sha1};

use super::{arg, arg_str};
use crate::config;
use crate::state::AppState;
use crate::util;

const MAX_ENTRIES: usize = 800;
const MAX_UNDO: usize = 30;
const MAX_SEARCH_RESULTS: usize = 60;
const MAX_SEARCH_FILE_BYTES: u64 = 512 * 1024;
const MAX_IMPORT_BYTES: usize = 128 * 1024 * 1024;

const TEXT_SUFFIXES: &[&str] = &[
    ".bat", ".cfg", ".conf", ".css", ".csv", ".html", ".ini", ".json", ".json5", ".lang", ".log",
    ".md", ".mcmeta", ".properties", ".sh", ".toml", ".tsv", ".txt", ".xml", ".yaml", ".yml",
];
const IMAGE_SUFFIXES: &[&str] = &[".bmp", ".gif", ".jpeg", ".jpg", ".png", ".webp"];
const INVALID_NAME_CHARS: &[char] = &['\\', '/', ':', '*', '?', '"', '<', '>', '|'];

fn trash_dir() -> PathBuf {
    config::data_dir().join("trash")
}

// -- path helpers ----------------------------------------------------------

/// Strip the Windows verbatim prefix that ``std::fs::canonicalize`` adds.
fn strip_verbatim(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        let text = path.to_string_lossy();
        if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{rest}"));
        }
        if let Some(rest) = text.strip_prefix(r"\\?\") {
            return PathBuf::from(rest);
        }
    }
    path
}

fn lexical_clean(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                let popped = out.pop();
                if !popped {
                    out.push("..");
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// Resolve a path like Python ``Path.resolve()`` (non-strict): canonicalize
/// the longest existing ancestor, then append the still missing components.
fn canonical_norm(path: &Path) -> PathBuf {
    if let Ok(resolved) = fs::canonicalize(path) {
        return strip_verbatim(resolved);
    }
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|dir| dir.join(path))
            .unwrap_or_else(|_| path.to_path_buf())
    };
    let mut missing: Vec<OsString> = Vec::new();
    let mut current = abs.clone();
    loop {
        if let Ok(resolved) = fs::canonicalize(&current) {
            let mut base = strip_verbatim(resolved);
            for part in missing.iter().rev() {
                base.push(part);
            }
            return lexical_clean(&base);
        }
        let Some(name) = current.file_name().map(|name| name.to_os_string()) else {
            break;
        };
        missing.push(name);
        let Some(parent) = current.parent() else {
            break;
        };
        if parent == current {
            break;
        }
        current = parent.to_path_buf();
    }
    lexical_clean(&abs)
}

fn component_eq(left: &std::ffi::OsStr, right: &std::ffi::OsStr) -> bool {
    #[cfg(windows)]
    {
        left.to_string_lossy()
            .eq_ignore_ascii_case(&right.to_string_lossy())
    }
    #[cfg(not(windows))]
    {
        left == right
    }
}

/// True when ``target`` is equal to or inside ``root`` (component-wise).
fn is_within(root: &Path, target: &Path) -> bool {
    let root_parts: Vec<Component> = root.components().collect();
    let target_parts: Vec<Component> = target.components().collect();
    if target_parts.len() < root_parts.len() {
        return false;
    }
    for (left, right) in root_parts.iter().zip(target_parts.iter()) {
        let equal = match (left, right) {
            (Component::Normal(a), Component::Normal(b)) => component_eq(a, b),
            (Component::Prefix(a), Component::Prefix(b)) => {
                component_eq(a.as_os_str(), b.as_os_str())
            }
            (Component::RootDir, Component::RootDir) => true,
            (Component::CurDir, Component::CurDir) => true,
            (Component::ParentDir, Component::ParentDir) => true,
            _ => false,
        };
        if !equal {
            return false;
        }
    }
    true
}

struct Target {
    path: PathBuf,
    rel: String,
}

/// Resolve a profile-relative path, refusing anything outside root.
fn files_target(root: &Path, raw: &str) -> Option<Target> {
    let normalized = raw.replace('\\', "/");
    let trimmed = normalized.trim().trim_matches('/');
    let mut parts: Vec<&str> = Vec::new();
    for part in trimmed.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            return None;
        }
        if part.contains(':') || part.contains('\0') {
            return None;
        }
        parts.push(part);
    }
    let mut joined = root.to_path_buf();
    for part in &parts {
        joined.push(part);
    }
    let target = canonical_norm(&joined);
    if !is_within(root, &target) {
        return None;
    }
    Some(Target {
        path: target,
        rel: parts.join("/"),
    })
}

fn files_root(state: &Arc<AppState>) -> Option<PathBuf> {
    let core = state.core.lock().unwrap();
    let index = core.active_instance_index()?;
    let root = util::str_of(core.instances[index].get("_root"));
    drop(core);
    if root.is_empty() {
        return None;
    }
    Some(canonical_norm(Path::new(&root)))
}

fn relative_posix(root: &Path, target: &Path) -> Option<String> {
    let root_parts: Vec<Component> = root.components().collect();
    let target_parts: Vec<Component> = target.components().collect();
    if target_parts.len() < root_parts.len() {
        return None;
    }
    for (left, right) in root_parts.iter().zip(target_parts.iter()) {
        let equal = match (left, right) {
            (Component::Normal(a), Component::Normal(b)) => component_eq(a, b),
            (Component::Prefix(a), Component::Prefix(b)) => {
                component_eq(a.as_os_str(), b.as_os_str())
            }
            (Component::RootDir, Component::RootDir) => true,
            _ => false,
        };
        if !equal {
            return None;
        }
    }
    let parts: Vec<String> = target_parts[root_parts.len()..]
        .iter()
        .filter_map(|component| match component {
            Component::Normal(value) => Some(value.to_string_lossy().to_string()),
            _ => None,
        })
        .collect();
    Some(parts.join("/"))
}

fn py_name(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_default()
}

/// Python ``(Path.stem, Path.suffix.lower())`` semantics.
fn py_stem_suffix(name: &str) -> (String, String) {
    if let Some(index) = name.rfind('.') {
        if index > 0 && index < name.len() - 1 {
            let stem = name[..index].to_string();
            let suffix = name[index..].to_lowercase();
            return (stem, suffix);
        }
    }
    (name.to_string(), String::new())
}

fn file_kind_name(name: &str) -> &'static str {
    let (_, suffix) = py_stem_suffix(name);
    if IMAGE_SUFFIXES.contains(&suffix.as_str()) {
        "image"
    } else if TEXT_SUFFIXES.contains(&suffix.as_str()) || suffix.is_empty() {
        "text"
    } else {
        "binary"
    }
}

fn file_kind(path: &Path) -> &'static str {
    file_kind_name(&py_name(path))
}

fn arg_or_empty(args: &[Value], index: usize) -> String {
    match args.get(index) {
        Some(value) if util::truthy(Some(value)) => util::str_of(Some(value)),
        _ => String::new(),
    }
}

fn arg_name_or_default(args: &[Value], index: usize, default: &str) -> String {
    match args.get(index) {
        None => default.to_string(),
        Some(value) if util::truthy(Some(value)) => util::str_of(Some(value)),
        Some(_) => String::new(),
    }
}

fn valid_name(name: &str) -> bool {
    !(name.is_empty()
        || name == "."
        || name == ".."
        || name.chars().count() > 200
        || name.chars().any(|ch| INVALID_NAME_CHARS.contains(&ch)))
}

// -- code pages ------------------------------------------------------------

const CP1251_HIGH: [char; 64] = [
    '\u{0402}', '\u{0403}', '\u{201A}', '\u{0453}', '\u{201E}', '\u{2026}', '\u{2020}', '\u{2021}',
    '\u{20AC}', '\u{2030}', '\u{0409}', '\u{2039}', '\u{040A}', '\u{040C}', '\u{040B}', '\u{040F}',
    '\u{0452}', '\u{2018}', '\u{2019}', '\u{201C}', '\u{201D}', '\u{2022}', '\u{2013}', '\u{2014}',
    '\0', '\u{2122}', '\u{0459}', '\u{203A}', '\u{045A}', '\u{045C}', '\u{045B}', '\u{045F}',
    '\u{00A0}', '\u{040E}', '\u{045E}', '\u{0408}', '\u{00A4}', '\u{0490}', '\u{00A6}', '\u{00A7}',
    '\u{0401}', '\u{00A9}', '\u{0404}', '\u{00AB}', '\u{00AC}', '\u{00AD}', '\u{00AE}', '\u{0407}',
    '\u{00B0}', '\u{00B1}', '\u{0406}', '\u{0456}', '\u{0491}', '\u{00B5}', '\u{00B6}', '\u{00B7}',
    '\u{0451}', '\u{2116}', '\u{0454}', '\u{00BB}', '\u{0458}', '\u{0405}', '\u{045D}', '\u{0457}',
];

fn cp1251_decode(bytes: &[u8]) -> Option<String> {
    let mut out = String::with_capacity(bytes.len());
    for &byte in bytes {
        let ch = match byte {
            0x00..=0x7F => byte as char,
            0x80..=0xBF => {
                let ch = CP1251_HIGH[(byte - 0x80) as usize];
                if ch == '\0' {
                    return None;
                }
                ch
            }
            _ => char::from_u32(0x0410 + (byte - 0xC0) as u32)?,
        };
        out.push(ch);
    }
    Some(out)
}

fn cp1251_encode(text: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(text.len());
    for ch in text.chars() {
        let code = ch as u32;
        if code <= 0x7F {
            out.push(code as u8);
        } else if (0x0410..=0x044F).contains(&code) {
            out.push((code - 0x0410 + 0xC0) as u8);
        } else {
            let mut found = None;
            for (index, item) in CP1251_HIGH.iter().enumerate() {
                if *item == ch && *item != '\0' {
                    found = Some((0x80 + index) as u8);
                    break;
                }
            }
            out.push(found?);
        }
    }
    Some(out)
}

fn decode_utf8_sig(data: &[u8]) -> Option<String> {
    let body = if data.starts_with(&[0xEF, 0xBB, 0xBF]) {
        &data[3..]
    } else {
        data
    };
    String::from_utf8(body.to_vec()).ok()
}

fn decode_lossy(data: &[u8]) -> String {
    let text = String::from_utf8_lossy(data).to_string();
    if text.contains('\r') {
        text.replace("\r\n", "\n").replace('\r', "\n")
    } else {
        text
    }
}

// -- undo stacks -----------------------------------------------------------

#[derive(Clone)]
enum Step {
    Write {
        path: String,
        bytes: Option<Vec<u8>>,
    },
    Rename {
        from: String,
        to: String,
    },
    Mkdir {
        path: String,
        create: bool,
    },
    Delete {
        path: String,
        trash: String,
    },
    Restore {
        path: String,
        trash: String,
    },
}

#[derive(Clone)]
struct Entry {
    label: String,
    undo: Step,
    redo: Step,
}

struct Stacks {
    undo: Vec<Entry>,
    redo: Vec<Entry>,
}

static STACKS: Mutex<Option<Stacks>> = Mutex::new(None);

fn with_stacks<T>(func: impl FnOnce(&mut Stacks) -> T) -> T {
    let mut guard = STACKS.lock().unwrap();
    let stacks = guard.get_or_insert_with(|| Stacks {
        undo: Vec::new(),
        redo: Vec::new(),
    });
    func(stacks)
}

fn push_undo(entry: Entry) {
    with_stacks(|stacks| {
        stacks.undo.push(entry);
        if stacks.undo.len() > MAX_UNDO {
            let excess = stacks.undo.len() - MAX_UNDO;
            stacks.undo.drain(0..excess);
        }
        stacks.redo.clear();
    });
}

fn undo_info_of(stacks: &Stacks) -> Value {
    let undo_label = stacks
        .undo
        .last()
        .map(|entry| entry.label.clone())
        .unwrap_or_default();
    let redo_label = stacks
        .redo
        .last()
        .map(|entry| entry.label.clone())
        .unwrap_or_default();
    json!({
        "count": stacks.undo.len(),
        "label": undo_label,
        "redo_count": stacks.redo.len(),
        "redo_label": redo_label,
    })
}

fn undo_info() -> Value {
    with_stacks(|stacks| undo_info_of(stacks))
}

// -- filesystem moves ------------------------------------------------------

fn copy_recursive(source: &Path, target: &Path) -> io::Result<()> {
    if source.is_dir() {
        fs::create_dir_all(target)?;
        for entry in fs::read_dir(source)? {
            let entry = entry?;
            copy_recursive(&entry.path(), &target.join(entry.file_name()))?;
        }
    } else {
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::copy(source, target)?;
    }
    Ok(())
}

/// Like ``shutil.move``: rename when possible, otherwise copy and remove.
fn move_path(source: &Path, target: &Path) -> io::Result<()> {
    match fs::rename(source, target) {
        Ok(()) => Ok(()),
        Err(_) => {
            if source.is_dir() {
                copy_recursive(source, target)?;
                fs::remove_dir_all(source)
            } else {
                if let Some(parent) = target.parent() {
                    fs::create_dir_all(parent)?;
                }
                fs::copy(source, target)?;
                fs::remove_file(source)
            }
        }
    }
}

fn remove_path(path: &Path) -> io::Result<()> {
    if path.is_dir() {
        fs::remove_dir_all(path)
    } else {
        fs::remove_file(path)
    }
}

// -- apply / trash helpers -------------------------------------------------

enum ApplyError {
    Message(String),
    Io(io::Error),
}

impl From<io::Error> for ApplyError {
    fn from(error: io::Error) -> Self {
        ApplyError::Io(error)
    }
}

fn apply_step(root: &Path, step: &Step) -> Result<(), ApplyError> {
    match step {
        Step::Write { path, bytes } => {
            let Some(target) = files_target(root, path) else {
                return Err(ApplyError::Message("That path is not valid.".into()));
            };
            match bytes {
                None => {
                    if target.path.exists() && target.path.is_file() {
                        fs::remove_file(&target.path)?;
                    }
                }
                Some(data) => {
                    if let Some(parent) = target.path.parent() {
                        fs::create_dir_all(parent)?;
                    }
                    fs::write(&target.path, data)?;
                }
            }
            Ok(())
        }
        Step::Rename { from, to } => {
            let (Some(source), Some(destination)) = (files_target(root, from), files_target(root, to))
            else {
                return Err(ApplyError::Message("That path is not valid.".into()));
            };
            if !source.path.exists() {
                return Err(ApplyError::Message(
                    "The renamed item no longer exists.".into(),
                ));
            }
            if destination.path.exists() {
                return Err(ApplyError::Message(
                    "Cannot restore the name: it is already taken.".into(),
                ));
            }
            fs::rename(&source.path, &destination.path)?;
            Ok(())
        }
        Step::Mkdir { path, create } => {
            let Some(target) = files_target(root, path) else {
                return Err(ApplyError::Message("That path is not valid.".into()));
            };
            if *create {
                if target.path.exists() {
                    return Err(ApplyError::Io(io::Error::new(
                        io::ErrorKind::AlreadyExists,
                        format!("File exists: {}", target.path.display()),
                    )));
                }
                fs::create_dir_all(&target.path)?;
            } else {
                if !target.path.is_dir() {
                    return Err(ApplyError::Message(
                        "The folder no longer exists.".into(),
                    ));
                }
                if fs::remove_dir(&target.path).is_err() {
                    return Err(ApplyError::Message(
                        "The folder is not empty, so it was kept.".into(),
                    ));
                }
            }
            Ok(())
        }
        Step::Delete { path, trash } => {
            let Some(target) = files_target(root, path) else {
                return Err(ApplyError::Message("The item no longer exists.".into()));
            };
            if !target.path.exists() {
                return Err(ApplyError::Message("The item no longer exists.".into()));
            }
            let trash = PathBuf::from(trash);
            if let Some(parent) = trash.parent() {
                fs::create_dir_all(parent)?;
            }
            move_path(&target.path, &trash)?;
            Ok(())
        }
        Step::Restore { path, trash } => {
            let Some(target) = files_target(root, path) else {
                return Err(ApplyError::Message(
                    "The deleted item is no longer available.".into(),
                ));
            };
            let trash = PathBuf::from(trash);
            if !trash.exists() {
                return Err(ApplyError::Message(
                    "The deleted item is no longer available.".into(),
                ));
            }
            if let Some(parent) = target.path.parent() {
                fs::create_dir_all(parent)?;
            }
            move_path(&trash, &target.path)?;
            Ok(())
        }
    }
}

fn apply_error_text(error: ApplyError) -> String {
    match error {
        ApplyError::Message(text) => text,
        ApplyError::Io(error) => error.to_string(),
    }
}

fn purge_trash() {
    let trash = trash_dir();
    if !trash.is_dir() {
        return;
    }
    let now = SystemTime::now();
    let max_age = std::time::Duration::from_secs(7 * 86400);
    let Ok(entries) = fs::read_dir(&trash) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let modified = match fs::metadata(&path).and_then(|meta| meta.modified()) {
            Ok(time) => time,
            Err(_) => continue,
        };
        let age = now.duration_since(modified).unwrap_or_default();
        if age < max_age {
            continue;
        }
        let _ = remove_path(&path);
    }
}

fn trash_entry(folder: &Path) -> (Option<PathBuf>, Map<String, Value>) {
    if !folder.is_dir() {
        return (None, Map::new());
    }
    let mut meta = Map::new();
    let meta_path = folder.join("meta.json");
    if meta_path.is_file() {
        if let Some(Value::Object(data)) = util::read_json(&meta_path) {
            meta = data;
        }
    }
    let mut item = folder.join("item");
    if !item.exists() {
        let candidates: Vec<PathBuf> = fs::read_dir(folder)
            .map(|entries| {
                entries
                    .flatten()
                    .map(|entry| entry.path())
                    .filter(|path| path.file_name().map(|name| name != "meta.json").unwrap_or(true))
                    .collect()
            })
            .unwrap_or_default();
        item = match candidates.into_iter().next() {
            Some(found) => found,
            None => return (None, meta),
        };
    }
    (Some(item), meta)
}

fn now_secs() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs_f64())
        .unwrap_or(0.0)
}

fn meta_str(meta: &Map<String, Value>, key: &str) -> String {
    match meta.get(key) {
        None | Some(Value::Null) => String::new(),
        Some(value) if !util::truthy(Some(value)) => String::new(),
        Some(value) => util::str_of(Some(value)),
    }
}

fn new_trash_id() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let count = COUNTER.fetch_add(1, Ordering::SeqCst);
    let mut hasher = Sha1::new();
    hasher.update(nanos.to_le_bytes());
    hasher.update(std::process::id().to_le_bytes());
    hasher.update(count.to_le_bytes());
    let digest = hasher.finalize();
    let hex: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    hex[..32].to_string()
}

// -- listing ---------------------------------------------------------------

fn folder_size(path: &Path) -> u64 {
    let mut total: u64 = 0;
    let mut stack = vec![path.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let child = entry.path();
            let Ok(meta) = fs::symlink_metadata(&child) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                stack.push(child);
            } else if meta.is_file() {
                total = total.saturating_add(meta.len());
            }
        }
    }
    total
}

pub fn profile_files(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let path = arg_str(args, 0);
    let Some(root) = files_root(state) else {
        return Ok(json!({"ok": false, "error": "Select a profile first."}));
    };
    let Some(target) = files_target(&root, &path) else {
        return Ok(json!({"ok": false, "error": "That path is not inside the profile."}));
    };
    if !target.path.exists() {
        return Ok(json!({"ok": false, "error": "That folder no longer exists."}));
    }
    if target.path.is_file() {
        return Ok(json!({"ok": false, "error": "That path is a file, not a folder."}));
    }
    let mut children: Vec<(String, PathBuf, bool, u64)> = Vec::new();
    let mut total_size: u64 = 0;
    match fs::read_dir(&target.path) {
        Ok(entries) => {
            for entry in entries.flatten() {
                let child = entry.path();
                let name = entry.file_name().to_string_lossy().to_string();
                let is_dir = child.is_dir();
                let size = if is_dir {
                    folder_size(&child)
                } else {
                    fs::metadata(&child).map(|meta| meta.len()).unwrap_or(0)
                };
                total_size = total_size.saturating_add(size);
                children.push((name, child, is_dir, size));
            }
        }
        Err(error) => {
            crate::logging::warn("profile_files", &format!("{error}"));
            return Ok(json!({"ok": false, "error": format!("Could not read the folder: {error}")}));
        }
    }
    children.sort_by(|left, right| {
        (!left.2, left.0.to_lowercase()).cmp(&(!right.2, right.0.to_lowercase()))
    });
    let truncated = children.len() > MAX_ENTRIES;
    let mut entries = Vec::new();
    for (name, child, is_dir, size) in children.into_iter().take(MAX_ENTRIES) {
        let rel = relative_posix(&root, &child).unwrap_or_else(|| name.clone());
        entries.push(json!({
            "name": name,
            "path": rel,
            "dir": is_dir,
            "size": size,
            "kind": if is_dir { "folder" } else { file_kind(&child) },
        }));
    }
    Ok(json!({
        "ok": true,
        "path": target.rel,
        "root": root.to_string_lossy(),
        "entries": entries,
        "size": total_size,
        "truncated": truncated,
        "undo": undo_info(),
    }))
}

// -- reading ---------------------------------------------------------------

pub fn profile_file_read(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let path = arg_str(args, 0);
    let Some(root) = files_root(state) else {
        return Ok(json!({"ok": false, "error": "Select a profile first."}));
    };
    let Some(target) = files_target(&root, &path) else {
        return Ok(json!({"ok": false, "error": "That path is not inside the profile."}));
    };
    if target.rel.is_empty() {
        return Ok(json!({"ok": false, "error": "That path is not inside the profile."}));
    }
    if !target.path.is_file() {
        return Ok(json!({"ok": false, "error": "That file no longer exists."}));
    }
    let size = match fs::metadata(&target.path) {
        Ok(meta) => meta.len(),
        Err(error) => return Ok(json!({"ok": false, "error": error.to_string()})),
    };
    let data = match fs::read(&target.path) {
        Ok(data) => data,
        Err(error) => return Ok(json!({"ok": false, "error": error.to_string()})),
    };
    if data[..data.len().min(8192)].contains(&0) {
        return Ok(json!({
            "ok": false,
            "size": size,
            "error": "This is a binary file. Open it externally.",
        }));
    }
    let text = decode_utf8_sig(&data).or_else(|| cp1251_decode(&data));
    let Some(text) = text else {
        return Ok(json!({
            "ok": false,
            "size": size,
            "error": "This file is not readable text. Open it externally.",
        }));
    };
    Ok(json!({
        "ok": true,
        "path": target.rel,
        "name": py_name(&target.path),
        "size": size,
        "kind": file_kind(&target.path),
        "text": text,
    }))
}

// -- editing ---------------------------------------------------------------

pub fn profile_file_write(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let path = arg_str(args, 0);
    let text = match arg(args, 1) {
        None | Some(Value::Null) => String::new(),
        Some(value) => util::str_of(Some(value)),
    };
    let Some(root) = files_root(state) else {
        return Ok(json!({"ok": false, "error": "Select a profile first."}));
    };
    let Some(target) = files_target(&root, &path) else {
        return Ok(json!({"ok": false, "error": "That path is not inside the profile."}));
    };
    if target.rel.is_empty() {
        return Ok(json!({"ok": false, "error": "That path is not inside the profile."}));
    }
    if target.path.exists() && target.path.is_dir() {
        return Ok(json!({"ok": false, "error": "That path is a folder."}));
    }
    if file_kind(&target.path) != "text" {
        return Ok(json!({"ok": false, "error": "Only text files can be edited here."}));
    }
    let mut old_bytes: Option<Vec<u8>> = None;
    let mut encoding = "utf-8";
    if target.path.exists() {
        let bytes = match fs::read(&target.path) {
            Ok(bytes) => bytes,
            Err(error) => return Ok(json!({"ok": false, "error": error.to_string()})),
        };
        if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
            encoding = "utf-8-sig";
        } else if std::str::from_utf8(&bytes).is_err() {
            if cp1251_decode(&bytes).is_some() {
                encoding = "cp1251";
            } else {
                return Ok(json!({
                    "ok": false,
                    "error": "This file is not readable text, so it cannot be edited safely.",
                }));
            }
        }
        old_bytes = Some(bytes);
    }
    let data: Vec<u8> = match encoding {
        "utf-8-sig" => {
            let mut out = vec![0xEF, 0xBB, 0xBF];
            out.extend_from_slice(text.as_bytes());
            out
        }
        "cp1251" => match cp1251_encode(&text) {
            Some(bytes) => bytes,
            None => {
                encoding = "utf-8";
                text.as_bytes().to_vec()
            }
        },
        _ => text.as_bytes().to_vec(),
    };
    let _ = encoding;
    if let Some(parent) = target.path.parent() {
        if let Err(error) = fs::create_dir_all(parent) {
            return Ok(json!({"ok": false, "error": error.to_string()}));
        }
    }
    if let Err(error) = fs::write(&target.path, &data) {
        return Ok(json!({"ok": false, "error": error.to_string()}));
    }
    let name = py_name(&target.path);
    push_undo(Entry {
        label: format!("edit {name}"),
        undo: Step::Write {
            path: target.rel.clone(),
            bytes: old_bytes,
        },
        redo: Step::Write {
            path: target.rel.clone(),
            bytes: Some(data.clone()),
        },
    });
    Ok(json!({"ok": true, "path": target.rel, "size": data.len()}))
}

// -- rename / delete -------------------------------------------------------

pub fn profile_file_rename(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let path = arg_str(args, 0);
    let raw_name = arg_or_empty(args, 1);
    let Some(root) = files_root(state) else {
        return Ok(json!({"ok": false, "error": "Select a profile first."}));
    };
    let Some(target) = files_target(&root, &path) else {
        return Ok(json!({"ok": false, "error": "That path is not inside the profile."}));
    };
    if target.rel.is_empty() {
        return Ok(json!({"ok": false, "error": "That path is not inside the profile."}));
    }
    if !target.path.exists() {
        return Ok(json!({"ok": false, "error": "That item no longer exists."}));
    }
    let name = raw_name.trim().to_string();
    if !valid_name(&name) {
        return Ok(json!({"ok": false, "error": "That name is not valid."}));
    }
    let parent = target.path.parent().unwrap_or(&root).to_path_buf();
    let destination = parent.join(&name);
    let same_name = py_name(&target.path).to_lowercase() == name.to_lowercase();
    if same_name {
        return Ok(json!({"ok": true, "path": target.rel}));
    }
    if destination.exists() {
        return Ok(json!({
            "ok": false,
            "error": "An item with that name already exists.",
        }));
    }
    if let Err(error) = fs::rename(&target.path, &destination) {
        return Ok(json!({"ok": false, "error": error.to_string()}));
    }
    let new_rel = relative_posix(&root, &destination).unwrap_or_else(|| name.clone());
    push_undo(Entry {
        label: format!("rename {name}"),
        undo: Step::Rename {
            from: new_rel.clone(),
            to: target.rel.clone(),
        },
        redo: Step::Rename {
            from: target.rel.clone(),
            to: new_rel.clone(),
        },
    });
    Ok(json!({"ok": true, "path": new_rel}))
}

/// Move one validated item into the launcher trash, with metadata so the
/// Files trash view can restore it. Shared with the Home card deletion.
pub(crate) fn trash_item(root: &Path, target: &Path, rel: &str) -> io::Result<PathBuf> {
    let folder = trash_dir().join(new_trash_id());
    let destination = folder.join("item");
    purge_trash();
    fs::create_dir_all(&folder)?;
    if let Err(error) = move_path(target, &destination) {
        let _ = fs::remove_dir_all(&folder);
        return Err(error);
    }
    let meta = json!({
        "path": rel,
        "name": py_name(target),
        "root": root.to_string_lossy(),
        "deleted": now_secs(),
        "is_dir": destination.is_dir(),
    });
    if let Err(error) = fs::write(
        folder.join("meta.json"),
        serde_json::to_string(&meta).unwrap_or_else(|_| "{}".into()),
    ) {
        let _ = move_path(&destination, target);
        let _ = fs::remove_dir_all(&folder);
        return Err(error);
    }
    Ok(destination)
}

pub fn profile_file_delete(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let path = arg_str(args, 0);
    let Some(root) = files_root(state) else {
        return Ok(json!({"ok": false, "error": "Select a profile first."}));
    };
    let Some(target) = files_target(&root, &path) else {
        return Ok(json!({"ok": false, "error": "That path is not inside the profile."}));
    };
    if target.rel.is_empty() {
        return Ok(json!({"ok": false, "error": "That path is not inside the profile."}));
    }
    if !target.path.exists() {
        return Ok(json!({"ok": false, "error": "That item no longer exists."}));
    }
    let destination = match trash_item(&root, &target.path, &target.rel) {
        Ok(destination) => destination,
        Err(error) => return Ok(json!({"ok": false, "error": error.to_string()})),
    };
    let item_name = py_name(&target.path);
    push_undo(Entry {
        label: format!("delete {item_name}"),
        undo: Step::Restore {
            path: target.rel.clone(),
            trash: destination.to_string_lossy().to_string(),
        },
        redo: Step::Delete {
            path: target.rel.clone(),
            trash: destination.to_string_lossy().to_string(),
        },
    });
    Ok(json!({"ok": true, "path": target.rel}))
}

// -- search ----------------------------------------------------------------

fn search_entry(root: &Path, target: &Path, is_dir: bool) -> Option<Value> {
    let rel = relative_posix(root, target)?;
    let size = if is_dir {
        0
    } else {
        fs::metadata(target).ok()?.len()
    };
    Some(json!({
        "path": rel,
        "name": py_name(target),
        "dir": is_dir,
        "kind": if is_dir { "folder" } else { file_kind(target) },
        "size": size,
    }))
}

struct SearchState {
    results: Vec<Value>,
    truncated: bool,
}

fn search_walk(
    root: &Path,
    dir: &Path,
    needle: &str,
    state: &mut SearchState,
) {
    if state.results.len() >= MAX_SEARCH_RESULTS {
        state.truncated = true;
        return;
    }
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(_) => return,
    };
    let mut dirs: Vec<(String, PathBuf)> = Vec::new();
    let mut files: Vec<(String, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let path = entry.path();
        let is_dir = entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false);
        if is_dir {
            if !name.starts_with('.') {
                dirs.push((name, path));
            }
        } else {
            files.push((name, path));
        }
    }
    dirs.sort_by(|left, right| left.0.cmp(&right.0));

    for (name, path) in &dirs {
        if name.to_lowercase().contains(needle) {
            if let Some(entry) = search_entry(root, path, true) {
                state.results.push(entry);
            }
        }
        if state.results.len() >= MAX_SEARCH_RESULTS {
            break;
        }
    }
    if state.results.len() >= MAX_SEARCH_RESULTS {
        state.truncated = true;
        return;
    }

    for (name, path) in &files {
        let mut matched = name.to_lowercase().contains(needle);
        let mut snippet = String::new();
        let size = fs::metadata(path).map(|meta| meta.len()).unwrap_or(MAX_SEARCH_FILE_BYTES + 1);
        let (_, suffix) = py_stem_suffix(name);
        if !matched && TEXT_SUFFIXES.contains(&suffix.as_str()) && size <= MAX_SEARCH_FILE_BYTES {
            let content = fs::read(path)
                .map(|bytes| decode_lossy(&bytes))
                .unwrap_or_default();
            let lower = content.to_lowercase();
            if let Some(index) = lower.find(needle) {
                matched = true;
                let safe_index = if content.is_char_boundary(index) {
                    index
                } else {
                    content.char_indices().map(|(i, _)| i).find(|i| *i >= index).unwrap_or(content.len())
                };
                let before = &content[..safe_index];
                let line_start = before.rfind('\n').map(|pos| pos + 1).unwrap_or(0);
                let after = &content[safe_index..];
                let line_end = safe_index + after.find('\n').unwrap_or(after.len());
                let line = content[line_start..line_end].trim();
                snippet = line.chars().take(160).collect();
            }
        }
        if matched {
            if let Some(mut entry) = search_entry(root, path, false) {
                if !snippet.is_empty() {
                    if let Value::Object(map) = &mut entry {
                        map.insert("snippet".into(), json!(snippet));
                    }
                }
                state.results.push(entry);
            }
        }
        if state.results.len() >= MAX_SEARCH_RESULTS {
            state.truncated = true;
            break;
        }
    }
    if state.results.len() >= MAX_SEARCH_RESULTS {
        return;
    }
    for (_, path) in &dirs {
        search_walk(root, path, needle, state);
        if state.results.len() >= MAX_SEARCH_RESULTS {
            break;
        }
    }
}

pub fn profile_files_search(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let query = arg_or_empty(args, 0);
    let path = arg_str(args, 1);
    let Some(root) = files_root(state) else {
        return Ok(json!({"ok": false, "error": "Select a profile first."}));
    };
    let needle = query.trim().to_lowercase();
    if needle.chars().count() < 2 {
        return Ok(json!({
            "ok": false,
            "error": "Type at least two characters to search.",
        }));
    }
    let Some(start) = files_target(&root, &path) else {
        return Ok(json!({"ok": false, "error": "That path is not inside the profile."}));
    };
    if !start.path.is_dir() {
        return Ok(json!({"ok": false, "error": "That folder no longer exists."}));
    }
    let mut state_search = SearchState {
        results: Vec::new(),
        truncated: false,
    };
    search_walk(&root, &start.path, &needle, &mut state_search);
    Ok(json!({
        "ok": true,
        "items": state_search.results,
        "truncated": state_search.truncated,
        "query": query.trim(),
    }))
}

// -- trash -----------------------------------------------------------------

pub fn profile_trash(state: &Arc<AppState>, _args: &[Value]) -> Result<Value, String> {
    let Some(root) = files_root(state) else {
        return Ok(json!({"ok": false, "error": "Select a profile first."}));
    };
    purge_trash();
    let trash = trash_dir();
    let mut folders: Vec<(SystemTime, PathBuf)> = fs::read_dir(&trash)
        .map(|entries| {
            entries
                .flatten()
                .map(|entry| {
                    let path = entry.path();
                    let modified = fs::metadata(&path)
                        .and_then(|meta| meta.modified())
                        .unwrap_or(UNIX_EPOCH);
                    (modified, path)
                })
                .collect()
        })
        .unwrap_or_default();
    folders.sort_by(|left, right| right.0.cmp(&left.0));
    let root_text = root.to_string_lossy().to_string();
    let mut items = Vec::new();
    for (_, folder) in folders {
        if !folder.is_dir() {
            continue;
        }
        let (Some(item), meta) = trash_entry(&folder) else {
            continue;
        };
        let deleted = match meta.get("deleted") {
            Some(Value::Number(number)) => number.as_f64().unwrap_or(0.0),
            Some(Value::Bool(flag)) => {
                if *flag { 1.0 } else { 0.0 }
            }
            _ => fs::metadata(&folder)
                .and_then(|meta| meta.modified())
                .ok()
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                .map(|duration| duration.as_secs_f64())
                .unwrap_or(0.0),
        };
        let item_name = py_name(&item);
        let name = {
            let value = meta_str(&meta, "name");
            if value.is_empty() { item_name.clone() } else { value }
        };
        let path = {
            let value = meta_str(&meta, "path");
            if value.is_empty() { item_name.clone() } else { value }
        };
        let meta_root = meta_str(&meta, "root");
        let restorable = meta_root.is_empty() || meta_root == root_text;
        let id = py_name(&folder);
        items.push(json!({
            "id": id,
            "name": name,
            "path": path,
            "is_dir": item.is_dir(),
            "deleted": deleted,
            "restorable": restorable,
        }));
    }
    Ok(json!({"ok": true, "items": items}))
}

pub fn profile_trash_restore(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let raw_id = arg_str(args, 0);
    let Some(root) = files_root(state) else {
        return Ok(json!({"ok": false, "error": "Select a profile first."}));
    };
    let trash_id = raw_id;
    let lower = trash_id.to_lowercase();
    if trash_id.is_empty()
        || !lower
            .chars()
            .all(|ch| ch.is_ascii_digit() || ('a'..='f').contains(&ch))
    {
        return Ok(json!({"ok": false, "error": "That trash item is not valid."}));
    }
    let folder = trash_dir().join(&trash_id);
    if !folder.is_dir() {
        return Ok(json!({"ok": false, "error": "That item is no longer in the trash."}));
    }
    let (item, meta) = trash_entry(&folder);
    let Some(item) = item else {
        return Ok(json!({"ok": false, "error": "That item is no longer in the trash."}));
    };
    let rel = {
        let value = meta_str(&meta, "path");
        if value.is_empty() { py_name(&item) } else { value }
    };
    let Some(mut target) = files_target(&root, &rel) else {
        return Ok(json!({"ok": false, "error": "That path is not inside the profile."}));
    };
    if target.path.exists() {
        let current_name = py_name(&target.path);
        let (stem, suffix) = py_stem_suffix(&current_name);
        let parent = target.path.parent().unwrap_or(&root).to_path_buf();
        let mut found = false;
        for index in 2..100 {
            let candidate = parent.join(format!("{stem} (restored {index}){suffix}"));
            if !candidate.exists() {
                target.path = candidate;
                found = true;
                break;
            }
        }
        if !found {
            return Ok(json!({
                "ok": false,
                "error": "Too many copies of that file already exist.",
            }));
        }
    }
    let result = (|| -> io::Result<()> {
        if let Some(parent) = target.path.parent() {
            fs::create_dir_all(parent)?;
        }
        move_path(&item, &target.path)?;
        let _ = fs::remove_dir_all(&folder);
        Ok(())
    })();
    if let Err(error) = result {
        return Ok(json!({"ok": false, "error": error.to_string()}));
    }
    let restored = relative_posix(&root, &target.path).unwrap_or_else(|| target.rel.clone());
    Ok(json!({"ok": true, "path": restored}))
}

pub fn profile_trash_empty(_state: &Arc<AppState>, _args: &[Value]) -> Result<Value, String> {
    let trash = trash_dir();
    if trash.is_dir() {
        let entries = match fs::read_dir(&trash) {
            Ok(entries) => entries,
            Err(error) => return Ok(json!({"ok": false, "error": error.to_string()})),
        };
        for entry in entries {
            let entry = match entry {
                Ok(entry) => entry,
                Err(_) => continue,
            };
            let path = entry.path();
            if path.is_dir() {
                let _ = fs::remove_dir_all(&path);
            } else {
                let _ = fs::remove_file(&path);
            }
        }
    }
    Ok(json!({"ok": true}))
}

// -- create ----------------------------------------------------------------

pub fn profile_file_mkdir(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let path = arg_str(args, 0);
    let raw_name = arg_name_or_default(args, 1, "New folder");
    let Some(root) = files_root(state) else {
        return Ok(json!({"ok": false, "error": "Select a profile first."}));
    };
    let Some(parent) = files_target(&root, &path) else {
        return Ok(json!({"ok": false, "error": "That path is not inside the profile."}));
    };
    if !parent.path.is_dir() {
        return Ok(json!({"ok": false, "error": "That folder no longer exists."}));
    }
    let name = raw_name.trim().to_string();
    if !valid_name(&name) {
        return Ok(json!({"ok": false, "error": "That name is not valid."}));
    }
    let target = parent.path.join(&name);
    if target.exists() {
        return Ok(json!({
            "ok": false,
            "error": "An item with that name already exists.",
        }));
    }
    if let Err(error) = fs::create_dir(&target) {
        return Ok(json!({"ok": false, "error": error.to_string()}));
    }
    let new_rel = relative_posix(&root, &target).unwrap_or_else(|| name.clone());
    push_undo(Entry {
        label: format!("create {name}"),
        undo: Step::Mkdir {
            path: new_rel.clone(),
            create: false,
        },
        redo: Step::Mkdir {
            path: new_rel.clone(),
            create: true,
        },
    });
    Ok(json!({"ok": true, "path": new_rel}))
}

pub fn profile_file_create(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let path = arg_str(args, 0);
    let raw_name = arg_name_or_default(args, 1, "new-file.txt");
    let Some(root) = files_root(state) else {
        return Ok(json!({"ok": false, "error": "Select a profile first."}));
    };
    let Some(parent) = files_target(&root, &path) else {
        return Ok(json!({"ok": false, "error": "That path is not inside the profile."}));
    };
    if !parent.path.is_dir() {
        return Ok(json!({"ok": false, "error": "That folder no longer exists."}));
    }
    let name = raw_name.trim().to_string();
    if !valid_name(&name) {
        return Ok(json!({"ok": false, "error": "That name is not valid."}));
    }
    let target = parent.path.join(&name);
    if file_kind_name(&name) != "text" {
        return Ok(json!({
            "ok": false,
            "error": "Only text files can be created here.",
        }));
    }
    if target.exists() {
        return Ok(json!({
            "ok": false,
            "error": "An item with that name already exists.",
        }));
    }
    if let Some(dir) = target.parent() {
        if let Err(error) = fs::create_dir_all(dir) {
            return Ok(json!({"ok": false, "error": error.to_string()}));
        }
    }
    if let Err(error) = fs::write(&target, b"") {
        return Ok(json!({"ok": false, "error": error.to_string()}));
    }
    let new_rel = relative_posix(&root, &target).unwrap_or_else(|| name.clone());
    push_undo(Entry {
        label: format!("create {name}"),
        undo: Step::Write {
            path: new_rel.clone(),
            bytes: None,
        },
        redo: Step::Write {
            path: new_rel.clone(),
            bytes: Some(Vec::new()),
        },
    });
    Ok(json!({"ok": true, "path": new_rel}))
}

pub fn profile_file_import(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let path = arg_str(args, 0);
    let raw_name = arg_or_empty(args, 1);
    let data_text = arg_str(args, 2);
    let Some(root) = files_root(state) else {
        return Ok(json!({"ok": false, "error": "Select a profile first."}));
    };
    let Some(parent) = files_target(&root, &path) else {
        return Ok(json!({"ok": false, "error": "That path is not inside the profile."}));
    };
    if !parent.path.is_dir() {
        return Ok(json!({"ok": false, "error": "That folder no longer exists."}));
    }
    let name = raw_name.trim().to_string();
    if !valid_name(&name) {
        return Ok(json!({"ok": false, "error": "That name is not valid."}));
    }
    let raw = match base64::engine::general_purpose::STANDARD.decode(data_text.as_bytes()) {
        Ok(bytes) => bytes,
        Err(_) => return Ok(json!({"ok": false, "error": "That file could not be read."})),
    };
    if raw.is_empty() {
        return Ok(json!({"ok": false, "error": "That file is empty."}));
    }
    if raw.len() > MAX_IMPORT_BYTES {
        return Ok(json!({
            "ok": false,
            "error": format!(
                "That file is larger than {} MB.",
                MAX_IMPORT_BYTES / (1024 * 1024)
            ),
        }));
    }
    let base = parent.path.join(&name);
    let base_name = name.clone();
    let (stem, suffix) = py_stem_suffix(&base_name);
    let mut target = base;
    let mut index = 2;
    while target.exists() {
        if index > 999 {
            return Ok(json!({
                "ok": false,
                "error": "Too many files with that name already.",
            }));
        }
        target = parent.path.join(format!("{stem} ({index}){suffix}"));
        index += 1;
    }
    let target_name = py_name(&target);
    let part = target.with_file_name(format!("{target_name}.part"));
    let write_result = (|| -> io::Result<()> {
        if let Some(dir) = target.parent() {
            fs::create_dir_all(dir)?;
        }
        fs::write(&part, &raw)?;
        fs::rename(&part, &target)
    })();
    if let Err(error) = write_result {
        let _ = fs::remove_file(&part);
        return Ok(json!({
            "ok": false,
            "error": format!("Could not write the file: {error}"),
        }));
    }
    let new_rel = relative_posix(&root, &target).unwrap_or_else(|| target_name.clone());
    push_undo(Entry {
        label: format!("add {target_name}"),
        undo: Step::Write {
            path: new_rel.clone(),
            bytes: None,
        },
        redo: Step::Write {
            path: new_rel.clone(),
            bytes: Some(raw.clone()),
        },
    });
    Ok(json!({
        "ok": true,
        "path": new_rel,
        "name": target_name,
        "size": raw.len(),
    }))
}

// -- undo ------------------------------------------------------------------

pub fn profile_file_undo(state: &Arc<AppState>, _args: &[Value]) -> Result<Value, String> {
    let Some(root) = files_root(state) else {
        return Ok(json!({"ok": false, "error": "Select a profile first."}));
    };
    let entry = with_stacks(|stacks| stacks.undo.last().cloned());
    let Some(entry) = entry else {
        return Ok(json!({"ok": false, "error": "Nothing to undo."}));
    };
    if let Err(error) = apply_step(&root, &entry.undo) {
        return Ok(json!({"ok": false, "error": apply_error_text(error)}));
    }
    let info = with_stacks(|stacks| {
        stacks.undo.pop();
        stacks.redo.push(entry.clone());
        if stacks.redo.len() > MAX_UNDO {
            let excess = stacks.redo.len() - MAX_UNDO;
            stacks.redo.drain(0..excess);
        }
        undo_info_of(stacks)
    });
    Ok(json!({
        "ok": true,
        "message": format!("Undone: {}.", entry.label),
        "undo": info,
    }))
}

pub fn profile_file_redo(state: &Arc<AppState>, _args: &[Value]) -> Result<Value, String> {
    let Some(root) = files_root(state) else {
        return Ok(json!({"ok": false, "error": "Select a profile first."}));
    };
    let entry = with_stacks(|stacks| stacks.redo.last().cloned());
    let Some(entry) = entry else {
        return Ok(json!({"ok": false, "error": "Nothing to redo."}));
    };
    if let Err(error) = apply_step(&root, &entry.redo) {
        return Ok(json!({"ok": false, "error": apply_error_text(error)}));
    }
    let info = with_stacks(|stacks| {
        stacks.redo.pop();
        stacks.undo.push(entry.clone());
        if stacks.undo.len() > MAX_UNDO {
            let excess = stacks.undo.len() - MAX_UNDO;
            stacks.undo.drain(0..excess);
        }
        undo_info_of(stacks)
    });
    Ok(json!({
        "ok": true,
        "message": format!("Redone: {}.", entry.label),
        "undo": info,
    }))
}

// -- system ----------------------------------------------------------------

pub fn profile_file_open(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let path = arg_str(args, 0);
    let Some(root) = files_root(state) else {
        return Ok(json!({"ok": false, "error": "Select a profile first."}));
    };
    let Some(target) = files_target(&root, &path) else {
        return Ok(json!({"ok": false, "error": "That path is not inside the profile."}));
    };
    if !target.path.exists() {
        return Ok(json!({"ok": false, "error": "That item no longer exists."}));
    }
    util::open_in_system(&target.path);
    Ok(json!({"ok": true, "path": target.path.to_string_lossy()}))
}

pub fn dispatch(state: &Arc<AppState>, method: &str, args: &[Value]) -> Option<Result<Value, String>> {
    match method {
        "profile_files" => Some(profile_files(state, args)),
        "profile_file_read" => Some(profile_file_read(state, args)),
        "profile_file_write" => Some(profile_file_write(state, args)),
        "profile_file_rename" => Some(profile_file_rename(state, args)),
        "profile_file_delete" => Some(profile_file_delete(state, args)),
        "profile_files_search" => Some(profile_files_search(state, args)),
        "profile_trash" => Some(profile_trash(state, args)),
        "profile_trash_restore" => Some(profile_trash_restore(state, args)),
        "profile_trash_empty" => Some(profile_trash_empty(state, args)),
        "profile_file_mkdir" => Some(profile_file_mkdir(state, args)),
        "profile_file_create" => Some(profile_file_create(state, args)),
        "profile_file_import" => Some(profile_file_import(state, args)),
        "profile_file_undo" => Some(profile_file_undo(state, args)),
        "profile_file_redo" => Some(profile_file_redo(state, args)),
        "profile_file_open" => Some(profile_file_open(state, args)),
        _ => None,
    }
}
