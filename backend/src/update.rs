//! GitHub releases check and launcher self-update
//! (port of ``nexi/update.py``).
//!
//! The updater downloads only the release executable published in the
//! official repository and verifies the SHA-256 digest GitHub returns for
//! that asset. The swap itself is done by the *downloaded* build: it is
//! started with ``--nexi-finish-update`` (or ``--nexi-apply-dir`` for the
//! installed folder build), waits for this process to exit and only then
//! replaces the files. User data in ``%APPDATA%\nexi-launcher`` is never
//! touched.

use std::ffi::OsString;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::config;
use crate::logging;
use crate::net;

pub const RELEASE_REPO: &str = "Whyiok/nexi-launcher";
pub const LATEST_RELEASE_API: &str =
    "https://api.github.com/repos/Whyiok/nexi-launcher/releases/latest";
pub const ASSET_NAME: &str = "NEXI-Portable.exe";
pub const ASSET_NAMES: [&str; 2] = ["NEXI-Portable.exe", "Nexi-Portable.exe"];
pub const DIR_ASSET_NAMES: [&str; 2] = ["NexiLauncher.zip", "NEXILauncher.zip"];
pub const EXE_NAME: &str = "NEXILauncher.exe";
pub const TAURI_EXE_NAME: &str = "nexi-launcher.exe";
/// Top-level entries of the Tauri folder build (`NexiLauncher.zip`).
const TAURI_ENTRIES: [&str; 8] = [
    TAURI_EXE_NAME,
    "WebView2Loader.dll",
    "backend",
    "nexi",
    "webui",
    "builtin_plugins",
    "assets",
    "LICENSE",
];
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;
pub const DETACHED_PROCESS: u32 = 0x0000_0008;

const PYI_ENV_VARS: [&str; 5] = [
    "_PYI_APPLICATION_HOME_DIR",
    "_PYI_PARENT_PROCESS_LEVEL",
    "_PYI_SPLASH_IPC",
    "_PYI_ARCHIVE_FILE",
    "_MEIPASS2",
];

fn launcher_exe() -> Option<PathBuf> {
    if let Ok(path) = std::env::var("NEXI_TAURI_EXE") {
        let path = PathBuf::from(path.trim());
        if path.is_file() {
            return std::fs::canonicalize(&path).ok().or(Some(path));
        }
    }
    let current = std::env::current_exe().ok()?;
    let dir = current.parent()?;
    for name in [
        EXE_NAME,
        "NEXI.exe",
        "NEXI Launcher.exe",
        "nexi-launcher.exe",
        "NexiLauncher.exe",
    ] {
        let candidate = dir.join(name);
        if candidate.is_file() {
            return std::fs::canonicalize(&candidate).ok().or(Some(candidate));
        }
    }
    Some(current)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum InstallKind {
    /// Single-file `NEXI-Portable.exe` (pywebview onefile) — or no exe found.
    Portable,
    /// pywebview folder build: `NEXILauncher.exe` next to `_internal`.
    PyFolder,
    /// Tauri folder build: `nexi-launcher.exe` with `backend`, `webui`, ...
    TauriFolder,
}

fn install_kind() -> InstallKind {
    let Some(exe) = launcher_exe() else {
        return InstallKind::Portable;
    };
    if exe
        .file_name()
        .map(|name| name.to_string_lossy().eq_ignore_ascii_case(TAURI_EXE_NAME))
        .unwrap_or(false)
    {
        return InstallKind::TauriFolder;
    }
    if exe
        .parent()
        .map(|dir| dir.join("_internal").is_dir())
        .unwrap_or(false)
    {
        return InstallKind::PyFolder;
    }
    InstallKind::Portable
}

/// True when this process runs from an installed folder build
/// (either the Tauri folder or the pywebview one with `_internal`).
pub fn is_onedir() -> bool {
    install_kind() != InstallKind::Portable
}

/// Release assets this build can install, most preferred first. A portable
/// build falls back to the folder archive when the release has no portable
/// executable: the archive is installed into the same folder and becomes the
/// folder build on the next start.
fn asset_candidates() -> Vec<&'static str> {
    let mut names = Vec::new();
    match install_kind() {
        InstallKind::Portable => names.extend(ASSET_NAMES),
        InstallKind::PyFolder | InstallKind::TauriFolder => {}
    }
    names.extend(DIR_ASSET_NAMES);
    names
}

