//! Loader installation endpoint (port of ``LoadersApi`` in
//! ``nexi/api/loaders.py``), together with the filesystem/network parts it
//! needs from ``nexi/vanilla.py``, ``nexi/java_runtime.py`` and
//! ``nexi/loaders.py``.

use std::collections::{BTreeSet, VecDeque};
use std::fs;
use std::io::{BufRead, BufReader, Read};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rayon::prelude::*;
use serde_json::{json, Value};

use super::{arg, arg_str, busy_event, cancel_begin, cancel_finish, log_line, progress, status, emit};
use crate::config;
use crate::state::AppState;
use crate::util;

const VERSION_MANIFEST_URLS: [&str; 2] = [
    "https://piston-meta.mojang.com/mc/game/version_manifest_v2.json",
    "https://launchermeta.mojang.com/mc/game/version_manifest_v2.json",
];

const ASSET_OBJECTS_BASE: &str = "https://resources.download.minecraft.net";
const MAX_BUILDS: usize = 20;

const FABRIC_META: &str = "https://meta.fabricmc.net/v2";
const QUILT_META: &str = "https://meta.quiltmc.org/v3";

const JAVA_RUNTIME_MANIFEST_URLS: [&str; 2] = [
    "https://launchermeta.mojang.com/v1/products/java-runtime/2ec0cc96c44e5a76b9c8b7c39df7210883d12871/all.json",
    "https://piston-meta.mojang.com/v1/products/java-runtime/2ec0cc96c44e5a76b9c8b7c39df7210883d12871/all.json",
];
const FALLBACK_RUNTIME_COMPONENT: &str = "jre-legacy";

const TRANSIENT_MARKERS: [&str; 8] = [
    "sockettimeoutexception",
    "connect timed out",
    "connection timed out",
    "read timed out",
    "unknownhostexception",
    "connection reset",
    "sslhandshakeexception",
    "failed to download",
];

#[derive(Debug)]
pub(crate) enum Failure {
    Cancelled,
    Error(String),
    Installer { code: i32, transient: bool },
}

impl Failure {
    pub(crate) fn message(&self) -> String {
        match self {
            Failure::Cancelled => "Cancelled".to_string(),
            Failure::Error(text) => text.clone(),
            Failure::Installer { code, .. } => format!("installer exited with code {code}"),
        }
    }
}

type Res<T> = Result<T, Failure>;

fn cancelled() -> Failure {
    Failure::Cancelled
}

fn check_cancel(cancel: Option<&AtomicBool>) -> Res<()> {
    match cancel {
        Some(flag) if flag.load(Ordering::SeqCst) => Err(cancelled()),
        _ => Ok(()),
    }
}

fn mc_root() -> PathBuf {
    config::minecraft_dir()
}

fn log(state: &Arc<AppState>, text: &str) {
    log_line(state, "loaders", text);
}

fn loader_label(key: &str) -> Option<&'static str> {
    match key {
        "fabric" => Some("Fabric"),
        "quilt" => Some("Quilt"),
        "forge" => Some("Forge"),
        "neoforge" => Some("NeoForge"),
        _ => None,
    }
}

// -- downloads --------------------------------------------------------------

fn download_once(
    url: &str,
    target: &Path,
    size: Option<u64>,
    cancel: Option<&AtomicBool>,
    timeout_secs: u64,
    state: Option<&Arc<AppState>>,
) -> Result<(), String> {
    let result = crate::net::download_file(
        url,
        target,
        size,
        cancel,
        timeout_secs,
        |done, total| {
            if let Some(app) = state {
                progress(app, done, total);
            }
        },
    );
    result.map(|_| ())
}

fn download_with_retry(
    url: &str,
    target: &Path,
    size: Option<u64>,
    cancel: Option<&AtomicBool>,
    timeout_secs: u64,
    state: Option<&Arc<AppState>>,
) -> Res<()> {
    check_cancel(cancel)?;
    if let Some(expected) = size {
        if expected > 0 {
            if let Ok(meta) = fs::metadata(target) {
                if meta.len() == expected {
                    return Ok(());
                }
            }
        }
    }
    let mut last_error: Option<String> = None;
    for attempt in 0..3 {
        check_cancel(cancel)?;
        match download_once(url, target, size, cancel, timeout_secs, state) {
            Ok(()) => return Ok(()),
            Err(error) => {
                if error == "Cancelled" {
                    return Err(cancelled());
                }
                last_error = Some(error);
                if attempt < 2 {
                    std::thread::sleep(Duration::from_millis(500 * (attempt as u64 + 1)));
                    check_cancel(cancel)?;
                }
            }
        }
    }
    Err(Failure::Error(last_error.unwrap_or_else(|| {
        format!("Could not download {url}")
    })))
}

type DownloadJob = (String, PathBuf, Option<u64>);

fn download_many(
    state: &Arc<AppState>,
    jobs: &[DownloadJob],
    cancel: Option<&AtomicBool>,
) -> Res<()> {
    let total = jobs.len();
    if total == 0 {
        return Ok(());
    }
    log(state, &format!("Downloading {total} files:"));
    let done = AtomicUsize::new(0);
    let result: Result<(), String> = jobs.par_iter().try_for_each(|(url, target, size)| {
        check_cancel(cancel).map_err(|_| "Cancelled".to_string())?;
        let outcome = download_with_retry(url, target, *size, cancel, 180, None);
        match outcome {
            Ok(()) => {
                let count = done.fetch_add(1, Ordering::SeqCst) + 1;
                if count == total || count % 10 == 0 {
                    progress(state, count as u64, total as u64);
                }
                Ok(())
            }
            Err(failure) => Err(failure.message()),
        }
    });
    match result {
        Ok(()) => Ok(()),
        Err(message) if message == "Cancelled" => Err(cancelled()),
        Err(message) => Err(Failure::Error(message)),
    }
}

fn fetch_json(url: &str, timeout_secs: u64) -> Res<Value> {
    let raw = crate::net::http_get(url, timeout_secs).map_err(Failure::Error)?;
    serde_json::from_slice(&raw).map_err(|error| Failure::Error(error.to_string()))
}

