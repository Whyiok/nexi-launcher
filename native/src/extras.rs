//! Assorted small pure helpers ported from update, game_options, serverlist,
//! curseforge, protocol, crash, system and secret_store.

use crate::versions;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::sync::OnceLock;

fn py_str(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => "None".to_string(),
        Some(Value::String(text)) => text.clone(),
        Some(Value::Bool(true)) => "True".to_string(),
        Some(Value::Bool(false)) => "False".to_string(),
        Some(Value::Number(number)) => number.to_string(),
        Some(other) => other.to_string(),
    }
}

fn py_float_str(value: f64) -> String {
    let text = format!("{}", value);
    if text.contains('.') || text.contains('e') || text.contains('E') {
        text
    } else {
        format!("{}.0", text)
    }
}

pub fn update_version_tuple(value: &str) -> Vec<i64> {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    let re = RE.get_or_init(|| regex::Regex::new(r"^\s*[vV]?(\d+(?:\.\d+)*)").unwrap());
    let Some(caps) = re.captures(value) else {
        return Vec::new();
    };
    caps[1]
        .split('.')
        .filter_map(|part| part.parse::<i64>().ok())
        .collect()
}

pub fn update_is_newer(candidate: &str, current: &str) -> bool {
    let mut newer = update_version_tuple(candidate);
    if newer.is_empty() {
        return false;
    }
    let mut older = update_version_tuple(current);
    let width = newer.len().max(older.len());
    newer.resize(width, 0);
    older.resize(width, 0);
    newer > older
}

fn js_number(value: &Value) -> Option<f64> {
    match value {
        Value::Number(number) => number.as_f64(),
        Value::String(text) => text.trim().parse::<f64>().ok(),
        Value::Bool(flag) => Some(if *flag { 1.0 } else { 0.0 }),
        _ => None,
    }
}

const DEFAULTS: [(&str, &str); 9] = [
    ("gui_scale", "0"), ("fov", "70"), ("render_distance", "12"),
    ("brightness", "50"), ("particles", "0"), ("fps_limit", "260"),
    ("mouse_sensitivity", "100"), ("language", "en_us"), ("apply_on_launch", "true"),
];
const LIMITS: [(&str, i64, i64); 7] = [
    ("gui_scale", 0, 4), ("fov", 30, 110), ("render_distance", 2, 32),
    ("brightness", 0, 100), ("particles", 0, 2), ("fps_limit", 1, 260),
    ("mouse_sensitivity", 0, 200),
];

fn normalize_defaults_map(values: Option<&Map<String, Value>>) -> (Map<String, Value>, Vec<(String, i64)>) {
    let mut data: Map<String, Value> = Map::new();
    for (key, raw) in DEFAULTS {
        if key == "apply_on_launch" {
            data.insert(key.to_string(), Value::Bool(true));
        } else if key == "language" {
            data.insert(key.to_string(), Value::String(raw.to_string()));
        } else {
            data.insert(key.to_string(), Value::Number(raw.parse::<i64>().unwrap().into()));
        }
    }
    if let Some(values) = values {
        apply_values(&mut data, values);
    }
    let mut numbers = Vec::new();
    for (key, low, high) in LIMITS {
        let number = data.get(key).and_then(Value::as_i64).unwrap_or(low);
        numbers.push((key.to_string(), number));
    }
    (data, numbers)
}

fn apply_values(data: &mut Map<String, Value>, values: &Map<String, Value>) {
    let apply_flag = values.get("apply_on_launch").map(|v| !matches!(v, Value::Bool(false) | Value::Null)).unwrap_or(true);
    data.insert("apply_on_launch".to_string(), Value::Bool(apply_flag));
    let language = values
        .get("language")
        .map(|v| py_str(Some(v)))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "en_us".to_string())
        .to_lowercase();
    let language = if language == "ru_ru" { language } else { "en_us".to_string() };
    data.insert("language".to_string(), Value::String(language));
    for (key, low, high) in LIMITS {
        let raw = values.get(key).cloned().unwrap_or_else(|| data.get(key).cloned().unwrap_or(Value::Null));
        let number = match &raw {
            Value::Number(n) => n.as_f64().map(|f| f as i64),
            Value::String(text) => text.trim().parse::<f64>().ok().map(|f| f as i64),
            Value::Bool(flag) => Some(if *flag { 1 } else { 0 }),
            _ => None,
        };
        let Some(number) = number else { continue };
        let clamped = low.max(high.min(number));
        data.insert(key.to_string(), Value::Number(clamped.into()));
    }
}