fn find_asset(data: &Value, candidates: &[&str]) -> Option<(String, Value)> {
    let items = match data.get("assets") {
        Some(Value::Array(items)) => items,
        _ => return None,
    };
    for wanted in candidates {
        for item in items {
            let name = item.get("name").and_then(Value::as_str).unwrap_or("");
            if name.eq_ignore_ascii_case(wanted) {
                return Some((name.to_string(), item.clone()));
            }
        }
    }
    None
}

fn is_zip_asset(info: &Value) -> bool {
    let asset = text_field(info, "asset").to_lowercase();
    if asset.ends_with(".zip") {
        return true;
    }
    let url = text_field(info, "url").to_lowercase();
    let path = url.split(['?', '#']).next().unwrap_or("");
    path.ends_with(".zip")
}

fn child_env() -> Vec<(OsString, OsString)> {
    let mut env: Vec<(OsString, OsString)> = std::env::vars_os()
        .filter(|(key, _)| {
            let key = key.to_string_lossy();
            !PYI_ENV_VARS.contains(&key.as_ref())
        })
        .collect();
    env.push((
        OsString::from("PYINSTALLER_RESET_ENVIRONMENT"),
        OsString::from("1"),
    ));
    env
}

pub fn is_newer(candidate: &str, current: &str) -> bool {
    crate::extras::update_is_newer(candidate, current)
}

fn request_json(url: &str) -> Result<Value, String> {
    let text = net::http_get_string(url, 25).map_err(|error| {
        if error.contains("HTTP 404") || error.contains("status code 404") {
            "No published release was found in the repository.".to_string()
        } else if error.contains("HTTP ") {
            let code = error
                .split_whitespace()
                .find(|part| part.chars().all(|c| c.is_ascii_digit()) && !part.is_empty())
                .unwrap_or("?");
            format!("GitHub answered with HTTP {code}.")
        } else {
            format!("GitHub could not be reached: {error}")
        }
    })?;
    let data: Value = serde_json::from_str(&text)
        .map_err(|_| "GitHub returned an unreadable release list.".to_string())?;
    if !data.is_object() {
        return Err("GitHub returned an unexpected release list.".into());
    }
    Ok(data)
}

fn text_field(value: &Value, key: &str) -> String {
    value
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string()
}

pub fn check_latest(current: &str) -> Result<Value, String> {
    let data = request_json(LATEST_RELEASE_API)?;
    let mut tag = text_field(&data, "tag_name");
    if tag.trim().is_empty() {
        tag = text_field(&data, "name");
    }
    let version = tag
        .trim()
        .trim_start_matches(['v', 'V'])
        .trim()
        .to_string();
    if version.is_empty() {
        return Err("The latest release has no version tag.".into());
    }
    let available = is_newer(&version, current);
    let candidates = asset_candidates();
    let picked = find_asset(&data, &candidates);
    if available && picked.is_none() {
        return Err(format!(
            "The latest release does not include a launcher build ({}).",
            candidates.join(", ")
        ));
    }
    let mut asset_name = String::new();
    let mut url = String::new();
    let mut size: u64 = 0;
    let mut digest = String::new();
    if let Some((name, asset)) = &picked {
        asset_name = name.clone();
        url = text_field(asset, "browser_download_url");
        size = asset.get("size").and_then(Value::as_u64).unwrap_or(0);
        digest = text_field(asset, "digest");
        if url.is_empty() {
            return Err("The update asset has no download address.".into());
        }
    }
    let mut notes = text_field(&data, "body").trim().to_string();
    if notes.chars().count() > 4000 {
        notes = notes.chars().take(3997).collect::<String>() + "…";
    }
    Ok(json!({
        "current": current,
        "latest": version,
        "available": available,
        "asset": asset_name,
        "url": url,
        "size": size,
        "digest": digest,
        "notes": notes,
        "published": text_field(&data, "published_at"),
    }))
}