fn fetch_version_manifest() -> Res<Vec<Value>> {
    let mut last_error = String::new();
    for url in VERSION_MANIFEST_URLS {
        match crate::net::http_get(url, 45) {
            Ok(raw) => match serde_json::from_slice::<Value>(&raw) {
                Ok(data) => {
                    if let Some(versions) = data.get("versions").and_then(Value::as_array) {
                        if !versions.is_empty() {
                            return Ok(versions.clone());
                        }
                    }
                }
                Err(error) => last_error = error.to_string(),
            },
            Err(error) => last_error = error,
        }
    }
    Err(Failure::Error(last_error))
}

fn manifest_entry(versions: &[Value], version_id: &str) -> Option<Value> {
    versions
        .iter()
        .find(|entry| util::str_of(entry.get("id")) == version_id)
        .cloned()
}

fn version_meta(version_id: &str) -> String {
    crate::versions::version_meta(&mc_root().to_string_lossy(), version_id)
}

fn load_version_json(version_id: &str) -> Result<String, String> {
    let mc = mc_root();
    crate::versions::load_version(&version_meta(version_id), &mc.to_string_lossy())
}

// -- vanilla install --------------------------------------------------------

fn library_jobs(data: &Value) -> Vec<DownloadJob> {
    let mc = mc_root();
    let text = serde_json::to_string(data).unwrap_or_else(|_| "{}".into());
    crate::vanilla::library_downloads(&text, &mc.to_string_lossy(), config::OS_NAME, config::ARCH)
        .into_iter()
        .map(|(url, target, size, _sha1)| (url, PathBuf::from(target), size.map(|s| s as u64)))
        .collect()
}

fn install_vanilla(
    state: &Arc<AppState>,
    version_id: &str,
    entry: &Value,
    cancel: Option<&AtomicBool>,
) -> Res<()> {
    let url = util::str_of(entry.get("url"));
    if url.is_empty() {
        return Err(Failure::Error(format!(
            "No Mojang manifest entry for Minecraft {version_id}."
        )));
    }
    log(state, &format!("Downloading version data for {version_id}…"));
    check_cancel(cancel)?;
    let raw = crate::net::http_get(&url, 45).map_err(Failure::Error)?;
    let data: Value = serde_json::from_slice(&raw)
        .map_err(|error| Failure::Error(error.to_string()))?;
    let mc = mc_root();
    let folder = mc.join("versions").join(version_id);
    fs::create_dir_all(&folder).map_err(|error| Failure::Error(error.to_string()))?;
    fs::write(folder.join(format!("{version_id}.json")), &raw)
        .map_err(|error| Failure::Error(error.to_string()))?;
    log(state, &format!("Saved versions/{version_id}/{version_id}.json"));

    let mut jobs: Vec<DownloadJob> = Vec::new();
    if let Some(client) = data.get("downloads").and_then(|d| d.get("client")) {
        let client_url = util::str_of(client.get("url"));
        if !client_url.is_empty() {
            let size = client.get("size").and_then(Value::as_u64);
            jobs.push((client_url, folder.join(format!("{version_id}.jar")), size));
        }
    }
    jobs.extend(library_jobs(&data));

    let index_info = data.get("assetIndex").cloned().unwrap_or(Value::Null);
    let index_id = {
        let id = util::str_of(index_info.get("id"));
        if id.is_empty() {
            util::str_of(data.get("assets"))
        } else {
            id
        }
    };
    let index_path = if index_id.is_empty() {
        None
    } else {
        Some(mc.join("assets").join("indexes").join(format!("{index_id}.json")))
    };
    let index_url = util::str_of(index_info.get("url"));
    if let (Some(path), false) = (index_path.as_ref(), index_url.is_empty()) {
        let size = index_info.get("size").and_then(Value::as_u64);
        download_many(state, &[(index_url, path.clone(), size)], cancel)?;
    }

    if let Some(path) = index_path.as_ref() {
        if path.is_file() {
            if let Ok(text) = fs::read_to_string(path) {
                if let Ok(index) = serde_json::from_str::<Value>(&text) {
                    let objects = index.get("objects").and_then(Value::as_object);
                    if let Some(objects) = objects {
                        for obj in objects.values() {
                            let digest = util::str_of(obj.get("hash"));
                            if digest.len() < 2 {
                                continue;
                            }
                            let prefix: String = digest.chars().take(2).collect();
                            let target = mc
                                .join("assets")
                                .join("objects")
                                .join(&prefix)
                                .join(&digest);
                            let url = format!("{ASSET_OBJECTS_BASE}/{prefix}/{digest}");
                            jobs.push((url, target, obj.get("size").and_then(Value::as_u64)));
                        }
                        if !objects.is_empty() {
                            log(state, &format!("Asset index lists {} objects", objects.len()));
                        }
                    }
                }
            }
        }
    }

    download_many(state, &jobs, cancel)?;
    log(state, &format!("Minecraft {version_id} is installed."));
    Ok(())
}

fn version_installed(version_id: &str) -> bool {
    Path::new(&version_meta(version_id)).is_file()
}

// -- Java runtime -----------------------------------------------------------

fn machine_name() -> String {
    std::env::var("PROCESSOR_ARCHITECTURE")
        .ok()
        .or_else(|| std::env::var("HOSTTYPE").ok())
        .unwrap_or_else(|| std::env::consts::ARCH.to_string())
}

fn java_platform_key() -> String {
    crate::java_runtime::java_platform_key(config::OS_NAME, config::ARCH, &machine_name())
}

fn java_runtime_manifest() -> Res<Value> {
    let mut errors = Vec::new();
    for url in JAVA_RUNTIME_MANIFEST_URLS {
        match crate::net::http_get(url, 120) {
            Ok(raw) => match serde_json::from_slice::<Value>(&raw) {
                Ok(data) => return Ok(data),
                Err(error) => errors.push(format!("{url}: {error}")),
            },
            Err(error) => errors.push(format!("{url}: {error}")),
        }
    }
    Err(Failure::Error(format!(
        "Could not read Mojang's Java runtime list ({})",
        errors.join("; ")
    )))
}

fn safe_join(root: &Path, relative: &str) -> Option<PathBuf> {
    let relative = relative.replace('\\', "/");
    let mut out = root.to_path_buf();
    for part in relative.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." || part.contains(':') {
            return None;
        }
        if Path::new(part).components().any(|c| {
            !matches!(c, Component::Normal(_))
        }) {
            return None;
        }
        out.push(part);
    }
    Some(out)
}