pub fn game_options_normalize(values_json: &str) -> String {
    let parsed: Value = serde_json::from_str(values_json).unwrap_or(Value::Null);
    let map = parsed.as_object();
    let (data, _) = normalize_defaults_map(map);
    Value::Object(data).to_string()
}

pub fn game_options_for(values_json: &str) -> String {
    let parsed: Value = serde_json::from_str(values_json).unwrap_or(Value::Null);
    let (data, _) = normalize_defaults_map(parsed.as_object());
    let get_i = |key: &str| data.get(key).and_then(Value::as_i64).unwrap_or(0);
    let lang = data.get("language").and_then(Value::as_str).unwrap_or("en_us");
    let mut out = Map::new();
    out.insert("guiScale".into(), Value::String(get_i("gui_scale").to_string()));
    out.insert("fov".into(), Value::String(format!("{:.2}", (get_i("fov") - 70) as f64 / 40.0)));
    out.insert("renderDistance".into(), Value::String(get_i("render_distance").to_string()));
    out.insert("gamma".into(), Value::String(format!("{:.2}", get_i("brightness") as f64 / 100.0)));
    out.insert("particles".into(), Value::String(get_i("particles").to_string()));
    out.insert("maxFps".into(), Value::String(get_i("fps_limit").to_string()));
    out.insert("mouseSensitivity".into(), Value::String(format!("{:.3}", get_i("mouse_sensitivity") as f64 / 200.0)));
    out.insert("lang".into(), Value::String(lang.to_string()));
    Value::Object(out).to_string()
}

fn parse_options_lines(text: &str) -> Vec<String> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut out = Vec::new();
    let mut start = 0usize;
    let bytes = text.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'\n' {
            let mut end = i;
            if end > start && bytes[end - 1] == b'\r' {
                end -= 1;
            }
            out.push(text[start..end].to_string());
            start = i + 1;
        }
        i += 1;
    }
    // Rust splitlines: "a\n" yields one line "a" (no trailing empty), "a\n\n" yields ["a", ""].
    if start < bytes.len() {
        out.push(text[start..].to_string());
    } else if bytes.is_empty() {
        // no lines
    } else if text.ends_with("\n\n") {
        out.push(String::new());
    }
    out
}

pub fn game_options_read_text(raw: &str) -> String {
    let mut stored: HashMap<String, String> = HashMap::new();
    for line in parse_options_lines(raw) {
        if let Some((key, value)) = line.split_once(':') {
            stored.insert(key.trim().to_string(), value.trim().to_string());
        }
    }
    let number = |key: &str| -> Option<i64> {
        stored.get(key).and_then(|text| text.trim().parse::<f64>().ok()).map(|f| f as i64)
    };
    let mut data = Map::new();
    if let Some(render) = number("renderDistance") {
        data.insert("render_distance".into(), json!(2.max(32.min(render))));
    }
    if let Some(particles) = number("particles") {
        data.insert("particles".into(), json!(0.max(2.min(particles))));
    }
    if let Some(fps) = number("maxFps").or_else(|| number("fpsLimit")) {
        data.insert("fps_limit".into(), json!(1.max(260.min(fps))));
    }
    Value::Object(data).to_string()
}

pub fn game_options_merge_text(raw: &str, values_json: &str) -> (String, String) {
    let parsed: Value = serde_json::from_str(values_json).unwrap_or(Value::Null);
    let (data, _) = normalize_defaults_map(parsed.as_object());
    let mut updates: Map<String, Value> = serde_json::from_str(&game_options_for(values_json)).unwrap_or_default();
    let raw_lines = parse_options_lines(raw);
    let keys: Vec<String> = raw_lines.iter().filter_map(|line| line.split_once(':').map(|(k, _)| k.to_string())).collect();
    if keys.iter().any(|k| k == "fpsLimit") {
        updates.insert("fpsLimit".into(), Value::String(data.get("fps_limit").and_then(Value::as_i64).unwrap_or(0).to_string()));
    }
    let mut lines: Vec<String> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    for line in raw_lines {
        let key = line.split_once(':').map(|(k, _)| k.to_string());
        if let Some(key) = key {
            if let Some(value) = updates.get(&key) {
                if !seen.contains(&key) {
                    lines.push(format!("{}:{}", key, value.as_str().unwrap_or("")));
                    seen.push(key);
                    continue;
                }
            }
        }
        lines.push(line);
    }
    for (key, value) in &updates {
        if !seen.contains(key) {
            lines.push(format!("{}:{}", key, value.as_str().unwrap_or("")));
        }
    }
    let mut text = lines.join("\n");
    if !lines.is_empty() {
        text.push('\n');
    }
    (text, Value::Object(updates).to_string())
}