fn sha256_file(path: &Path) -> Result<String, String> {
    let mut file = fs::File::open(path).map_err(|error| error.to_string())?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 1024 * 1024];
    loop {
        let read = file.read(&mut buffer).map_err(|error| error.to_string())?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

/// Refuse an update that has no usable SHA-256 from the release.
pub fn verify_asset(path: &Path, digest: &str) -> Result<(), String> {
    let mut expected = digest.trim().to_lowercase();
    if let Some(rest) = expected.strip_prefix("sha256:") {
        expected = rest.to_string();
    }
    let valid = expected.len() == 64 && expected.chars().all(|c| c.is_ascii_hexdigit());
    if !valid {
        let _ = fs::remove_file(path);
        return Err("The release does not publish a SHA-256 checksum for the \
                    download, so it was not installed."
            .into());
    }
    let actual = sha256_file(path).unwrap_or_default();
    if actual != expected {
        let _ = fs::remove_file(path);
        return Err("The downloaded update failed the integrity check.".into());
    }
    Ok(())
}

pub fn download_update<F>(
    info: &Value,
    cancel: Option<&AtomicBool>,
    mut on_progress: F,
) -> Result<PathBuf, String>
where
    F: FnMut(u64, u64),
{
    if let Some(flag) = cancel {
        if flag.load(Ordering::SeqCst) {
            return Err("Cancelled".into());
        }
    }
    let version = info
        .get("latest")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .unwrap_or("latest")
        .to_string();
    let url = text_field(info, "url").trim().to_string();
    if url.is_empty() {
        return Err("The update has no download address.".into());
    }
    let suffix = if is_zip_asset(info) { ".zip" } else { ".exe" };
    let folder = std::env::temp_dir().join("NexiLauncherUpdate");
    fs::create_dir_all(&folder).map_err(|error| error.to_string())?;
    let target = folder.join(format!("nexi-{version}{suffix}"));
    let size = info.get("size").and_then(Value::as_u64).unwrap_or(0);
    let cached = size > 0
        && target.is_file()
        && fs::metadata(&target).map(|meta| meta.len() == size).unwrap_or(false);
    if !cached {
        net::download_file(
            &url,
            &target,
            if size > 0 { Some(size) } else { None },
            cancel,
            180,
            &mut on_progress,
        )?;
    }
    verify_asset(&target, &text_field(info, "digest"))?;
    let length = fs::metadata(&target).map(|meta| meta.len()).unwrap_or(0);
    if length < 1024 * 1024 {
        let _ = fs::remove_file(&target);
        return Err("The downloaded update is too small.".into());
    }
    logging::info(
        "update",
        &format!(
            "downloaded {} ({length} bytes)",
            target
                .file_name()
                .map(|name| name.to_string_lossy().to_string())
                .unwrap_or_default()
        ),
    );
    Ok(target)
}

fn writable(folder: &Path) -> bool {
    let probe = folder.join(format!(".nexi-update-probe-{}", std::process::id()));
    match fs::File::create(&probe).and_then(|mut file| file.write_all(b"probe")) {
        Ok(()) => {
            let _ = fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

pub fn can_replace_running_exe() -> (bool, String) {
    let Some(target) = launcher_exe() else {
        return (false, "The launcher executable was not found.".into());
    };
    if !target.is_file() {
        return (
            false,
            format!("The launcher executable was not found at {}.", target.display()),
        );
    }
    let Some(folder) = target.parent() else {
        return (false, "The launcher folder is not writable.".into());
    };
    if !writable(folder) {
        return (
            false,
            format!(
                "The launcher folder is not writable: {}. Run the installer to update instead.",
                folder.display()
            ),
        );
    }
    (true, String::new())
}

fn copy_tree(source: &Path, destination: &Path) -> std::io::Result<()> {
    if source.is_dir() {
        fs::create_dir_all(destination)?;
        for entry in fs::read_dir(source)? {
            let entry = entry?;
            copy_tree(&entry.path(), &destination.join(entry.file_name()))?;
        }
    } else {
        if let Some(parent) = destination.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::copy(source, destination)?;
    }
    Ok(())
}

fn zip_member_target(root: &Path, name: &str) -> Option<PathBuf> {
    let normalized = name.trim().replace('\\', "/");
    if normalized.is_empty() || normalized.ends_with('/') || normalized.starts_with('/') {
        return None;
    }
    let joined = crate::modpacks::zip_member_target(&root.to_string_lossy(), &normalized);
    if joined.is_empty() {
        return None;
    }
    let path = PathBuf::from(joined);
    if !path.starts_with(root) {
        return None;
    }
    Some(path)
}

fn extract_update(archive: &Path) -> Result<PathBuf, String> {
    let parent = archive.parent().unwrap_or_else(|| Path::new("."));
    let stem = archive
        .file_stem()
        .map(|value| value.to_string_lossy().to_string())
        .unwrap_or_default();
    let folder = parent.join(format!("app-{stem}"));
    if folder.exists() {
        let _ = fs::remove_dir_all(&folder);
    }
    fs::create_dir_all(&folder).map_err(|error| error.to_string())?;
    let root = fs::canonicalize(&folder).unwrap_or_else(|_| folder.clone());
    let result = (|| -> Result<(), String> {
        let file = fs::File::open(archive).map_err(|error| error.to_string())?;
        let mut bundle = zip::ZipArchive::new(file)
            .map_err(|error| format!("The downloaded update is not a valid archive: {error}"))?;
        for index in 0..bundle.len() {
            let mut info = bundle
                .by_index(index)
                .map_err(|error| format!("The downloaded update is not a valid archive: {error}"))?;
            let name = info.name().to_string();
            let Some(destination) = zip_member_target(&root, &name) else {
                if name.trim().replace('\\', "/").ends_with('/') {
                    continue;
                }
                return Err("The downloaded update contains unsafe paths.".into());
            };
            if let Some(dir) = destination.parent() {
                fs::create_dir_all(dir).map_err(|error| error.to_string())?;
            }
            let mut out = fs::File::create(&destination).map_err(|error| error.to_string())?;
            std::io::copy(&mut info, &mut out).map_err(|error| error.to_string())?;
        }
        Ok(())
    })();
    if let Err(error) = result {
        let _ = fs::remove_dir_all(&folder);
        return Err(error);
    }
    if !has_build(&root) {
        let _ = fs::remove_dir_all(&folder);
        return Err("The downloaded archive does not contain the launcher.".into());
    }
    Ok(root)
}

fn has_build(root: &Path) -> bool {
    if root.join(TAURI_EXE_NAME).is_file() {
        return true;
    }
    root.join(EXE_NAME).is_file() && root.join("_internal").is_dir()
}

fn zip_launcher(root: &Path) -> Result<PathBuf, String> {
    if root.join(TAURI_EXE_NAME).is_file() {
        return Ok(root.join(TAURI_EXE_NAME));
    }
    if root.join(EXE_NAME).is_file() {
        return Ok(root.join(EXE_NAME));
    }
    Err("The downloaded update is incomplete.".into())
}

pub fn apply_update(downloaded: &Path) -> Result<(), String> {
    let (ok, reason) = can_replace_running_exe();
    if !ok {
        return Err(reason);
    }
    let target = launcher_exe().ok_or("The launcher executable was not found.")?;
    let downloaded = fs::canonicalize(downloaded).map_err(|_| "The downloaded update is missing.")?;
    if !downloaded.is_file() {
        return Err("The downloaded update is missing.".into());
    }
    let pid = std::process::id().to_string();
    let argv: Vec<OsString> = if downloaded
        .extension()
        .map(|ext| ext.to_string_lossy().eq_ignore_ascii_case("zip"))
        .unwrap_or(false)
    {
        let exe = zip_launcher(&extract_update(&downloaded)?)?;
        vec![
            exe.into_os_string(),
            "--nexi-apply-dir".into(),
            target
                .parent()
                .map(|path| path.as_os_str().to_os_string())
                .unwrap_or_default(),
            pid.into(),
        ]
    } else {
        vec![
            downloaded.into_os_string(),
            "--nexi-finish-update".into(),
            target.into_os_string(),
            pid.into(),
        ]
    };
    let mut command = Command::new(&argv[0]);
    command.args(&argv[1..]).env_clear().envs(child_env());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NO_WINDOW | DETACHED_PROCESS);
    }
    command
        .spawn()
        .map_err(|error| format!("Could not start the updater: {error}"))?;
    logging::info("update", "replacement scheduled");
    Ok(())
}

/// Relaunch command of this launcher: the shell exe under Tauri or the
/// current executable with ``--nexi-restart <pid>``.
pub fn schedule_restart() -> Result<(), String> {
    let exe = launcher_exe().ok_or("The launcher executable was not found.")?;
    let cwd = exe.parent().map(Path::to_path_buf);
    let mut command = Command::new(&exe);
    command
        .arg("--nexi-restart")
        .arg(std::process::id().to_string())
        .env_clear()
        .envs(child_env());
    if let Some(cwd) = cwd {
        command.current_dir(cwd);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NO_WINDOW | DETACHED_PROCESS);
    }
    command
        .spawn()
        .map_err(|error| format!("Could not restart the launcher: {error}"))?;
    logging::info("restart", "helper scheduled");
    Ok(())
}

// ---------------------------------------------------------------------------
// Update / restart helper (port of update.py::finish_update and friends)
// ---------------------------------------------------------------------------

pub const HELPER_FLAG: &str = "--nexi-finish-update";
pub const DIR_HELPER_FLAG: &str = "--nexi-apply-dir";
pub const RESTART_FLAG: &str = "--nexi-restart";
const UPDATE_BACKUP_NAME: &str = ".update-backup";
const UPDATE_MARKER: &str = ".update-incomplete";

fn parse_restart_args(argv: &[String]) -> Option<u32> {
    if argv.len() != 2 || argv[0] != RESTART_FLAG {
        return None;
    }
    let pid = argv[1].parse::<i64>().ok()?;
    if pid > 0 {
        Some(pid as u32)
    } else {
        None
    }
}

fn parse_helper_args(argv: &[String]) -> Option<(String, String, u32)> {
    if argv.len() != 3 || (argv[0] != HELPER_FLAG && argv[0] != DIR_HELPER_FLAG) {
        return None;
    }
    let pid = argv[2].parse::<i64>().ok()?;
    if pid <= 0 {
        return None;
    }
    let target = argv[1].trim().to_string();
    if target.is_empty() || !Path::new(&target).is_absolute() {
        return None;
    }
    Some((argv[0].clone(), target, pid as u32))
}

fn pid_alive(pid: u32) -> bool {
    #[cfg(windows)]
    {
        #[link(name = "kernel32")]
        extern "system" {
            fn OpenProcess(access: u32, inherit: i32, pid: u32) -> isize;
            fn WaitForSingleObject(handle: isize, milliseconds: u32) -> u32;
            fn CloseHandle(handle: isize) -> i32;
        }
        const SYNCHRONIZE: u32 = 0x0010_0000;
        const WAIT_TIMEOUT: u32 = 0x102;
        let handle = unsafe { OpenProcess(SYNCHRONIZE, 0, pid) };
        if handle == 0 {
            return false;
        }
        let alive = unsafe { WaitForSingleObject(handle, 0) } == WAIT_TIMEOUT;
        unsafe { CloseHandle(handle) };
        alive
    }
    #[cfg(not(windows))]
    {
        let _ = pid;
        false
    }
}

fn wait_for_exit(pid: u32, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while pid_alive(pid) {
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    true
}

fn remove_dir_quiet(path: &Path) {
    let _ = fs::remove_dir_all(path);
}

fn copy_tree_retry(source: &Path, target: &Path, timeout: Duration) -> Result<(), String> {
    let deadline = Instant::now() + timeout;
    loop {
        match copy_tree(source, target) {
            Ok(()) => return Ok(()),
            Err(error) => {
                if Instant::now() >= deadline {
                    return Err(format!("Could not replace {}: {error}", target.display()));
                }
                std::thread::sleep(Duration::from_millis(500));
            }
        }
    }
}

fn replace_exe(target: &Path) -> Result<(), String> {
    let source = std::env::current_exe()
        .and_then(|path| fs::canonicalize(&path))
        .map_err(|error| error.to_string())?;
    let is_exe = target
        .extension()
        .map(|ext| ext.to_string_lossy().eq_ignore_ascii_case("exe"))
        .unwrap_or(false);
    if !is_exe {
        return Err("The update target is not an executable.".into());
    }
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let staged = target.with_file_name(format!(
        "{}.new",
        target
            .file_name()
            .map(|name| name.to_string_lossy().to_string())
            .unwrap_or_default()
    ));
    let deadline = Instant::now() + Duration::from_secs(120);
    loop {
        match fs::copy(&source, &staged) {
            Ok(_) => break,
            Err(_) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(500));
            }
            Err(error) => return Err(error.to_string()),
        }
    }
    loop {
        match fs::rename(&staged, target) {
            Ok(()) => return Ok(()),
            Err(error) => {
                if Instant::now() >= deadline {
                    let _ = fs::remove_file(&staged);
                    return Err(format!("Could not replace {}: {error}", target.display()));
                }
                std::thread::sleep(Duration::from_millis(500));
            }
        }
    }
}