fn find_java_in(root: &Path) -> Option<String> {
    let mut queue = VecDeque::new();
    queue.push_back(root.to_path_buf());
    let windows = config::OS_NAME == "windows";
    let names: &[&str] = if windows { &["javaw.exe", "java.exe"] } else { &["java"] };
    let mut found: Option<String> = None;
    while let Some(dir) = queue.pop_front() {
        let Ok(entries) = fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                queue.push_back(path);
                continue;
            }
            let name = path
                .file_name()
                .and_then(|value| value.to_str())
                .unwrap_or("")
                .to_lowercase();
            let wanted = names.iter().any(|candidate| name == candidate.to_lowercase());
            if !wanted {
                continue;
            }
            if path.is_file() && crate::java_runtime::is_intact(&path.to_string_lossy(), config::OS_NAME) {
                found = Some(path.to_string_lossy().into_owned());
                // Prefer javaw.exe: it is listed first, but a plain java.exe
                // found earlier in BFS order is accepted too when no javaw
                // exists; keep scanning for javaw only.
                if name == "javaw.exe" || !windows {
                    return found;
                }
            }
        }
    }
    found
}

fn install_java_runtime(
    state: &Arc<AppState>,
    component: &str,
    cancel: Option<&AtomicBool>,
) -> Res<String> {
    let manifest = java_runtime_manifest()?;
    let platform_key = java_platform_key();
    let entries = manifest
        .get(&platform_key)
        .and_then(|value| value.get(component))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let Some(entry) = entries.last() else {
        return Err(Failure::Error(format!(
            "Mojang has no {component} build for {platform_key}"
        )));
    };
    let runtime_version = {
        let name = util::str_of(entry.get("version").and_then(|v| v.get("name")));
        if name.is_empty() {
            component.to_string()
        } else {
            name
        }
    };
    let manifest_url = util::str_of(entry.get("manifest").and_then(|v| v.get("url")));
    if manifest_url.is_empty() {
        return Err(Failure::Error(format!(
            "Mojang's {component} entry has no download URL"
        )));
    }
    log(
        state,
        &format!(
            "Downloading Java {runtime_version} ({component}). This happens once per Java version."
        ),
    );
    check_cancel(cancel)?;
    let data = fetch_json(&manifest_url, 120)?;
    let mc = mc_root();
    let root = mc.join("runtime").join(component);
    fs::create_dir_all(&root).map_err(|error| Failure::Error(error.to_string()))?;

    let mut jobs: Vec<DownloadJob> = Vec::new();
    let mut executables: Vec<PathBuf> = Vec::new();
    let mut links: Vec<(PathBuf, String)> = Vec::new();
    if let Some(files) = data.get("files").and_then(Value::as_object) {
        for (relative, info) in files {
            let kind = {
                let value = util::str_of(info.get("type"));
                if value.is_empty() {
                    "file".to_string()
                } else {
                    value
                }
            };
            let Some(target) = safe_join(&root, relative) else {
                log(state, &format!("Skipping unexpected Java path: {relative}"));
                continue;
            };
            if kind == "directory" {
                let _ = fs::create_dir_all(&target);
                continue;
            }
            if let Some(parent) = target.parent() {
                let _ = fs::create_dir_all(parent);
            }
            if kind == "link" {
                links.push((target, util::str_of(info.get("target"))));
                continue;
            }
            let raw = info.get("downloads").and_then(|d| d.get("raw"));
            let raw = match raw {
                Some(value) => value,
                None => continue,
            };
            let url = util::str_of(raw.get("url"));
            if url.is_empty() {
                continue;
            }
            let size = raw.get("size").and_then(Value::as_u64);
            jobs.push((url, target.clone(), size));
            if util::truthy(info.get("executable")) {
                executables.push(target);
            }
        }
    }

    download_many(state, &jobs, cancel)?;
    check_cancel(cancel)?;

    #[cfg(unix)]
    for (target, link) in &links {
        use std::os::unix::fs::symlink;
        let _ = fs::remove_file(target);
        let _ = symlink(link, target);
    }
    #[cfg(not(unix))]
    let _ = &links;

    #[cfg(unix)]
    for target in &executables {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = fs::metadata(target) {
            let mut perms = meta.permissions();
            perms.set_mode(0o755);
            let _ = fs::set_permissions(target, perms);
        }
    }
    #[cfg(not(unix))]
    let _ = &executables;

    if let Some(found) = find_java_in(&root) {
        return Ok(found);
    }
    Err(Failure::Error(
        "Java files were downloaded, but the runtime is incomplete (lib/jvm.cfg is missing)"
            .to_string(),
    ))
}

fn java_override(state: &Arc<AppState>) -> String {
    state.core.lock().unwrap().java_path.clone()
}

fn which_java() -> Option<String> {
    let windows = config::OS_NAME == "windows";
    crate::java_runtime::which("java", windows)
        .or_else(|| crate::java_runtime::which("javaw", windows))
}

pub(crate) fn ensure_java(
    state: &Arc<AppState>,
    version_json: &str,
    cancel: Option<&AtomicBool>,
) -> Result<String, Failure> {
    let override_path = java_override(state);
    if !override_path.is_empty() {
        return Ok(override_path);
    }
    let mc = mc_root();
    let mc_text = mc.to_string_lossy().to_string();
    let existing = crate::java_runtime::runtime_java_path(version_json, &mc_text, config::OS_NAME);
    if !existing.is_empty() {
        return Ok(existing);
    }
    let version: Value = serde_json::from_str(version_json).unwrap_or(Value::Null);
    let info = version.get("javaVersion").cloned().unwrap_or(Value::Null);
    let mut component = util::str_of(info.get("component"));
    if !component.is_empty() && mc.join("runtime").join(&component).is_dir() {
        log(
            state,
            "The Mojang Java runtime is incomplete — downloading it again.",
        );
    }
    if component.is_empty() {
        component = FALLBACK_RUNTIME_COMPONENT.to_string();
    }
    let required = info
        .get("majorVersion")
        .and_then(Value::as_i64)
        .unwrap_or(8);
    let system_major = crate::java_runtime::system_java_major(config::OS_NAME);
    if system_major == required {
        if let Some(found) = which_java() {
            return Ok(found);
        }
    }
    match install_java_runtime(state, &component, cancel) {
        Ok(path) => {
            log(state, &format!("Java {required} is ready: {path}"));
            Ok(path)
        }
        Err(Failure::Cancelled) => Err(cancelled()),
        Err(failure) => {
            if let Some(found) = which_java() {
                log(
                    state,
                    &format!(
                        "WARNING: could not download Java automatically ({}); using {found}",
                        failure.message()
                    ),
                );
                return Ok(found);
            }
            Err(Failure::Error(format!(
                "No Java runtime is available and the automatic download failed: {}. Check the connection or a VPN, then try again; you can also drop a Mojang runtime into .minecraft\\runtime or pick a Java in Settings.",
                failure.message()
            )))
        }
    }
}

