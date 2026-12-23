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
pub const VERSION: &str = "1.3.0-beta";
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

pub fn builtin_plugins_dir() -> PathBuf {
    root_dir().join("builtin_plugins")
}

pub fn optional_plugins_dir() -> PathBuf {
    root_dir().join("assets").join("optional_plugins")
}
