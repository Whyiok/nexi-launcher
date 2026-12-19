//! Rust port of the pure helpers from ``nexi/util.py``.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;

pub fn safe_filename(name: &str) -> String {
    let path = Path::new(name);
    match path.file_name().and_then(|part| part.to_str()) {
        Some(base) if !base.is_empty() => base.to_string(),
        _ => "mod.jar".to_string(),
    }
}

pub fn format_count(value: i64) -> String {
    if value >= 1_000_000 {
        format!("{:.1}M", value as f64 / 1_000_000.0)
    } else if value >= 1_000 {
        format!("{:.1}k", value as f64 / 1_000.0)
    } else {
        value.to_string()
    }
}

pub fn atomic_write_text(path: &str, text: &str) -> bool {
    let target = Path::new(path);
    let Some(name) = target.file_name().and_then(|part| part.to_str()) else {
        return false;
    };
    let parent = target.parent().unwrap_or_else(|| Path::new("."));
    if fs::create_dir_all(parent).is_err() {
        return false;
    }
    let temp = parent.join(format!("{name}.tmp"));
    let write = || -> std::io::Result<()> {
        let mut file = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&temp)?;
        file.write_all(text.as_bytes())?;
        file.flush()?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temp, target)?;
        Ok(())
    };
    if write().is_ok() {
        true
    } else {
        let _ = fs::remove_file(&temp);
        false
    }
}