// -- loaders (fabric/quilt/forge/neoforge) ---------------------------------

fn quote_segment(value: &str) -> String {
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

fn install_profile_json(
    state: &Arc<AppState>,
    url: &str,
    label: &str,
    version_id: &str,
    game_version: &str,
    cancel: Option<&AtomicBool>,
) -> Res<String> {
    log(state, &format!("Fetching {label} profile…"));
    let mut profile = fetch_json(url, 60)?;
    let mut version_id = version_id.to_string();
    if let Some(id) = profile.get("id").and_then(Value::as_str) {
        if !id.is_empty() {
            version_id = id.to_string();
        }
    }
    if let Some(map) = profile.as_object_mut() {
        map.insert("id".into(), json!(version_id));
        map.entry("inheritsFrom")
            .or_insert_with(|| json!(game_version));
        map.entry("type").or_insert_with(|| json!("release"));
    }
    let mc = mc_root();
    let folder = mc.join("versions").join(&version_id);
    fs::create_dir_all(&folder).map_err(|error| Failure::Error(error.to_string()))?;
    let text = serde_json::to_string_pretty(&profile)
        .map_err(|error| Failure::Error(error.to_string()))?;
    fs::write(folder.join(format!("{version_id}.json")), text)
        .map_err(|error| Failure::Error(error.to_string()))?;
    log(
        state,
        &format!("Wrote versions/{version_id}/{version_id}.json"),
    );

    let libraries = profile
        .get("libraries")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let total = libraries.len();
    let mut done = 0usize;
    for lib in &libraries {
        check_cancel(cancel)?;
        let name = util::str_of(lib.get("name"));
        let base_url = util::str_of(lib.get("url"));
        if name.is_empty() || base_url.is_empty() {
            continue;
        }
        let relative = crate::loaders::maven_path(&name);
        let target = mc.join("libraries").join(&relative);
        if target.is_file() {
            continue;
        }
        log(
            state,
            &format!(
                "Downloading {}…",
                target.file_name().and_then(|v| v.to_str()).unwrap_or("")
            ),
        );
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|error| Failure::Error(error.to_string()))?;
        }
        let download_url = format!(
            "{}/{}",
            base_url.trim_end_matches('/'),
            relative.replace('\\', "/")
        );
        download_with_retry(&download_url, &target, None, cancel, 180, None)?;
        done += 1;
        if total > 0 {
            progress(state, done as u64, total as u64);
        }
    }
    log(state, &format!("{label} profile ready: {version_id}"));
    Ok(version_id)
}

fn install_fabric(
    state: &Arc<AppState>,
    game_version: &str,
    loader_version: &str,
    cancel: Option<&AtomicBool>,
) -> Res<String> {
    let url = format!(
        "{FABRIC_META}/versions/loader/{}/{}/profile/json",
        quote_segment(game_version),
        quote_segment(loader_version)
    );
    install_profile_json(
        state,
        &url,
        &format!("Fabric {loader_version}"),
        &format!("fabric-loader-{loader_version}-{game_version}"),
        game_version,
        cancel,
    )
}

fn install_quilt(
    state: &Arc<AppState>,
    game_version: &str,
    loader_version: &str,
    cancel: Option<&AtomicBool>,
) -> Res<String> {
    let url = format!(
        "{QUILT_META}/versions/loader/{}/{}/profile/json",
        quote_segment(game_version),
        quote_segment(loader_version)
    );
    install_profile_json(
        state,
        &url,
        &format!("Quilt {loader_version}"),
        &format!("quilt-loader-{loader_version}-{game_version}"),
        game_version,
        cancel,
    )
}

fn temp_root(prefix: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_nanos())
        .unwrap_or(0);
    let dir = std::env::temp_dir().join(format!("{prefix}{}-{nanos}", std::process::id()));
    let _ = fs::create_dir_all(&dir);
    dir
}

fn ensure_launcher_profiles() {
    let target = mc_root().join("launcher_profiles.json");
    if target.is_file() {
        return;
    }
    let body = json!({"profiles": {}, "settings": {}, "version": 3});
    if let Ok(text) = serde_json::to_string_pretty(&body) {
        let _ = fs::write(target, text);
    }
}

