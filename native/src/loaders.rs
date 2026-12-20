//! Rust port of the metadata and build-list helpers from ``nexi/loaders.py``.
//! HTTP fetching and installer processes stay in Python.

use crate::versions;
use regex::Regex;
use serde_json::Value;
use std::fs;
use std::path::Path;
use std::sync::OnceLock;

const MAX_BUILDS: usize = 20;
const FORGE_MAVEN: &str = "https://maven.minecraftforge.net/net/minecraftforge/forge";
const NEOFORGE_MAVEN: &str = "https://maven.neoforged.net/releases/net/neoforged/neoforge";
const NEOFORGE_LEGACY_MAVEN: &str = "https://maven.neoforged.net/releases/net/neoforged/forge";

fn py_str(value: Option<&Value>) -> String {
    match value {
        None => String::new(),
        Some(Value::Null) => "None".to_string(),
        Some(Value::Bool(true)) => "True".to_string(),
        Some(Value::Bool(false)) => "False".to_string(),
        Some(Value::String(text)) => text.clone(),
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

fn str_or_empty(value: Option<&Value>) -> String {
    if truthy(value) {
        py_str(value)
    } else {
        String::new()
    }
}

pub fn maven_path(coordinate: &str) -> String {
    let mut extension = "jar";
    let mut coord = coordinate;
    if let Some((left, right)) = coordinate.split_once('@') {
        coord = left;
        extension = right;
    }
    let parts: Vec<&str> = coord.split(':').collect();
    if parts.len() < 3 {
        return coord.to_string();
    }
    let group = parts[0];
    let artifact = parts[1];
    let version = parts[2];
    let classifier = parts.get(3).copied().unwrap_or("");
    let mut filename = format!("{artifact}-{version}");
    if !classifier.is_empty() {
        filename.push('-');
        filename.push_str(classifier);
    }
    filename.push('.');
    filename.push_str(extension);
    format!(
        "{}/{}/{}/{}",
        group.replace('.', "/"),
        artifact,
        version,
        filename
    )
}

pub fn versions_of_game(all_versions: Vec<String>, game_version: &str) -> Vec<String> {
    let direct: Vec<String> = all_versions
        .iter()
        .filter(|v| *v == game_version || v.starts_with(&format!("{game_version}-")))
        .cloned()
        .collect();
    if !direct.is_empty() {
        return direct.into_iter().rev().collect();
    }
    let embedded: Vec<String> = all_versions
        .into_iter()
        .filter(|v| {
            v.contains(&format!("-{game_version}-")) || v.ends_with(&format!("-{game_version}"))
        })
        .collect();
    embedded.into_iter().rev().collect()
}

pub fn is_legacy_neoforge(game_version: &str) -> bool {
    let base = game_version.split('-').next().unwrap_or("").trim();
    base.starts_with("1.16")
        || base.starts_with("1.17")
        || base.starts_with("1.18")
        || base.starts_with("1.19")
        || base == "1.20.1"
}

pub fn neoforge_prefixes(game_version: &str) -> Vec<String> {
    let base = game_version.split('-').next().unwrap_or("").trim();
    let parts: Vec<&str> = base.split('.').collect();
    if parts.first() == Some(&"1") && parts.len() >= 2 {
        let patch = parts.get(2).copied().unwrap_or("0");
        return vec![format!("{}.{}.", parts[1], patch)];
    }
    vec![format!("{base}.")]
}

pub fn prism_filter_builds(entries_json: &str, game_version: &str) -> Vec<(String, String)> {
    let Ok(Value::Array(entries)) = serde_json::from_str::<Value>(entries_json) else {
        return Vec::new();
    };
    let mut found: Vec<(String, String)> = Vec::new();
    for entry in &entries {
        let Some(obj) = entry.as_object() else {
            continue;
        };
        let requires = obj.get("requires").and_then(Value::as_array);
        let required = requires
            .map(|items| {
                items.iter().any(|item| {
                    let Some(req) = item.as_object() else {
                        return false;
                    };
                    req.get("uid").and_then(Value::as_str) == Some("net.minecraft")
                        && str_or_empty(req.get("equals")) == game_version
                })
            })
            .unwrap_or(false);
        if !required {
            continue;
        }
        let version = str_or_empty(obj.get("version")).trim().to_string();
        if !version.is_empty() {
            found.push((version.clone(), version));
        }
    }
    let stable: Vec<(String, String)> = found
        .iter()
        .filter(|pair| !pair.0.to_lowercase().contains("-beta"))
        .cloned()
        .collect();
    let chosen = if stable.is_empty() { found } else { stable };
    chosen.into_iter().take(MAX_BUILDS).collect()
}

pub fn fabric_parse_builds(data_json: &str) -> Vec<(String, String)> {
    let Ok(Value::Array(entries)) = serde_json::from_str::<Value>(data_json) else {
        return Vec::new();
    };
    let mut builds = Vec::new();
    for entry in &entries {
        let loader = entry.get("loader").and_then(Value::as_object);
        let version = loader
            .and_then(|map| map.get("version"))
            .filter(|v| truthy(Some(v)))
            .map(|v| py_str(Some(v)));
        let Some(version) = version else {
            continue;
        };
        let stable = loader
            .and_then(|map| map.get("stable"))
            .map(|v| truthy(Some(v)))
            .unwrap_or(false);
        let label = if stable {
            format!("{version}  · stable")
        } else {
            version.clone()
        };
        builds.push((version, label));
        if builds.len() >= MAX_BUILDS {
            break;
        }
    }
    builds
}

fn quilt_sort_key(version: &str) -> (i64, Vec<i64>) {
    let text = version.to_lowercase();
    let core = text
        .split('-')
        .next()
        .unwrap_or("")
        .split('+')
        .next()
        .unwrap_or("");
    let mut numbers: Vec<i64> = Vec::new();
    for part in core.split('.') {
        if part.is_empty() || !part.chars().all(|c| c.is_ascii_digit()) {
            break;
        }
        match part.parse::<i64>() {
            Ok(value) => numbers.push(value),
            Err(_) => break,
        }
    }
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"(alpha|beta|rc|pre|snapshot)").unwrap());
    let stable = if re.is_match(&text) { 0 } else { 1 };
    (stable, numbers)
}