fn rollback_dir(target: &Path, backup: &Path) -> bool {
    let mut ok = true;
    let saved_internal = backup.join("_internal");
    if saved_internal.is_dir() {
        let internal = target.join("_internal");
        remove_dir_quiet(&internal);
        if fs::rename(&saved_internal, &internal).is_err()
            && copy_tree_retry(&saved_internal, &internal, Duration::from_secs(120)).is_err()
        {
            ok = false;
            logging::error("update", "update helper: could not restore _internal");
        }
    }
    let saved_exe = backup.join(EXE_NAME);
    if saved_exe.is_file() && fs::copy(&saved_exe, target.join(EXE_NAME)).is_err() {
        ok = false;
        logging::error("update", "update helper: could not restore the executable");
    }
    if ok {
        logging::info("update", "update helper: rolled back to the previous build");
    }
    ok
}

fn path_present(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok()
}

fn move_to_backup(source: &Path, destination: &Path) -> Result<(), String> {
    if let Some(parent) = destination.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    if fs::rename(source, destination).is_ok() {
        return Ok(());
    }
    copy_tree_retry(source, destination, Duration::from_secs(120))?;
    if source.is_dir() {
        fs::remove_dir_all(source)
            .map_err(|error| format!("Could not back up {}: {error}", source.display()))?;
    }
    Ok(())
}