fn run_installer(
    state: &Arc<AppState>,
    java: &str,
    installer: &Path,
    cancel: Option<&AtomicBool>,
) -> Res<()> {
    ensure_launcher_profiles();
    check_cancel(cancel)?;
    let mc = mc_root();
    let mut args: Vec<String> = vec![java.to_string()];
    if java.to_lowercase().contains("jre-legacy") {
        args.push("-Djavax.net.ssl.trustStoreType=WINDOWS-ROOT".into());
    }
    args.push("-Djava.awt.headless=true".into());
    args.push("-jar".into());
    args.push(installer.to_string_lossy().into_owned());
    args.push("--installClient".into());
    args.push(mc.to_string_lossy().into_owned());
    log(state, &format!("Running: {}", args.join(" ")));

    let mut command = Command::new(java);
    command
        .args(&args[1..])
        .current_dir(&mc)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let mut child = command
        .spawn()
        .map_err(|error| Failure::Error(format!("could not start the installer: {error}")))?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    // Read stdout and stderr concurrently so the installer cannot block on a
    // filled pipe.
    let stderr_handle = std::thread::spawn(move || {
        let mut text = String::new();
        if let Some(mut err) = stderr {
            let _ = err.read_to_string(&mut text);
        }
        text
    });

    let mut transient = false;
    if let Some(out) = stdout {
        let reader = BufReader::new(out);
        for line in reader.lines() {
            if let Some(flag) = cancel {
                if flag.load(Ordering::SeqCst) {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(cancelled());
                }
            }
            let Ok(raw) = line else { break };
            let text = raw.trim_end().to_string();
            if !text.is_empty() {
                if !transient {
                    let low = text.to_lowercase();
                    transient = TRANSIENT_MARKERS
                        .iter()
                        .any(|marker| low.contains(marker));
                }
                log(state, &text);
            }
        }
    }
    let err_text = stderr_handle.join().unwrap_or_default();
    if !err_text.trim().is_empty() {
        for line in err_text.lines() {
            let text = line.trim_end();
            if text.is_empty() {
                continue;
            }
            if !transient {
                let low = text.to_lowercase();
                transient = TRANSIENT_MARKERS
                    .iter()
                    .any(|marker| low.contains(marker));
            }
            log(state, text);
        }
    }
    let status = child
        .wait()
        .map_err(|error| Failure::Error(error.to_string()))?;
    let code = status.code().unwrap_or(-1);
    if code != 0 {
        return Err(Failure::Installer { code, transient });
    }
    Ok(())
}

fn run_installer_with_retries(
    state: &Arc<AppState>,
    java: &str,
    installer: &Path,
    cancel: Option<&AtomicBool>,
) -> Res<()> {
    let attempts = 3;
    for attempt in 1..=attempts {
        match run_installer(state, java, installer, cancel) {
            Ok(()) => return Ok(()),
            Err(Failure::Installer { code, transient }) => {
                if attempt == attempts || !transient {
                    return Err(Failure::Installer { code, transient });
                }
                log(
                    state,
                    "Some downloads timed out — retrying the installer; libraries already saved are reused…",
                );
                std::thread::sleep(Duration::from_secs(1));
            }
            Err(other) => return Err(other),
        }
    }
    Ok(())
}

fn installed_version_ids() -> BTreeSet<String> {
    let mc = mc_root();
    crate::versions::list_versions(&mc.to_string_lossy())
        .into_iter()
        .map(|(id, _meta)| id)
        .collect()
}

fn neoforge_runtime_missing(version_id: &str) -> Vec<String> {
    crate::loaders::neoforge_runtime_missing(
        version_id,
        &mc_root().to_string_lossy(),
        config::OS_NAME,
        config::ARCH,
    )
}

fn neoforge_runtime_installed(version_id: &str) -> bool {
    neoforge_runtime_missing(version_id).is_empty()
}

pub(crate) fn repair_neoforge_runtime(
    state: &Arc<AppState>,
    version_id: &str,
    java: &str,
    cancel: Option<&AtomicBool>,
) -> Res<bool> {
    let loader_version = crate::versions::neoforge_loader_version(version_id);
    if loader_version.is_empty() {
        return Ok(true);
    }
    if neoforge_runtime_installed(version_id) {
        return Ok(true);
    }
    let url = crate::loaders::installer_url("neoforge", "", &loader_version);
    let temp = temp_root("mc-neoforge-repair-");
    let installer = temp.join("installer.jar");
    let outcome = (|| -> Res<()> {
        log(
            state,
            &format!(
                "NeoForge {loader_version} is missing its runtime jars — running the installer again…"
            ),
        );
        download_with_retry(&url, &installer, None, cancel, 180, None)?;
        run_installer_with_retries(state, java, &installer, cancel)
    })();
    let _ = fs::remove_dir_all(&temp);
    outcome?;
    Ok(neoforge_runtime_installed(version_id))
}

fn find_loader_profile(loader_key: &str, game_version: &str, loader_version: &str) -> String {
    crate::loaders::find_loader_profile(
        loader_key,
        game_version,
        loader_version,
        &mc_root().to_string_lossy(),
        config::OS_NAME,
        config::ARCH,
    )
}

fn install_loader(
    state: &Arc<AppState>,
    loader_key: &str,
    game_version: &str,
    loader_version: &str,
    java: &str,
    cancel: Option<&AtomicBool>,
) -> Res<String> {
    if loader_key == "fabric" {
        return install_fabric(state, game_version, loader_version, cancel);
    }
    if loader_key == "quilt" {
        return install_quilt(state, game_version, loader_version, cancel);
    }
    check_cancel(cancel)?;
    let before = installed_version_ids();
    let url = crate::loaders::installer_url(loader_key, game_version, loader_version);
    log(state, &format!("Downloading {url}"));
    let temp = temp_root("mc-loader-");
    let installer = temp.join("installer.jar");
    let outcome = (|| -> Res<()> {
        let downloaded = download_with_retry(&url, &installer, None, cancel, 180, Some(state));
        if let Err(failure) = downloaded {
            if !matches!(failure, Failure::Cancelled) {
                if loader_key == "neoforge" {
                    return Err(Failure::Error(
                        "maven.neoforged.net is unreachable; check the connection or the proxy in Settings → Network.".to_string(),
                    ));
                }
                return Err(failure);
            }
            return Err(failure);
        }
        progress(state, 0, 0);
        let size = fs::metadata(&installer).map(|meta| meta.len()).unwrap_or(0);
        log(state, &format!("Installer saved ({} KB)", size / 1024));
        log(
            state,
            "Running the installer — it fetches libraries itself, so this can take a few minutes…",
        );
        run_installer_with_retries(state, java, &installer, cancel)
    })();
    let _ = fs::remove_dir_all(&temp);
    outcome?;

    let after = installed_version_ids();
    let new_ids: Vec<String> = after.difference(&before).cloned().collect();
    let mut profile = String::new();
    for vid in &new_ids {
        let low = vid.to_lowercase();
        if loader_key == "neoforge" {
            if low.contains("neoforge") {
                profile = vid.clone();
                break;
            }
        } else if low.contains(loader_key) && !low.contains("neoforge") {
            profile = vid.clone();
            break;
        }
    }
    if profile.is_empty() && !new_ids.is_empty() {
        profile = new_ids[0].clone();
    }
    if profile.is_empty() {
        profile = find_loader_profile(loader_key, game_version, loader_version);
    }
    if !profile.is_empty()
        && loader_key == "neoforge"
        && !neoforge_runtime_installed(&profile)
    {
        if !repair_neoforge_runtime(state, &profile, java, cancel)? {
            return Err(Failure::Error(
                "NeoForge installed its profile but the universal/client jars are missing. Check the network and try again.".to_string(),
            ));
        }
    }
    Ok(profile)
}

