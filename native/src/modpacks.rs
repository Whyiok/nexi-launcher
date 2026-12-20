//! Pure helpers from ``nexi/modpacks.py``: zip member safety, loader detection.

use serde_json::Value;
use std::path::{Component, Path, PathBuf};

fn py_str(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(text)) => text.clone(),
        Some(Value::Bool(true)) => "True".to_string(),
        Some(Value::Bool(false)) => "False".to_string(),
        Some(Value::Number(number)) => number.to_string(),
        Some(other) => other.to_string(),
    }
}

fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(flag)) => *flag,
        Some(Value::String(text)) => !text.is_empty(),
        Some(Value::Number(number)) => number.as_f64().map(|n| n != 0.0).unwrap_or(true),
        Some(Value::Array(items)) => !items.is_empty(),
        Some(Value::Object(map)) => !map.is_empty(),
    }
}

pub fn zip_member_target(base: &str, name: &str) -> String {
    let trimmed = name.trim().replace('\\', "/");
    if trimmed.is_empty()
        || trimmed.ends_with('/')
        || trimmed.starts_with('/')
        || trimmed.starts_with('~')
    {
        return String::new();
    }
    let bytes = trimmed.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return String::new();
    }
    let raw_parts: Vec<&str> = trimmed.split('/').collect();
    if raw_parts.iter().any(|part| *part == "..") {
        return String::new();
    }
    let parts: Vec<&str> = raw_parts
        .into_iter()
        .filter(|part| !part.is_empty() && *part != ".")
        .collect();
    if parts.is_empty() {
        return String::new();
    }
    let Ok(base_resolved) = Path::new(base).canonicalize() else {
        // Path.resolve() still works for non-existing tail on an existing parent.
        let mut fallback = PathBuf::new();
        for part in parts {
            fallback.push(part);
        }
        return Path::new(base).join(fallback).to_string_lossy().into_owned();
    };
    let mut target = base_resolved.clone();
    for part in &parts {
        target.push(part);
    }
    if !target.starts_with(&base_resolved) {
        return String::new();
    }
    let text = target.to_string_lossy().into_owned();
    text.strip_prefix(r"\\?\").unwrap_or(&text).to_string()
}

pub fn modpack_loader(dependencies_json: &str) -> (String, String) {
    let Ok(data) = serde_json::from_str::<Value>(dependencies_json) else {
        return (String::new(), String::new());
    };
    let Some(map) = data.as_object() else {
        return (String::new(), String::new());
    };
    for (key, loader) in [
        ("fabric-loader", "fabric"),
        ("quilt-loader", "quilt"),
        ("forge", "forge"),
        ("neoforge", "neoforge"),
    ] {
        if let Some(value) = map.get(key).filter(|v| truthy(Some(v))) {
            return (loader.to_string(), py_str(Some(value)));
        }
    }
    (String::new(), String::new())
}

pub fn curseforge_loader(manifest_json: &str) -> (String, String) {
    let Ok(data) = serde_json::from_str::<Value>(manifest_json) else {
        return (String::new(), String::new());
    };
    let Some(loaders) = data
        .get("minecraft")
        .and_then(|m| m.get("modLoaders"))
        .and_then(Value::as_array)
    else {
        return (String::new(), String::new());
    };
    // sorted(key=lambda item: not item.get("primary")) is stable.
    let mut ordered: Vec<&Value> = loaders.iter().filter(|item| truthy(item.get("primary"))).collect();
    ordered.extend(loaders.iter().filter(|item| !truthy(item.get("primary"))));
    let labels = ["fabric", "quilt", "forge", "neoforge", "liteloader", "modloader", "rift"];
    for item in ordered {
        let loader_id = item.get("id").map(|v| py_str(Some(v))).unwrap_or_default();
        let (key, value) = match loader_id.split_once('-') {
            Some((k, v)) => (k.to_lowercase(), v.to_string()),
            None => (loader_id.to_lowercase(), String::new()),
        };
        if labels.contains(&key.as_str()) && !value.is_empty() {
            return (key, value);
        }
    }
    (String::new(), String::new())
}

pub fn hash_algorithm(hashes_json: &str) -> (String, String) {
    let Ok(data) = serde_json::from_str::<Value>(hashes_json) else {
        return (String::new(), String::new());
    };
    let Some(map) = data.as_object() else {
        return (String::new(), String::new());
    };
    for (algorithm, length) in [("sha512", 128usize), ("sha256", 64), ("sha1", 40), ("md5", 32)] {
        let expected = map
            .get(algorithm)
            .filter(|v| truthy(Some(v)))
            .map(|v| py_str(Some(v)))
            .unwrap_or_default()
            .trim()
            .to_lowercase();
        if expected.len() == length {
            return (algorithm.to_string(), expected);
        }
    }
    (String::new(), String::new())
}

pub fn java_available(path: &str, is_file: bool, which_java: bool) -> bool {
    if is_file {
        return true;
    }
    if path == "java" || path == "javaw" {
        return which_java;
    }
    false
}