pub fn quilt_parse_builds(data_json: &str) -> Vec<(String, String)> {
    let Ok(Value::Array(entries)) = serde_json::from_str::<Value>(data_json) else {
        return Vec::new();
    };
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"(alpha|beta|rc|pre)").unwrap());
    let mut builds: Vec<(String, String)> = Vec::new();
    for entry in &entries {
        let loader = entry.get("loader").filter(|v| truthy(Some(v))).unwrap_or(entry);
        let version_source = if let Some(map) = loader.as_object() {
            map.get("version").cloned().unwrap_or(Value::Null)
        } else {
            Value::String(py_str(Some(loader)))
        };
        let version = if truthy(Some(&version_source)) {
            py_str(Some(&version_source))
        } else {
            str_or_empty(entry.get("version"))
        }
        .trim()
        .to_string();
        if version.is_empty() {
            continue;
        }
        let stable = !re.is_match(&version.to_lowercase());
        let label = if stable {
            format!("{version}  · stable")
        } else {
            version.clone()
        };
        builds.push((version, label));
    }
    builds.sort_by(|a, b| quilt_sort_key(&b.0).cmp(&quilt_sort_key(&a.0)));
    builds.truncate(MAX_BUILDS);
    builds
}

pub fn neoforge_from_maven(all_versions_json: &str, game_version: &str) -> Vec<(String, String)> {
    let Ok(Value::Array(entries)) = serde_json::from_str::<Value>(all_versions_json) else {
        return Vec::new();
    };
    let all_versions: Vec<String> = entries
        .iter()
        .map(|entry| py_str(Some(entry)))
        .collect();
    for prefix in neoforge_prefixes(game_version) {
        let matching: Vec<String> = all_versions
            .iter()
            .filter(|v| v.starts_with(&prefix))
            .cloned()
            .collect();
        if matching.is_empty() {
            continue;
        }
        let stable: Vec<String> = matching
            .iter()
            .filter(|v| !v.to_lowercase().contains("-beta"))
            .cloned()
            .collect();
        let chosen = if stable.is_empty() { matching } else { stable };
        return chosen
            .into_iter()
            .rev()
            .take(MAX_BUILDS)
            .map(|value| (value.clone(), value))
            .collect();
    }
    Vec::new()
}