pub(crate) fn console_java_for(state: &Arc<AppState>, version_id: &str) -> String {
    let meta = version_meta(version_id);
    if !Path::new(&meta).is_file() {
        return "java".to_string();
    }
    let Ok(version_json) = load_version_json(version_id) else {
        return "java".to_string();
    };
    let override_path = java_override(state);
    let mc = mc_root();
    let exe = crate::java_runtime::java_executable(
        &version_json,
        &mc.to_string_lossy(),
        &override_path,
        config::OS_NAME,
    );
    crate::loaders::console_java(&exe)
}

pub(crate) fn failure_to_text(failure: Failure) -> String {
    failure.message()
}

/// Shared by ``content.rs`` (modpack import): make sure the base Minecraft
/// version is installed, logging into ``screen``.
pub(crate) fn content_prepare_base(
    state: &Arc<AppState>,
    base: &str,
    screen: &str,
    cancel: Option<&AtomicBool>,
) -> Result<(), String> {
    if version_installed(base) {
        return Ok(());
    }
    let versions = fetch_version_manifest().map_err(failure_to_text)?;
    let Some(entry) = manifest_entry(&versions, base) else {
        return Err(format!(
            "Minecraft {base} is not installed and is not in Mojang's version list"
        ));
    };
    log_line(
        state,
        screen,
        &format!("Downloading Minecraft {base} from Mojang…"),
    );
    install_vanilla(state, base, &entry, cancel).map_err(failure_to_text)?;
    log_line(state, screen, "Minecraft files are ready.");
    Ok(())
}

/// ``ensure_java(load_version(version_meta(base)), …)`` for modpack import.
pub(crate) fn content_ensure_java(
    state: &Arc<AppState>,
    base: &str,
    cancel: Option<&AtomicBool>,
) -> Result<(), String> {
    let text = load_version_json(base)?;
    ensure_java(state, &text, cancel)
        .map(|_| ())
        .map_err(failure_to_text)
}

/// Install Fabric/Quilt/Forge/NeoForge for ``game_version``; returns the
/// resulting profile id.
pub(crate) fn content_install_loader(
    state: &Arc<AppState>,
    loader_key: &str,
    game_version: &str,
    loader_version: &str,
    screen: &str,
    cancel: Option<&AtomicBool>,
) -> Result<String, String> {
    let java = console_java_for(state, game_version);
    log_line(state, screen, &format!("Java: {java}"));
    install_loader(
        state,
        loader_key,
        game_version,
        loader_version,
        &java,
        cancel,
    )
    .map_err(failure_to_text)
}

fn instance_base_version(instance: &Value) -> String {
    let version_id = util::str_of(instance.get("version"));
    let meta = version_meta(&version_id);
    crate::versions::game_version_of(&meta)
}

// -- endpoint ---------------------------------------------------------------

pub fn loader_install(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let instance = {
        let core = state.core.lock().unwrap();
        core.active_instance_index()
            .map(|index| core.instances[index].clone())
    };
    let Some(mut instance) = instance else {
        return Ok(json!({"ok": false, "error": "Select a profile first."}));
    };
    let loader_key = util::str_of(arg(args, 0));
    let loader_version = arg_str(args, 1);
    let Some(label) = loader_label(&loader_key) else {
        return Ok(json!({"ok": false, "error": "Pick a loader first."}));
    };
    let base = instance_base_version(&instance);
    if base.is_empty() {
        return Ok(json!({
            "ok": false,
            "error": "This profile has no base Minecraft version."
        }));
    }

    let cancel = cancel_begin(state, "loaders");
    busy_event(state, "loaders", true);
    status(
        state,
        "loaders",
        &format!("Installing {label} {loader_version} for {base}…"),
        false,
    );
    let log = |text: &str| log_line(state, "loaders", text);

    let result: Res<Value> = (|| {
        if !version_installed(&base) {
            let versions = fetch_version_manifest()?;
            let Some(entry) = manifest_entry(&versions, &base) else {
                return Err(Failure::Error(format!(
                    "Minecraft {base} is not installed and Mojang's list has no entry for it"
                )));
            };
            log(&format!("Downloading Minecraft {base} from Mojang…"));
            status(
                state,
                "loaders",
                &format!("Downloading Minecraft {base}…"),
                false,
            );
            install_vanilla(state, &base, &entry, Some(cancel.as_ref()))?;
            log("Minecraft files are ready.");
        }
        if let Ok(version_json) = load_version_json(&base) {
            match ensure_java(state, &version_json, Some(cancel.as_ref())) {
                Ok(_) => {}
                Err(Failure::Cancelled) => return Err(cancelled()),
                Err(failure) => log(&format!(
                    "WARNING: Java could not be prepared automatically: {}",
                    failure.message()
                )),
            }
        }
        let java = console_java_for(state, &base);
        log(&format!("Java: {java}"));
        let profile = install_loader(
            state,
            &loader_key,
            &base,
            &loader_version,
            &java,
            Some(cancel.as_ref()),
        )?;
        if profile.is_empty() {
            return Err(Failure::Error(
                "installer finished, but no new profile appeared".to_string(),
            ));
        }
        let root = PathBuf::from(util::str_of(instance.get("_root")));
        let slug = util::str_of(instance.get("_slug"));
        if let Some(map) = instance.as_object_mut() {
            map.insert("version".into(), json!(profile));
        }
        crate::state::write_instance(&root, &instance);
        {
            let mut core = state.core.lock().unwrap();
            core.refresh_instances(Some(slug.clone()));
            let _ = core.save();
        }
        let message = format!(
            "Installed {label} {loader_version} — this profile now runs \"{profile}\""
        );
        status(state, "loaders", &message, false);
        let mut payload = serde_json::Map::new();
        payload.insert("select".into(), json!(slug));
        emit(state, "refresh", payload);
        log(&message);
        Ok(json!({
            "ok": true,
            "message": message,
            "state": crate::api::profiles::state(state),
        }))
    })();

    cancel_finish(state);
    busy_event(state, "loaders", false);
    progress(state, 0, 0);

    match result {
        Ok(value) => Ok(value),
        Err(Failure::Cancelled) => {
            status(state, "loaders", "Cancelled.", false);
            Ok(json!({"ok": false, "cancelled": true, "error": "Cancelled"}))
        }
        Err(failure) => {
            let detail = failure.message();
            let message = format!("Install failed: {detail}");
            status(state, "loaders", &message, true);
            log(&format!("ERROR: {detail}"));
            Ok(json!({"ok": false, "error": message}))
        }
    }
}