fn restore_saved_entry(saved: &Path, destination: &Path) -> Result<(), String> {
    if destination.is_dir() {
        let _ = fs::remove_dir_all(destination);
    } else if path_present(destination) {
        let _ = fs::remove_file(destination);
    }
    if let Some(parent) = destination.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if fs::rename(saved, destination).is_ok() {
        return Ok(());
    }
    if saved.is_dir() {
        copy_tree_retry(saved, destination, Duration::from_secs(120))
    } else {
        fs::copy(saved, destination)
            .map(|_| ())
            .map_err(|error| error.to_string())
    }
}

/// Put every entry that was moved into `backup` back into `target`.
fn restore_backup_entries(target: &Path, backup: &Path) -> bool {
    let mut ok = true;
    for name in TAURI_ENTRIES {
        let saved = backup.join(name);
        if !path_present(&saved) {
            continue;
        }
        if let Err(error) = restore_saved_entry(&saved, &target.join(name)) {
            ok = false;
            logging::error(
                "update",
                &format!("update helper: could not restore {name}: {error}"),
            );
        }
    }
    ok
}

/// Roll back an interrupted Tauri folder update: restore saved entries and
/// remove files that only exist in the new build.
fn rollback_tauri_dir(target: &Path, backup: &Path, source: &Path) -> bool {
    let mut ok = true;
    for name in TAURI_ENTRIES {
        let saved = backup.join(name);
        let destination = target.join(name);
        if path_present(&saved) {
            if let Err(error) = restore_saved_entry(&saved, &destination) {
                ok = false;
                logging::error(
                    "update",
                    &format!("update helper: could not restore {name}: {error}"),
                );
            }
        } else if path_present(&source.join(name)) {
            if destination.is_dir() {
                remove_dir_quiet(&destination);
            } else {
                let _ = fs::remove_file(&destination);
            }
        }
    }
    if ok {
        logging::info("update", "update helper: rolled back to the previous build");
    }
    ok
}

