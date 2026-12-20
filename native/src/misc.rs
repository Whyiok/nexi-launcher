//! Small pure helpers ported from optimizer, jvm, mclogs, modrinth, banners.

use serde_json::Value;
use std::path::Path;

const AIKAR_FLAGS: &[&str] = &[
    "-XX:+UseG1GC", "-XX:+ParallelRefProcEnabled", "-XX:MaxGCPauseMillis=200",
    "-XX:+UnlockExperimentalVMOptions", "-XX:+DisableExplicitGC",
    "-XX:+AlwaysPreTouch", "-XX:G1NewSizePercent=30", "-XX:G1MaxNewSizePercent=40",
    "-XX:G1HeapRegionSize=8M", "-XX:G1ReservePercent=20", "-XX:G1HeapWastePercent=5",
    "-XX:G1MixedGCCountTarget=4", "-XX:InitiatingHeapOccupancyPercent=15",
    "-XX:G1MixedGCLiveThresholdPercent=90", "-XX:G1RSetUpdatingPauseTimePercent=5",
    "-XX:SurvivorRatio=32", "-XX:+PerfDisableSharedMem", "-XX:MaxTenuringThreshold=1",
];
const G1_FLAGS: &[&str] = &[
    "-XX:+UseG1GC", "-XX:+ParallelRefProcEnabled", "-XX:MaxGCPauseMillis=50",
    "-XX:+DisableExplicitGC",
];
const PRESETS: &[(&str, &str, &[&str])] = &[
    ("aikar", "Aikar's flags", AIKAR_FLAGS),
    ("g1", "G1GC (light)", G1_FLAGS),
    ("none", "Launcher default", &[]),
];

pub fn jvm_preset_args(name: &str) -> Vec<String> {
    let key = name.to_lowercase();
    for (id, _label, args) in PRESETS {
        if *id == key {
            return args.iter().map(|a| a.to_string()).collect();
        }
    }
    Vec::new()
}

pub fn jvm_preset_label(name: &str) -> String {
    let key = name.to_lowercase();
    for (id, label, _args) in PRESETS {
        if *id == key {
            return label.to_string();
        }
    }
    "Custom".to_string()
}

pub fn jvm_preset_id_for(args: Vec<String>) -> String {
    for (id, _label, preset) in PRESETS {
        let refs: Vec<&str> = preset.to_vec();
        if args.iter().map(String::as_str).eq(refs.into_iter()) {
            return id.to_string();
        }
    }
    String::new()
}

fn parse_i64_lenient(value: &str) -> Option<i64> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(number) = trimmed.parse::<i64>() {
        return Some(number);
    }
    if let Ok(number) = trimmed.parse::<f64>() {
        return Some(number as i64);
    }
    None
}

fn ram_inputs(mod_count: &str, total_gb: &str) -> (i64, f64) {
    let mods = parse_i64_lenient(mod_count).unwrap_or(0).max(0);
    let total = total_gb.trim().parse::<f64>().unwrap_or(0.0);
    (mods, total)
}

pub fn optimizer_optimized_ram(
    mod_count: &str,
    total_gb: &str,
    ram_min: i64,
    ram_max: i64,
) -> i64 {
    let (mods, total) = ram_inputs(mod_count, total_gb);
    let mut ram = 3 + (mods / 40).min(5);
    if total != 0.0 {
        let cap = ((total / 2.0) as i64).max(2);
        ram = ram.min(cap);
    }
    ram_min.max(ram_max.min(ram))
}

pub fn jvm_recommended_ram(
    mod_count: &str,
    total_gb: &str,
    ram_min: i64,
    ram_max: i64,
) -> i64 {
    let (mods, total) = ram_inputs(mod_count, total_gb);
    let mut ram = 2 + (mods / 50).min(6);
    if total != 0.0 {
        let cap = ((total / 2.0) as i64).max(2);
        ram = ram.min(cap);
    }
    ram_min.max(ram_max.min(ram))
}

const MAX_UPLOAD_BYTES: usize = 9_500_000;

pub fn mclogs_trim_to_limit(text: &str) -> String {
    let raw = text.as_bytes();
    if raw.len() <= MAX_UPLOAD_BYTES {
        return text.to_string();
    }
    let mut tail = &raw[raw.len() - MAX_UPLOAD_BYTES..];
    if let Some(cut) = tail.iter().position(|b| *b == b'\n') {
        tail = &tail[cut + 1..];
    }
    // Python decodes with errors="ignore": drop invalid leading continuation bytes.
    let mut start = 0;
    while start < tail.len() {
        match std::str::from_utf8(&tail[start..]) {
            Ok(valid) => return valid.to_string(),
            Err(err) => {
                if err.valid_up_to() > 0 {
                    return String::from_utf8_lossy(&tail[start..start + err.valid_up_to()])
                        .into_owned();
                }
                let skip = err.error_len().unwrap_or(1);
                start += skip;
            }
        }
    }
    String::new()
}