pub fn installer_url(loader_key: &str, game_version: &str, loader_version: &str) -> String {
    if loader_key == "forge" {
        let version = if loader_version.starts_with(&format!("{game_version}-")) {
            loader_version.to_string()
        } else {
            format!("{game_version}-{loader_version}")
        };
        return format!("{FORGE_MAVEN}/{version}/forge-{version}-installer.jar");
    }
    if is_legacy_neoforge(game_version) {
        let version = if loader_version.starts_with(&format!("{game_version}-")) {
            loader_version.to_string()
        } else {
            format!("{game_version}-{loader_version}")
        };
        return format!("{NEOFORGE_LEGACY_MAVEN}/{version}/forge-{version}-installer.jar");
    }
    format!("{NEOFORGE_MAVEN}/{loader_version}/neoforge-{loader_version}-installer.jar")
}

pub fn console_java(exe: &str) -> String {
    if exe == "javaw" {
        return "java".to_string();
    }
    let path = Path::new(exe);
    let is_javaw = path
        .file_name()
        .and_then(|name| name.to_str())
        .map(|name| name.to_lowercase() == "javaw.exe")
        .unwrap_or(false);
    if is_javaw {
        if let Some(parent) = path.parent() {
            let candidate = parent.join("java.exe");
            if candidate.is_file() {
                return candidate.to_string_lossy().into_owned();
            }
        }
    }
    exe.to_string()
}

pub fn vanilla_versions(mc_root: &str) -> Vec<String> {
    let mut found = Vec::new();
    for (vid, meta) in versions::list_versions(mc_root) {
        let Ok(text) = fs::read_to_string(&meta) else {
            continue;
        };
        let Ok(data) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        if !truthy(data.get("inheritsFrom")) {
            found.push(vid);
        }
    }
    found
}

pub fn neoforge_runtime_missing(
    version_id: &str,
    mc_root: &str,
    os_name: &str,
    arch: &str,
) -> Vec<String> {
    if versions::neoforge_loader_version(version_id).is_empty() {
        return Vec::new();
    }
    let meta = versions::version_meta(mc_root, version_id);
    let Ok(version_json) = versions::load_version(&meta, mc_root) else {
        return Vec::new();
    };
    let _ = (os_name, arch);
    versions::neoforge_runtime_paths(&version_json, mc_root)
        .into_iter()
        .filter(|path| !Path::new(path).is_file())
        .collect()
}

pub fn find_loader_profile(
    loader_key: &str,
    game_version: &str,
    loader_version: &str,
    mc_root: &str,
    os_name: &str,
    arch: &str,
) -> String {
    let wanted = loader_version.to_lowercase();
    let wanted_base = game_version.to_lowercase();
    for (vid, _meta) in versions::list_versions(mc_root) {
        let low = vid.to_lowercase();
        if loader_key == "forge" && low.contains("neoforge") {
            continue;
        }
        if !low.contains(loader_key) || !low.contains(&wanted) {
            continue;
        }
        let meta = versions::version_meta(mc_root, &vid);
        let Ok(version_json) = versions::load_version(&meta, mc_root) else {
            continue;
        };
        let Ok(data) = serde_json::from_str::<Value>(&version_json) else {
            continue;
        };
        if str_or_empty(data.get("inheritsFrom")).to_lowercase() != wanted_base {
            continue;
        }
        if loader_key == "neoforge"
            && !neoforge_runtime_missing(&vid, mc_root, os_name, arch).is_empty()
        {
            continue;
        }
        return vid;
    }
    String::new()
}