fn replace_tauri_dir(target: &Path, source: &Path) -> Result<(), String> {
    if !source.join(TAURI_EXE_NAME).is_file() {
        return Err("The downloaded update is incomplete.".into());
    }
    let target_abs = fs::canonicalize(target).unwrap_or_else(|_| target.to_path_buf());
    let source_abs = fs::canonicalize(source).unwrap_or_else(|_| source.to_path_buf());
    if source_abs == target_abs {
        return Err("The update source and target are the same folder.".into());
    }
    if target_abs.join(".git").exists() || target_abs.join("Cargo.toml").is_file() {
        return Err(
            "This launcher runs from a source checkout; run the built copy to update.".into(),
        );
    }
    fs::create_dir_all(target).map_err(|error| error.to_string())?;
    let backup = target.join(UPDATE_BACKUP_NAME);
    if backup.is_dir() {
        if backup.join(UPDATE_MARKER).is_file() {
            rollback_tauri_dir(target, &backup, source);
        }
        remove_dir_quiet(&backup);
    }
    fs::create_dir_all(&backup)
        .map_err(|error| format!("Could not back up the current build: {error}"))?;
    let _ = fs::write(backup.join(UPDATE_MARKER), "update in progress");
    for name in TAURI_ENTRIES {
        let existing = target.join(name);
        if !path_present(&existing) {
            continue;
        }
        if let Err(error) = move_to_backup(&existing, &backup.join(name)) {
            restore_backup_entries(target, &backup);
            remove_dir_quiet(&backup);
            return Err(format!("Could not back up the current build: {error}"));
        }
    }
    let install = (|| -> Result<(), String> {
        for name in TAURI_ENTRIES {
            let from = source.join(name);
            if !path_present(&from) {
                continue;
            }
            let to = target.join(name);
            if name == TAURI_EXE_NAME {
                let staged = target.join(format!("{TAURI_EXE_NAME}.new"));
                fs::copy(&from, &staged)
                    .map_err(|error| format!("Could not stage the new launcher: {error}"))?;
                let deadline = Instant::now() + Duration::from_secs(120);
                loop {
                    match fs::rename(&staged, &to) {
                        Ok(()) => break,
                        Err(error) => {
                            if Instant::now() >= deadline {
                                let _ = fs::remove_file(&staged);
                                return Err(format!("Could not replace {}: {error}", to.display()));
                            }
                            std::thread::sleep(Duration::from_millis(500));
                        }
                    }
                }
            } else {
                copy_tree_retry(&from, &to, Duration::from_secs(180))?;
            }
        }
        Ok(())
    })();
    if let Err(error) = install {
        if rollback_tauri_dir(target, &backup, source) {
            remove_dir_quiet(&backup);
        }
        return Err(error);
    }
    remove_dir_quiet(&backup);
    Ok(())
}

