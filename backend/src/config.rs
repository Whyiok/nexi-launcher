//! Paths, directories and constants shared by every backend module.
//!
//! Mirrors ``nexi/config.py``: the data folder is ``%APPDATA%\nexi-launcher``
//! unless the build is portable (``portable.txt`` next to the exe or
//! ``NEXI_PORTABLE=1``), in which case data lives in ``<exe dir>\data``.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

pub const APP_NAME: &str = "NEXI Launcher";
pub const LEGACY_DATA_DIR_NAME: &str = "NexiLauncher";
pub const DATA_DIR_NAME: &str = "nexi-launcher";
pub const VERSION: &str = "1.4.1-beta";
pub const OS_NAME: &str = "windows";
pub const ARCH: &str = "x64";

pub const MODRINTH_API: &str = "https://api.modrinth.com/v2";
/// MCIM mirror: serves the Modrinth v2 API under `/modrinth/v2` and mirrors
/// `cdn.modrinth.com` at the site root. Used first, official API as fallback.
pub const MODRINTH_MIRROR_API: &str = "https://mod.mcimirror.top/modrinth/v2";
pub const MODRINTH_MIRROR_CDN: &str = "https://mod.mcimirror.top/";
pub const MODRINTH_CDN: &str = "https://cdn.modrinth.com/";
pub const USER_AGENT: &str = "NexiLauncher/1.1 (local launcher, no account)";
pub const LOADERS: [&str; 5] = ["any", "fabric", "forge", "neoforge", "quilt"];
pub const MAX_LOG_BACKLOG: usize = 200_000;
pub const UI_CACHE_MAX_BYTES: u64 = 6 * 1024 * 1024;
pub const BANNER_MAX_BYTES: u64 = 20 * 1024 * 1024;
pub const BANNER_VIDEO_MAX_BYTES: u64 = 50 * 1024 * 1024;

pub const NEXI_BASE_URL_DEFAULT: &str = "http://192.168.0.32:5000";
pub const NEXI_BASE_URL_LEGACY: [&str; 2] = ["http://127.0.0.1:5000", "http://localhost:5000"];

pub const RAM_MIN: i64 = 1;
pub const RAM_MAX: i64 = 16;

pub const ICON_SUFFIXES: [&str; 5] = [".png", ".jpg", ".jpeg", ".webp", ".gif"];
pub const BANNER_SUFFIXES: [&str; 6] = [".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"];
pub const BANNER_VIDEO_SUFFIXES: [&str; 2] = [".mp4", ".webm"];

/// Folder that holds the exe. The backend binary lives in ``backend/target``
/// during development; the repository root is then found via ``NEXI_ROOT`` or
/// by walking up from the exe (``webui/index.html`` marker).
pub fn app_dir() -> PathBuf {
    if let Ok(root) = std::env::var("NEXI_ROOT") {
        let path = PathBuf::from(root);
        if path.is_dir() {
            return path;
        }
    }
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(Path::to_path_buf))
        .unwrap_or_else(|| PathBuf::from("."));
    exe_dir
}

/// Repository / install root: the folder that contains ``webui`` and ``nexi``.
pub fn root_dir() -> PathBuf {
    static ROOT: OnceLock<PathBuf> = OnceLock::new();
    ROOT.get_or_init(|| {
        if let Ok(root) = std::env::var("NEXI_ROOT") {
            let path = PathBuf::from(root);
            if path.join("webui").is_dir() {
                return path;
            }
        }
        let mut dir = std::env::current_exe()
            .ok()
            .and_then(|exe| exe.parent().map(Path::to_path_buf))
            .unwrap_or_else(|| PathBuf::from("."));
        for _ in 0..8 {
            if dir.join("webui").join("index.html").is_file() {
                return dir;
            }
            if !dir.pop() {
                break;
            }
        }
        app_dir()
    })
    .clone()
}

pub fn portable_mode() -> bool {
    if let Ok(value) = std::env::var("NEXI_PORTABLE") {
        if matches!(value.to_lowercase().as_str(), "1" | "true" | "yes" | "on") {
            return true;
        }
    }
    app_dir().join("portable.txt").is_file()
}

pub fn data_dir() -> PathBuf {
    if portable_mode() {
        return app_dir().join("data");
    }
    if let Ok(base) = std::env::var("APPDATA") {
        if !base.is_empty() {
            return PathBuf::from(base).join(DATA_DIR_NAME);
        }
    }
    home_dir().join(format!(".{DATA_DIR_NAME}"))
}