// -- custom Java runtimes (Eclipse Temurin) ---------------------------------

const JAVA_CUSTOM_VERSIONS: [(&str, &str, &str); 5] = [
    ("8", "Java 8", "Legacy modpacks and old Minecraft versions"),
    ("11", "Java 11", "Some 1.16 – 1.17 setups"),
    ("17", "Java 17", "Minecraft 1.18 – 1.20.4"),
    ("21", "Java 21", "Minecraft 1.20.5 and newer"),
    ("25", "Java 25", "Latest LTS runtime"),
];

fn custom_java_runtime_dir() -> PathBuf {
    mc_root().join("runtime")
}

fn custom_java_folder(feature: &str) -> PathBuf {
    custom_java_runtime_dir().join(format!("temurin-{feature}"))
}

fn java_adoptium_arch() -> &'static str {
    match config::ARCH.to_lowercase().as_str() {
        "arm64" | "aarch64" => "aarch64",
        "x86" | "i686" => "x86",
        _ => "x64",
    }
}

fn java_adoptium_os() -> &'static str {
    match config::OS_NAME.to_lowercase().as_str() {
        "macos" | "darwin" => "mac",
        "linux" => "linux",
        _ => "windows",
    }
}

fn custom_java_meta(feature: &str) -> Option<Value> {
    let root = custom_java_folder(feature);
    let text = fs::read_to_string(root.join("nexi-java.json")).ok()?;
    let meta: Value = serde_json::from_str(&text).ok()?;
    let exe = find_java_in(&root)?;
    Some(json!({
        "id": feature,
        "feature": feature,
        "name": util::str_of(meta.get("name")),
        "label": util::str_of(meta.get("label")),
        "version": util::str_of(meta.get("version")),
        "path": exe,
        "installed_at": util::str_of(meta.get("installed_at")),
    }))
}

fn path_in_folder(path: &str, root: &Path) -> bool {
    if path.is_empty() {
        return false;
    }
    if config::OS_NAME == "windows" {
        let norm = |value: &str| value.replace('/', "\\").to_lowercase();
        norm(path).starts_with(&norm(&root.to_string_lossy()))
    } else {
        Path::new(path).starts_with(root)
    }
}

fn file_sha256(path: &Path) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    let mut file = fs::File::open(path).map_err(|error| error.to_string())?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let read = file.read(&mut buffer).map_err(|error| error.to_string())?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect())
}

fn extract_zip_to(archive_path: &Path, dest: &Path) -> Result<(), String> {
    let file = fs::File::open(archive_path).map_err(|error| error.to_string())?;
    let mut archive = zip::ZipArchive::new(file).map_err(|error| error.to_string())?;
    for index in 0..archive.len() {
        let mut entry = archive.by_index(index).map_err(|error| error.to_string())?;
        let Some(name) = entry.enclosed_name().map(|path| path.to_path_buf()) else {
            continue;
        };
        let target = dest.join(&name);
        if entry.is_dir() {
            fs::create_dir_all(&target).map_err(|error| error.to_string())?;
            continue;
        }
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        let mut out = fs::File::create(&target).map_err(|error| error.to_string())?;
        std::io::copy(&mut entry, &mut out).map_err(|error| error.to_string())?;
    }
    Ok(())
}