pub fn serverlist_split_address(address: &str) -> (String, i64) {
    let text = address.trim();
    if text.is_empty() || text.chars().any(char::is_whitespace) {
        return (String::new(), 25565);
    }
    let mut host = text.to_string();
    let mut port: i64 = 25565;
    if text.starts_with('[') {
        let Some(closing) = text.find(']') else {
            return (String::new(), 25565);
        };
        host = text[1..closing].to_string();
        let rest = &text[closing + 1..];
        if let Some(raw) = rest.strip_prefix(':') {
            match raw.parse::<i64>() {
                Ok(value) => port = value,
                Err(_) => return (String::new(), 25565),
            }
        } else if !rest.is_empty() {
            return (String::new(), 25565);
        }
    } else if text.matches(':').count() == 1 {
        let (h, raw) = text.split_once(':').unwrap();
        host = h.to_string();
        match raw.parse::<i64>() {
            Ok(value) => port = value,
            Err(_) => return (String::new(), 25565),
        }
    } else if text.matches(':').count() > 1 {
        host = text.to_string();
    }
    if host.is_empty() || !(1..=65535).contains(&port) {
        return (String::new(), 25565);
    }
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    let re = RE.get_or_init(|| regex::Regex::new(r"^[A-Za-z0-9._\-\[\]:]+$").unwrap());
    if !re.is_match(&host) {
        return (String::new(), 25565);
    }
    (host, port)
}

pub fn curseforge_sort_versions(versions_json: &str) -> String {
    let Ok(Value::Array(mut items)) = serde_json::from_str::<Value>(versions_json) else {
        return "[]".to_string();
    };
    items.sort_by(|a, b| {
        let key = |v: &Value| {
            let release = v.get("version_type").and_then(Value::as_str) == Some("release");
            let date = v.get("date_published").map(|d| match d {
                Value::String(s) => s.clone(),
                other => other.to_string(),
            }).unwrap_or_default();
            (release, date)
        };
        key(b).cmp(&key(a))
    });
    Value::Array(items).to_string()
}

pub fn curseforge_project_reference(text: &str) -> bool {
    let value = text.trim();
    if value.is_empty() {
        return false;
    }
    value.to_lowercase().contains("curseforge.com")
        || (!value.is_empty() && value.chars().all(|c| c.is_ascii_digit()))
        || value.to_lowercase().starts_with("minecraft/")
}

fn percent_encode(input: &str) -> String {
    let mut out = String::new();
    for byte in input.as_bytes() {
        let ch = *byte as char;
        if ch.is_ascii_alphanumeric() || matches!(ch, '_' | '.' | '-' | '~') {
            out.push(ch);
        } else {
            out.push_str(&format!("%{:02X}", byte));
        }
    }
    out
}

pub fn curseforge_cdn_url(file_id: &str, filename: &str) -> String {
    let Ok(number) = file_id.trim().parse::<i64>() else {
        return String::new();
    };
    format!("https://mediafilez.forgecdn.net/files/{}/{}/{}", number / 1000, number % 1000, percent_encode(filename))
}

pub fn protocol_link_uri_from_args(args: Vec<String>) -> String {
    for arg in args {
        let value = arg.trim().trim_matches('"').to_string();
        let low = value.to_lowercase();
        if low.starts_with("nexi://") || low.starts_with("nexilauncher://") {
            return value;
        }
    }
    String::new()
}

pub fn crash_description(report_text: &str) -> String {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    let re = RE.get_or_init(|| regex::Regex::new(r"(?m)^Description:\s*(.+)$").unwrap());
    re.captures(report_text).map(|c| c[1].trim().to_string()).unwrap_or_default()
}

pub fn crash_level_name(report_text: &str, log_text: &str) -> String {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    let re = RE.get_or_init(|| regex::Regex::new(r"(?m)^Level name:\s*(.+)$").unwrap());
    for source in [report_text, log_text] {
        if let Some(caps) = re.captures(source) {
            return caps[1].trim().to_string();
        }
    }
    String::new()
}