fn replace_dir(target: &Path) -> Result<(), String> {
    let source = std::env::current_exe()
        .and_then(|path| fs::canonicalize(&path))
        .map_err(|error| error.to_string())?
        .parent()
        .map(Path::to_path_buf)
        .ok_or_else(|| "The downloaded update is incomplete.".to_string())?;
    if !has_build(&source) {
        return Err("The downloaded update is incomplete.".into());
    }
    if source.join(TAURI_EXE_NAME).is_file() {
        return replace_tauri_dir(target, &source);
    }
    let target_abs = fs::canonicalize(target).unwrap_or_else(|_| target.to_path_buf());
    if source == target_abs {
        return Err("The update source and target are the same folder.".into());
    }
    fs::create_dir_all(target).map_err(|error| error.to_string())?;
    let backup = target.join(UPDATE_BACKUP_NAME);
    if backup.is_dir() {
        if backup.join(UPDATE_MARKER).is_file() {
            rollback_dir(target, &backup);
        }
        remove_dir_quiet(&backup);
    }
    let staged_exe = target.join(format!("{EXE_NAME}.new"));
    if let Err(error) = fs::copy(source.join(EXE_NAME), &staged_exe) {
        let _ = fs::remove_file(&staged_exe);
        return Err(format!("Could not stage the new launcher: {error}"));
    }
    let mut saved = false;
    let target_internal = target.join("_internal");
    if target_internal.is_dir() {
        let _ = fs::create_dir_all(&backup);
        let _ = fs::write(backup.join(UPDATE_MARKER), "update in progress");
        if fs::rename(&target_internal, backup.join("_internal")).is_ok() {
            saved = true;
        } else if copy_tree_retry(
            &target_internal,
            &backup.join("_internal"),
            Duration::from_secs(60),
        )
        .is_ok()
        {
            remove_dir_quiet(&target_internal);
            saved = true;
        } else {
            let _ = fs::remove_file(&staged_exe);
            remove_dir_quiet(&backup);
            return Err("Could not back up the current build.".into());
        }
        let _ = fs::rename(target.join(EXE_NAME), backup.join(EXE_NAME));
    }
    let install = (|| -> Result<(), String> {
        copy_tree_retry(
            &source.join("_internal"),
            &target.join("_internal"),
            Duration::from_secs(180),
        )?;
        fs::rename(&staged_exe, target.join(EXE_NAME)).map_err(|error| error.to_string())?;
        Ok(())
    })();
    if let Err(error) = install {
        let _ = fs::remove_file(&staged_exe);
        if saved && rollback_dir(target, &backup) {
            remove_dir_quiet(&backup);
        }
        return Err(error);
    }
    if saved {
        remove_dir_quiet(&backup);
    }
    Ok(())
}