fn install_custom_java(state: &Arc<AppState>, feature: &str) -> Result<String, String> {
    let Some((_, label, _)) = JAVA_CUSTOM_VERSIONS
        .iter()
        .find(|(value, _, _)| *value == feature)
    else {
        return Err("Unknown Java version.".to_string());
    };
    if let Some(info) = custom_java_meta(feature) {
        let exe = util::str_of(info.get("path"));
        if !exe.is_empty() {
            return Ok(exe);
        }
    }
    let os = java_adoptium_os();
    let arch = java_adoptium_arch();
    let api = format!(
        "https://api.adoptium.net/v3/assets/latest/{feature}/hotspot?architecture={arch}&image_type=jre&os={os}&vendor=eclipse"
    );
    log(
        state,
        &format!("Looking up Eclipse Temurin {label} ({arch}, {os})…"),
    );
    let assets: Value = fetch_json(&api, 45)
        .map_err(|failure| format!("Could not reach Adoptium: {}", failure.message()))?;
    let asset = assets
        .as_array()
        .and_then(|list| list.first())
        .cloned()
        .ok_or_else(|| format!("Adoptium has no {label} build for {os}/{arch}."))?;
    let package = asset
        .get("binary")
        .and_then(|binary| binary.get("package"))
        .cloned()
        .unwrap_or(Value::Null);
    let url = util::str_of(package.get("link"));
    if url.is_empty() {
        return Err("Adoptium did not return a download link.".to_string());
    }
    let file_name = {
        let name = util::str_of(package.get("name"));
        if name.is_empty() {
            format!("temurin-{feature}.zip")
        } else {
            name
        }
    };
    let size = package.get("size").and_then(Value::as_u64);
    let checksum = util::str_of(package.get("checksum")).to_lowercase();
    let release = {
        let name = util::str_of(asset.get("release_name"));
        if name.is_empty() {
            format!("Temurin {feature}")
        } else {
            name
        }
    };
    let downloads = custom_java_runtime_dir().join(".downloads");
    fs::create_dir_all(&downloads).map_err(|error| error.to_string())?;
    let archive_path = downloads.join(&file_name);
    log(
        state,
        &format!(
            "Downloading {release} ({:.1} MB)…",
            size.unwrap_or(0) as f64 / (1024.0 * 1024.0)
        ),
    );
    let mut last_error = String::new();
    let mut downloaded = false;
    for attempt in 0..3 {
        match download_once(&url, &archive_path, size, None, 900, Some(state)) {
            Ok(()) => {
                downloaded = true;
                break;
            }
            Err(error) => {
                last_error = error;
                if attempt < 2 {
                    std::thread::sleep(Duration::from_millis(500 * (attempt as u64 + 1)));
                }
            }
        }
    }
    if !downloaded {
        return Err(format!("Download failed: {last_error}"));
    }
    if !checksum.is_empty() {
        let actual = file_sha256(&archive_path)?;
        if !actual.eq_ignore_ascii_case(&checksum) {
            let _ = fs::remove_file(&archive_path);
            return Err("Downloaded Java archive failed its checksum check.".to_string());
        }
    }
    let tmp = custom_java_runtime_dir().join(format!(".temurin-{feature}-tmp"));
    if tmp.exists() {
        let _ = fs::remove_dir_all(&tmp);
    }
    fs::create_dir_all(&tmp).map_err(|error| error.to_string())?;
    log(state, &format!("Extracting {release}…"));
    let extract_result = if file_name.to_lowercase().ends_with(".zip") {
        extract_zip_to(&archive_path, &tmp)
    } else {
        Err("Automatic extraction is only supported for .zip Java archives.".to_string())
    };
    let _ = fs::remove_file(&archive_path);
    if let Err(error) = extract_result {
        let _ = fs::remove_dir_all(&tmp);
        return Err(format!("Could not extract Java: {error}"));
    }
    if find_java_in(&tmp).is_none() {
        let _ = fs::remove_dir_all(&tmp);
        return Err("Java files were downloaded, but the runtime is incomplete (lib/jvm.cfg is missing).".to_string());
    }
    let root = custom_java_folder(feature);
    if root.exists() {
        let _ = fs::remove_dir_all(&root);
    }
    if let Some(parent) = root.parent() {
        let _ = fs::create_dir_all(parent);
    }
    fs::rename(&tmp, &root).map_err(|error| {
        let _ = fs::remove_dir_all(&tmp);
        format!("Could not move Java into place: {error}")
    })?;
    let Some(exe) = find_java_in(&root) else {
        return Err("Java runtime is incomplete after extraction.".to_string());
    };
    let meta = json!({
        "name": format!("Temurin {label}"),
        "label": label,
        "version": release,
        "feature": feature,
        "path": exe,
        "installed_at": chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string(),
    });
    let _ = fs::write(
        root.join("nexi-java.json"),
        serde_json::to_string_pretty(&meta).unwrap_or_default(),
    );
    Ok(exe)
}

fn java_custom_list(state: &Arc<AppState>) -> Result<Value, String> {
    let active = state.core.lock().unwrap().java_path.clone();
    let mut installed = Vec::new();
    let mut available = Vec::new();
    for (feature, label, note) in JAVA_CUSTOM_VERSIONS {
        let root = custom_java_folder(feature);
        let info = custom_java_meta(feature);
        let is_installed = info.is_some();
        let is_active = path_in_folder(&active, &root);
        if let Some(mut item) = info {
            item["active"] = json!(is_active);
            installed.push(item);
        }
        available.push(json!({
            "feature": feature,
            "label": label,
            "note": note,
            "installed": is_installed,
            "active": is_active,
        }));
    }
    Ok(json!({
        "ok": true,
        "available": available,
        "installed": installed,
        "active_java": active,
        "runtime_dir": custom_java_runtime_dir().to_string_lossy(),
    }))
}

fn java_custom_install(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let feature = arg_str(args, 0).trim().to_string();
    if !JAVA_CUSTOM_VERSIONS
        .iter()
        .any(|(value, _, _)| *value == feature)
    {
        return Ok(json!({"ok": false, "error": "Unknown Java version."}));
    }
    let _cancel = cancel_begin(state, "java");
    busy_event(state, "java", true);
    status(state, "java", &format!("Downloading Java {feature}…"), false);
    let result = install_custom_java(state, &feature);
    cancel_finish(state);
    busy_event(state, "java", false);
    match result {
        Ok(exe) => {
            {
                let mut core = state.core.lock().unwrap();
                core.java_path = exe.clone();
                core.save();
            }
            let message = format!("Java {feature} downloaded and selected.");
            log(state, &format!("Java {feature} is ready: {exe}"));
            status(state, "java", &message, false);
            Ok(json!({
                "ok": true,
                "path": exe,
                "message": message,
                "state": super::profiles::state(state),
            }))
        }
        Err(error) => {
            status(state, "java", &format!("Java download failed: {error}"), true);
            Ok(json!({
                "ok": false,
                "error": error,
                "state": super::profiles::state(state),
            }))
        }
    }
}

fn java_custom_remove(state: &Arc<AppState>, args: &[Value]) -> Result<Value, String> {
    let feature = arg_str(args, 0).trim().to_string();
    if !JAVA_CUSTOM_VERSIONS
        .iter()
        .any(|(value, _, _)| *value == feature)
    {
        return Ok(json!({"ok": false, "error": "Unknown Java version."}));
    }
    let root = custom_java_folder(&feature);
    if root.exists() {
        if let Err(error) = fs::remove_dir_all(&root) {
            return Ok(json!({
                "ok": false,
                "error": format!("Could not remove Java {feature}: {error}"),
            }));
        }
    }
    {
        let mut core = state.core.lock().unwrap();
        if path_in_folder(&core.java_path, &root) {
            core.java_path.clear();
            core.save();
        }
    }
    Ok(json!({
        "ok": true,
        "message": format!("Java {feature} removed."),
        "state": super::profiles::state(state),
    }))
}

pub fn dispatch(
    state: &Arc<AppState>,
    method: &str,
    args: &[Value],
) -> Option<Result<Value, String>> {
    match method {
        "loader_install" => Some(loader_install(state, args)),
        "java_custom_list" => Some(java_custom_list(state)),
        "java_custom_install" => Some(java_custom_install(state, args)),
        "java_custom_remove" => Some(java_custom_remove(state, args)),
        _ => None,
    }
}

// Keep the compiler from warning about unused constants/helpers kept for
// parity with the Python module.
#[allow(dead_code)]
fn _unused() {
    let _ = MAX_BUILDS;
}
