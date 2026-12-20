//! Rotating-ish file log shared by the backend modules.
//!
//! Mirrors ``nexi/logging_setup.py``: messages go to
//! ``<data>/logs/launcher.log`` (rotated at 1 MB, 3 backups) and to stderr so
//! ``cargo run`` shows them. The protocol stream (stdout) is never touched.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;
use std::sync::Mutex;

use chrono::Local;

static LOCK: Mutex<()> = Mutex::new(());

const MAX_BYTES: u64 = 1_000_000;
const BACKUPS: u32 = 3;

fn rotate(path: &Path) {
    let Ok(meta) = fs::metadata(path) else { return };
    if meta.len() < MAX_BYTES {
        return;
    }
    let base = path.as_os_str().to_string_lossy().to_string();
    let _ = fs::remove_file(format!("{base}.{BACKUPS}"));
    for index in (1..BACKUPS).rev() {
        let from = format!("{base}.{index}");
        let to = format!("{base}.{}", index + 1);
        if Path::new(&from).is_file() {
            let _ = fs::rename(&from, &to);
        }
    }
    let _ = fs::rename(path, format!("{base}.1"));
}

pub fn write(level: &str, target: &str, message: &str) {
    let stamp = Local::now().format("%Y-%m-%d %H:%M:%S%.3f");
    let line = format!("{stamp} {level} [{target}] {message}\n");
    let _guard = LOCK.lock();
    let path = crate::config::log_file();
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    rotate(&path);
    match OpenOptions::new().create(true).append(true).open(&path) {
        Ok(mut handle) => {
            let _ = handle.write_all(line.as_bytes());
        }
        Err(_) => {}
    }
    let _ = std::io::stderr().write_all(line.as_bytes());
}

pub fn info(target: &str, message: &str) {
    write("INFO", target, message);
}

pub fn warn(target: &str, message: &str) {
    write("WARNING", target, message);
}

pub fn error(target: &str, message: &str) {
    write("ERROR", target, message);
}

pub fn debug(target: &str, message: &str) {
    write("DEBUG", target, message);
}