fn spawn_detached(exe: &Path, args: &[&str]) -> std::io::Result<()> {
    let mut command = Command::new(exe);
    command.args(args).env_clear().envs(child_env());
    if let Some(parent) = exe.parent() {
        command.current_dir(parent);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(DETACHED_PROCESS);
    }
    command.spawn().map(|_| ())
}

fn start_installed(mode: &str, target: &Path) {
    let exe = if mode == HELPER_FLAG {
        target.to_path_buf()
    } else if target.join(TAURI_EXE_NAME).is_file() {
        target.join(TAURI_EXE_NAME)
    } else {
        target.join(EXE_NAME)
    };
    for attempt in 0..3 {
        match spawn_detached(&exe, &[]) {
            Ok(()) => return,
            Err(_) if attempt < 2 => std::thread::sleep(Duration::from_secs(1)),
            Err(error) => {
                logging::error(
                    "update",
                    &format!("update helper: could not restart {}: {error}", exe.display()),
                );
                return;
            }
        }
    }
}

fn restart_helper(pid: u32) {
    if !wait_for_exit(pid, Duration::from_secs(180)) {
        logging::warn("update", "restart helper: the old launcher is still running");
        return;
    }
    let Some(exe) = launcher_exe() else {
        logging::error("update", "restart helper: launcher executable not found");
        return;
    };
    for attempt in 0..3 {
        match spawn_detached(&exe, &[]) {
            Ok(()) => {
                logging::info("update", "restart helper: launcher started");
                return;
            }
            Err(_) if attempt < 2 => std::thread::sleep(Duration::from_secs(1)),
            Err(error) => {
                logging::error(
                    "update",
                    &format!("restart helper: could not start the launcher: {error}"),
                );
                return;
            }
        }
    }
}

/// Handle a helper invocation; returns true when nothing else should run.
pub fn finish_update(argv: &[String]) -> bool {
    if let Some(pid) = parse_restart_args(argv) {
        logging::info("update", "restart helper: waiting for the old launcher to exit");
        restart_helper(pid);
        return true;
    }
    let Some((mode, target, pid)) = parse_helper_args(argv) else {
        return false;
    };
    logging::info("update", "update helper: waiting for the old launcher to exit");
    if !wait_for_exit(pid, Duration::from_secs(180)) {
        logging::warn("update", "update helper: the old launcher is still running");
        return true;
    }
    let destination = PathBuf::from(&target);
    let result = if mode == HELPER_FLAG {
        replace_exe(&destination)
    } else {
        replace_dir(&destination)
    };
    match result {
        Ok(()) => logging::info("update", &format!("update helper: installed {target}")),
        Err(error) => logging::error(
            "update",
            &format!("update helper: could not install the update: {error}"),
        ),
    }
    start_installed(&mode, &destination);
    true
}

/// Small helper used by the update screen: wait loop duration constant kept
/// here so the status text and the timeout agree.
pub const UPDATE_TIMEOUT: Duration = Duration::from_secs(180);
#[allow(dead_code)]
fn _keep_instant(_: Instant) {}
#[allow(dead_code)]
fn _version() -> &'static str {
    config::VERSION
}