pub fn home_dir() -> PathBuf {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

pub fn log_dir() -> PathBuf {
    data_dir().join("logs")
}
pub fn log_file() -> PathBuf {
    log_dir().join("launcher.log")
}
pub fn skins_dir() -> PathBuf {
    data_dir().join("skins")
}
pub fn backgrounds_dir() -> PathBuf {
    data_dir().join("backgrounds")
}
pub fn banners_dir() -> PathBuf {
    data_dir().join("banners")
}
pub fn instances_dir() -> PathBuf {
    data_dir().join("instances")
}

/// Folder whose contents are copied into every new build once, when it is
/// created (Prism-style instance template folder). Read from settings.json so
/// helpers without AppState (modpack import, shared builds) can apply it too.
pub fn instance_template_dir() -> String {
    let mut value = String::new();
    for path in [app_dir().join("settings.json"), settings_path()] {
        if let Some(serde_json::Value::Object(map)) = crate::util::read_json(&path) {
            if let Some(serde_json::Value::String(text)) = map.get("instance_template_dir") {
                value = text.trim().to_string();
            }
        }
    }
    value
}
pub fn ui_cache_file() -> PathBuf {
    data_dir().join("ui_cache.json")
}
pub fn settings_path() -> PathBuf {
    data_dir().join("settings.json")
}
pub fn accounts_path() -> PathBuf {
    data_dir().join("accounts.json")
}

/// The shared Minecraft folder (``%APPDATA%\.minecraft``).
pub fn minecraft_dir() -> PathBuf {
    if let Ok(base) = std::env::var("APPDATA") {
        if !base.is_empty() {
            return PathBuf::from(base).join(".minecraft");
        }
    }
    home_dir().join(".minecraft")
}

pub fn webui_dir() -> PathBuf {
    root_dir().join("webui")
}

/// The built-in plugins ship inside the backend executable as one archive
/// (``nexi/builtin_plugins.zip``, shared with the Python build).
const BUILTIN_PLUGINS_ZIP: &[u8] = include_bytes!("../../nexi/builtin_plugins.zip");
const BUILTIN_MAX_ENTRIES: usize = 2000;
const BUILTIN_MAX_FILE: u64 = 32 * 1024 * 1024;
const BUILTIN_MAX_TOTAL: u64 = 128 * 1024 * 1024;

fn extract_builtin_plugins() -> Result<PathBuf, String> {
    use sha2::{Digest, Sha256};
    use std::io::{Cursor, Read};
    use std::time::{SystemTime, UNIX_EPOCH};

    let digest = Sha256::digest(BUILTIN_PLUGINS_ZIP);
    let tag: String = digest.iter().take(8).map(|byte| format!("{byte:02x}")).collect();
    let root = data_dir().join("builtin-plugins");
    let target = root.join(&tag);
    if target.join(".complete").is_file() {
        return Ok(target);
    }
    std::fs::create_dir_all(&root).map_err(|error| error.to_string())?;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_nanos())
        .unwrap_or(0);
    let staging = root.join(format!(".{tag}-{}-{stamp}", std::process::id()));
    if staging.exists() {
        let _ = std::fs::remove_dir_all(&staging);
    }
    std::fs::create_dir_all(&staging).map_err(|error| error.to_string())?;
    let outcome = (|| -> Result<(), String> {
        let mut archive = zip::ZipArchive::new(Cursor::new(BUILTIN_PLUGINS_ZIP))
            .map_err(|error| format!("invalid archive: {error}"))?;
        if archive.len() > BUILTIN_MAX_ENTRIES {
            return Err("too many files".into());
        }
        let staging_text = staging.to_string_lossy().to_string();
        let mut total: u64 = 0;
        for index in 0..archive.len() {
            let mut member = archive
                .by_index(index)
                .map_err(|error| format!("could not read archive: {error}"))?;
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
            if member.size() > BUILTIN_MAX_FILE {
                return Err("a bundled file is too large".into());
            }
            total = total.saturating_add(member.size());
            if total > BUILTIN_MAX_TOTAL {
                return Err("the bundled archive is too large".into());
            }
            let dest_text = crate::modpacks::zip_member_target(&staging_text, &raw);
            if dest_text.is_empty() {
                return Err(format!("unsafe path in the bundled archive: {raw}"));
            }
            let dest = PathBuf::from(dest_text);
            if let Some(parent) = dest.parent() {
                std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
            }
            let mut out = std::fs::File::create(&dest).map_err(|error| error.to_string())?;
            let mut limited = (&mut member).take(BUILTIN_MAX_FILE + 1);
            let copied = std::io::copy(&mut limited, &mut out).map_err(|error| error.to_string())?;
            if copied > BUILTIN_MAX_FILE {
                return Err("a bundled file is too large".into());
            }
        }
        std::fs::write(staging.join(".complete"), &tag).map_err(|error| error.to_string())?;
        Ok(())
    })();
    if let Err(error) = outcome {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(error);
    }
    if target.join(".complete").is_file() {
        let _ = std::fs::remove_dir_all(&staging);
        return Ok(target);
    }
    if target.exists() {
        std::fs::remove_dir_all(&target).map_err(|error| error.to_string())?;
    }
    if let Err(error) = std::fs::rename(&staging, &target) {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(error.to_string());
    }
    Ok(target)
}

/// Cache folder holding the unpacked built-in plugins (inside the launcher
/// data directory, not next to the app). The archive is embedded in the
/// backend executable, so the plugins cannot be removed or replaced by
/// editing the install folder.
pub fn builtin_plugins_dir() -> PathBuf {
    static DIR: OnceLock<PathBuf> = OnceLock::new();
    DIR.get_or_init(|| {
        extract_builtin_plugins().unwrap_or_else(|error| {
            crate::logging::warn(
                "plugins",
                &format!("could not unpack built-in plugins: {error}"),
            );
            data_dir().join("builtin-plugins").join("missing")
        })
    })
    .clone()
}

pub fn optional_plugins_dir() -> PathBuf {
    root_dir().join("assets").join("optional_plugins")
}