pub fn crash_excerpt(report_text: &str, log_text: &str, stderr_text: &str) -> String {
    const KEYS: [&str; 12] = ["exception", "error", "caused by", "fatal", "crash", "failed",
        "unsupported", "outofmemory", "could not", "cannot", "heap", ""];
    let keys = &KEYS[..11];
    let mut interesting: Vec<String> = Vec::new();
    for source in [report_text, log_text, stderr_text] {
        for line in source.lines() {
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            let low = line.to_lowercase();
            if keys.iter().any(|k| low.contains(k)) {
                interesting.push(line.chars().take(400).collect());
            }
        }
    }
    if interesting.is_empty() {
        let combined = format!("{}\n{}", log_text, stderr_text);
        interesting = combined
            .lines()
            .map(|l| l.trim())
            .filter(|l| !l.is_empty())
            .map(|l| l.chars().take(400).collect())
            .collect();
        let len = interesting.len();
        if len > 8 {
            interesting = interesting[len - 8..].to_vec();
        }
    }
    let len = interesting.len();
    let tail: Vec<String> = if len > 14 { interesting[len - 14..].to_vec() } else { interesting };
    let joined = tail.join("\n");
    let chars: Vec<char> = joined.chars().collect();
    if chars.len() > 4000 {
        chars[chars.len() - 4000..].iter().collect()
    } else {
        joined
    }
}

pub fn system_recommend_setup(total_gb_json: &str, ram_min: i64, ram_max: i64) -> String {
    let total = serde_json::from_str::<Value>(total_gb_json)
        .ok()
        .and_then(|v| match v {
            Value::Number(n) => n.as_f64(),
            Value::String(s) => s.trim().parse::<f64>().ok(),
            Value::Bool(b) => Some(if b { 1.0 } else { 0.0 }),
            _ => None,
        })
        .unwrap_or(0.0)
        .max(0.0);
    let mut ram = if total <= 0.0 { 4 }
        else if total <= 4.0 { 2 }
        else if total <= 8.0 { 4 }
        else if total <= 12.0 { 5 }
        else if total <= 16.0 { 6 }
        else if total <= 24.0 { 8 }
        else if total <= 32.0 { 10 }
        else { 12 };
    if total != 0.0 {
        ram = ram.min(2.max((total * 0.6) as i64));
    }
    ram = ram_min.max(ram_max.min(ram));
    let (tier, game) = if total != 0.0 && total <= 8.0 {
        ("light", json!({"render_distance": 8, "particles": 2, "fps_limit": 60}))
    } else if total != 0.0 && total <= 16.0 {
        ("balanced", json!({"render_distance": 10, "particles": 1, "fps_limit": 120}))
    } else {
        ("quality", json!({"render_distance": 12, "particles": 0, "fps_limit": 260}))
    };
    let mut game_map = game.as_object().cloned().unwrap_or_default();
    game_map.insert("gui_scale".into(), json!(0));
    game_map.insert("fov".into(), json!(70));
    game_map.insert("brightness".into(), json!(50));
    game_map.insert("mouse_sensitivity".into(), json!(100));
    game_map.insert("language".into(), json!("en_us"));
    json!({"ram": ram, "game": game_map, "total_ram": (total.round()) as i64, "tier": tier}).to_string()
}

pub fn secret_store_is_encrypted(value: &Value) -> bool {
    match value {
        Value::String(text) => text.starts_with("enc:v1:"),
        _ => false,
    }
}

pub fn latest_crash_report(game_dir: &str) -> String {
    let folder = Path::new(game_dir).join("crash-reports");
    let Ok(entries) = fs::read_dir(&folder) else {
        return String::new();
    };
    let mut best: Option<(std::time::SystemTime, String)> = None;
    for entry in entries.filter_map(|e| e.ok()) {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        static RE: OnceLock<regex::Regex> = OnceLock::new();
        let re = RE.get_or_init(|| regex::Regex::new(r"^crash-.*\.txt$").unwrap());
        if !re.is_match(&name) {
            continue;
        }
        let Ok(meta) = path.metadata() else { continue };
        let Ok(modified) = meta.modified() else { continue };
        let better = match &best {
            None => true,
            Some((stamp, _)) => modified > *stamp,
        };
        if better {
            best = Some((modified, path.to_string_lossy().into_owned()));
        }
    }
    best.map(|(_, path)| path).unwrap_or_default()
}

pub fn read_tail(path: &str, limit: usize) -> String {
    let Ok(bytes) = fs::read(path) else {
        return String::new();
    };
    let slice = if bytes.len() > limit { &bytes[bytes.len() - limit..] } else { &bytes[..] };
    String::from_utf8_lossy(slice).into_owned()
}

fn _keep_misc_unused() -> String {
    let _ = (versions::list_versions, py_str, py_float_str);
    String::new()
}