pub fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::String(text) => !text.is_empty(),
        Value::Number(number) => number.as_f64().map(|n| n != 0.0).unwrap_or(true),
        Value::Array(items) => !items.is_empty(),
        Value::Object(map) => !map.is_empty(),
    }
}

pub fn modrinth_primary_file(version_json: &str) -> String {
    let Ok(data) = serde_json::from_str::<Value>(version_json) else {
        return "None".to_string();
    };
    let files = data.get("files").and_then(Value::as_array);
    let Some(files) = files.filter(|f| !f.is_empty()) else {
        return "None".to_string();
    };
    for file in files {
        if file.get("primary").map(crate::misc::truthy).unwrap_or(false) {
            return file.to_string();
        }
    }
    for file in files {
        let name = file.get("filename").and_then(Value::as_str).unwrap_or("");
        if name.to_lowercase().ends_with(".jar") {
            return file.to_string();
        }
    }
    files[0].to_string()
}

pub fn modrinth_required_dependencies(version_json: &str) -> String {
    let Ok(data) = serde_json::from_str::<Value>(version_json) else {
        return "[]".to_string();
    };
    let deps = data
        .get("dependencies")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let out: Vec<Value> = deps
        .into_iter()
        .filter(|dep| dep.get("dependency_type").and_then(Value::as_str) == Some("required"))
        .collect();
    Value::Array(out).to_string()
}

pub fn mod_versions_sort(versions_json: &str) -> String {
    let Ok(Value::Array(mut items)) = serde_json::from_str::<Value>(versions_json) else {
        return "[]".to_string();
    };
    items.sort_by(|a, b| {
        let key = |v: &Value| {
            let release = v.get("version_type").and_then(Value::as_str) == Some("release");
            let date = v
                .get("date_published")
                .map(|d| match d {
                    Value::String(s) => s.clone(),
                    other => other.to_string(),
                })
                .unwrap_or_default();
            (release, date)
        };
        key(b).cmp(&key(a))
    });
    Value::Array(items).to_string()
}

pub fn banners_safe_name(version: &str) -> String {
    let mut out = String::new();
    let mut in_run = false;
    for ch in version.chars() {
        if ch.is_ascii_alphanumeric() || ch == '.' || ch == '_' || ch == '-' {
            out.push(ch);
            in_run = false;
        } else if !in_run {
            out.push('_');
            in_run = true;
        }
    }
    let trimmed = out.trim_matches(|c| c == '.' || c == '_').to_string();
    let name: String = trimmed.chars().take(64).collect();
    if name.is_empty() {
        "minecraft".to_string()
    } else {
        name
    }
}

pub fn banners_suffix(url: &str) -> String {
    let without_query = url.split(['?', '#']).next().unwrap_or("");
    let path_part = if let Some(scheme) = without_query.find("://") {
        let rest = &without_query[scheme + 3..];
        match rest.find('/') {
            Some(slash) => &rest[slash..],
            None => "",
        }
    } else {
        without_query
    };
    let last = path_part.rsplit('/').next().unwrap_or("");
    let suffix = Path::new(last)
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy().to_lowercase()))
        .unwrap_or_default();
    if suffix == ".jpeg" {
        return ".jpg".to_string();
    }
    if [".jpg", ".png", ".webp", ".gif"].contains(&suffix.as_str()) {
        suffix
    } else {
        String::new()
    }
}

pub fn banners_sniff_suffix(data: &[u8]) -> String {
    if data.starts_with(b"\x89PNG\r\n\x1a\n") {
        return ".png".to_string();
    }
    if data.starts_with(b"\xff\xd8\xff") {
        return ".jpg".to_string();
    }
    if data.starts_with(b"GIF87a") || data.starts_with(b"GIF89a") {
        return ".gif".to_string();
    }
    if data.starts_with(b"RIFF") && data.len() >= 12 && &data[8..12] == b"WEBP" {
        return ".webp".to_string();
    }
    String::new()
}

pub fn banners_wiki_title(version: &str) -> String {
    let text = version.trim();
    static PRE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let pre = PRE.get_or_init(|| regex::Regex::new(r"(?i)^(.*)-pre(\d+)$").unwrap());
    if let Some(caps) = pre.captures(text) {
        return format!(
            "Java Edition {} Pre-Release {}",
            &caps[1], &caps[2]
        );
    }
    static RC: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let rc = RC.get_or_init(|| regex::Regex::new(r"(?i)^(.*)-rc(\d+)$").unwrap());
    if let Some(caps) = rc.captures(text) {
        return format!(
            "Java Edition {} Release Candidate {}",
            &caps[1], &caps[2]
        );
    }
    format!("Java Edition {}", text)
}
