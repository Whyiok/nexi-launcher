//! Rust port of the launch-critical parts of ``nexi/versions.py``:
//! version JSON loading/merging, rule evaluation, classpath collection and
//! Minecraft command line construction.
//!
//! Zip extraction (``extract_natives``), legacy asset materialising, Java
//! discovery and offline UUID generation stay in Python; the wrapper in
//! ``nexi/versions.py`` passes their results in through a small JSON context.

use regex::Regex;
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

fn parse_json(text: &str) -> Result<Value, String> {
    serde_json::from_str(text).map_err(|err| format!("invalid JSON: {err}"))
}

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

fn path_str(path: &Path) -> String {
    let text = path.to_string_lossy();
    if cfg!(windows) {
        // Python's pathlib renders Windows paths with backslashes even when a
        // segment still carries forward slashes (e.g. from downloads.path).
        text.replace('/', "\\")
    } else {
        text.into_owned()
    }
}

fn version_meta_path(mc_root: &str, version_id: &str) -> PathBuf {
    let folder = Path::new(mc_root).join("versions").join(version_id);
    let meta = folder.join(format!("{version_id}.json"));
    if meta.is_file() {
        return meta;
    }
    if folder.is_dir() {
        if let Ok(entries) = fs::read_dir(&folder) {
            if let Some(first) = entries
                .filter_map(|entry| entry.ok())
                .map(|entry| entry.path())
                .filter(|path| {
                    path.is_file()
                        && path.extension().and_then(|e| e.to_str()) == Some("json")
                })
                .min()
            {
                return first;
            }
        }
    }
    meta
}

pub fn list_versions(mc_root: &str) -> Vec<(String, String)> {
    let root = Path::new(mc_root).join("versions");
    let mut found: Vec<(String, String, String)> = Vec::new();
    let Ok(entries) = fs::read_dir(&root) else {
        return Vec::new();
    };
    for entry in entries.filter_map(|item| item.ok()) {
        let folder = entry.path();
        if !folder.is_dir() {
            continue;
        }
        let dir_name = entry.file_name().to_string_lossy().into_owned();
        let mut meta = folder.join(format!("{dir_name}.json"));
        if !meta.is_file() {
            let candidate = fs::read_dir(&folder)
                .ok()
                .into_iter()
                .flat_map(|iter| iter.filter_map(|item| item.ok()))
                .map(|item| item.path())
                .filter(|path| {
                    path.is_file()
                        && path.extension().and_then(|e| e.to_str()) == Some("json")
                })
                .min();
            match candidate {
                Some(path) => meta = path,
                None => continue,
            }
        }
        let Ok(text) = fs::read_to_string(&meta) else {
            continue;
        };
        let Ok(data) = parse_json(&text) else {
            continue;
        };
        let Some(obj) = data.as_object() else {
            continue;
        };
        if !obj.contains_key("mainClass") && !obj.contains_key("inheritsFrom") {
            continue;
        }
        let id = match obj.get("id") {
            Some(value) => py_str(Some(value)),
            None => dir_name,
        };
        let release = match obj.get("releaseTime") {
            Some(value) if value.is_string() => value.as_str().unwrap_or("").to_string(),
            _ => String::new(),
        };
        found.push((id, path_str(&meta), release));
    }
    found.sort_by(|a, b| b.2.cmp(&a.2));
    found
        .into_iter()
        .map(|(id, meta, _)| (id, meta))
        .collect()
}

pub fn version_meta(mc_root: &str, version_id: &str) -> String {
    path_str(&version_meta_path(mc_root, version_id))
}

pub fn neoforge_loader_version(version_id: &str) -> String {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"(?i)^neoforge-(.+)$").unwrap());
    re.captures(version_id.trim())
        .and_then(|caps| caps.get(1))
        .map(|m| m.as_str().to_string())
        .unwrap_or_default()
}

pub fn fml_argument(version_json: &str, name: &str) -> String {
    let Ok(version) = parse_json(version_json) else {
        return String::new();
    };
    let Some(game) = version
        .get("arguments")
        .and_then(|args| args.get("game"))
        .and_then(Value::as_array)
    else {
        return String::new();
    };
    for (index, item) in game.iter().enumerate() {
        if item.as_str() == Some(name) {
            if let Some(next) = game.get(index + 1) {
                return py_str(Some(next));
            }
        }
    }
    String::new()
}

pub fn neoforge_runtime_paths(version_json: &str, mc_root: &str) -> Vec<String> {
    let Ok(version) = parse_json(version_json) else {
        return Vec::new();
    };
    let raw_id = version.get("id");
    let id = if truthy(raw_id) {
        py_str(raw_id)
    } else {
        String::new()
    };
    let loader = neoforge_loader_version(&id);
    let mc_version = fml_argument(version_json, "--fml.mcVersion");
    let neoform = fml_argument(version_json, "--fml.neoFormVersion");
    if loader.is_empty() || mc_version.is_empty() || neoform.is_empty() {
        return Vec::new();
    }
    let root = Path::new(mc_root).join("libraries");
    let folder = root
        .join("net")
        .join("neoforged")
        .join("neoforge")
        .join(&loader);
    let mut paths: Vec<PathBuf> = ["universal", "client"]
        .iter()
        .map(|classifier| folder.join(format!("neoforge-{loader}-{classifier}.jar")))
        .collect();
    let neoforge = format!("{mc_version}-{neoform}");
    let base = root
        .join("net")
        .join("minecraft")
        .join("client")
        .join(&neoforge);
    for classifier in ["srg", "extra"] {
        paths.push(base.join(format!("client-{neoforge}-{classifier}.jar")));
    }
    paths.iter().map(|path| path_str(path)).collect()
}

fn arg_list(data: &Value, side: &str) -> Vec<Value> {
    data.get("arguments")
        .and_then(Value::as_object)
        .and_then(|args| args.get(side))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

fn load_version_inner(meta: &Path, mc_root: &str) -> Result<Value, String> {
    let text = fs::read_to_string(meta).map_err(|err| format!("could not read {meta:?}: {err}"))?;
    let data = parse_json(&text)?;
    let parent_id = match data.get("inheritsFrom") {
        Some(value) if truthy(Some(value)) => py_str(Some(value)),
        _ => return Ok(data),
    };
    let parent = load_version_inner(&version_meta_path(mc_root, &parent_id), mc_root)?;
    let Some(child_obj) = data.as_object() else {
        return Ok(parent);
    };
    let mut merged: Map<String, Value> = parent.as_object().cloned().unwrap_or_default();
    for key in [
        "id",
        "mainClass",
        "assets",
        "assetIndex",
        "minecraftArguments",
        "javaVersion",
        "jar",
        "logging",
        "complianceLevel",
        "type",
    ] {
        if let Some(value) = child_obj.get(key) {
            merged.insert(key.to_string(), value.clone());
        }
    }
    let mut libraries = parent
        .get("libraries")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    libraries.extend(
        child_obj
            .get("libraries")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default(),
    );
    merged.insert("libraries".to_string(), Value::Array(libraries));
    if !merged.contains_key("jar") {
        merged.insert("jar".to_string(), Value::String(parent_id));
    }
    let parent_has_args = parent
        .as_object()
        .map(|obj| obj.contains_key("arguments"))
        .unwrap_or(false);
    if child_obj.contains_key("arguments") || parent_has_args {
        let mut game = arg_list(&parent, "game");
        game.extend(arg_list(&data, "game"));
        let mut jvm = arg_list(&parent, "jvm");
        jvm.extend(arg_list(&data, "jvm"));
        merged.insert("arguments".to_string(), serde_json::json!({ "game": game, "jvm": jvm }));
    }
    Ok(Value::Object(merged))
}

pub fn load_version(meta_path: &str, mc_root: &str) -> Result<String, String> {
    let data = load_version_inner(Path::new(meta_path), mc_root)?;
    serde_json::to_string(&data).map_err(|err| err.to_string())
}

fn rule_allows_value(
    rules: Option<&Value>,
    features: Option<&Value>,
    os_name: &str,
    arch: &str,
) -> bool {
    let Some(Value::Array(items)) = rules else {
        return true;
    };
    if items.is_empty() {
        return true;
    }
    let empty = Map::new();
    let features_obj = features.and_then(Value::as_object).unwrap_or(&empty);
    let mut allowed = false;
    for rule in items {
        let Some(obj) = rule.as_object() else {
            continue;
        };
        let mut matches = true;
        if let Some(os_req) = obj.get("os").and_then(Value::as_object) {
            if let Some(name) = os_req.get("name") {
                if py_str(Some(name)) != os_name {
                    matches = false;
                }
            }
            if let Some(required) = os_req.get("arch") {
                if py_str(Some(required)) != arch {
                    matches = false;
                }
            }
        }
        if let Some(feat_req) = obj.get("features").and_then(Value::as_object) {
            if !feat_req.is_empty() {
                for (name, value) in feat_req {
                    if features_obj.get(name) != Some(value) {
                        matches = false;
                        break;
                    }
                }
            }
        }
        if matches {
            allowed = obj.get("action").and_then(Value::as_str) == Some("allow");
        }
    }
    allowed
}

pub fn rule_allows(rules_json: &str, features_json: &str, os_name: &str, arch: &str) -> bool {
    let rules = parse_json(rules_json).unwrap_or(Value::Null);
    let features = parse_json(features_json).unwrap_or(Value::Null);
    rule_allows_value(Some(&rules), Some(&features), os_name, arch)
}

fn library_path_buf(name: &str, mc_root: &str) -> PathBuf {
    let parts: Vec<&str> = name.split(':').collect();
    if parts.len() < 3 {
        return Path::new(mc_root).join("libraries").join(name);
    }
    let group = parts[0];
    let artifact = parts[1];
    let version = parts[2];
    let classifier = parts.get(3).copied().unwrap_or("");
    let mut file_name = format!("{artifact}-{version}");
    if !classifier.is_empty() {
        file_name.push('-');
        file_name.push_str(classifier);
    }
    file_name.push_str(".jar");
    Path::new(mc_root)
        .join("libraries")
        .join(group.replace('.', "/"))
        .join(artifact)
        .join(version)
        .join(file_name)
}

pub fn library_path(name: &str, mc_root: &str) -> String {
    path_str(&library_path_buf(name, mc_root))
}

fn classifier(lib: &Value) -> String {
    let name = lib.get("name").and_then(Value::as_str).unwrap_or("");
    let parts: Vec<&str> = name.split(':').collect();
    parts.get(3).copied().unwrap_or("").to_string()
}

fn for_this_machine(lib: &Value, os_name: &str, arch: &str) -> bool {
    let class = classifier(lib);
    if class.is_empty() {
        return true;
    }
    if os_name == "windows" {
        if class.contains("linux") || class.contains("macos") || class.ends_with("-osx") {
            return false;
        }
        if class.ends_with("-x86") && arch != "x86" {
            return false;
        }
        if class.contains("arm64") {
            return false;
        }
    }
    true
}

fn artifact_path(lib: &Value, mc_root: &str) -> Option<PathBuf> {
    let downloads = lib.get("downloads");
    if truthy(downloads) {
        if let Some(artifact) = downloads.and_then(|value| value.get("artifact")) {
            if truthy(Some(artifact)) {
                if let Some(path) = artifact.get("path") {
                    if truthy(Some(path)) {
                        return Some(
                            Path::new(mc_root)
                                .join("libraries")
                                .join(py_str(Some(path))),
                        );
                    }
                }
            }
        }
    }
    if lib.get("name").is_some() && !truthy(lib.get("natives")) {
        return Some(library_path_buf(&py_str(lib.get("name")), mc_root));
    }
    None
}

fn collect_classpath_values(
    version: &Value,
    mc_root: &str,
    os_name: &str,
    arch: &str,
) -> (Vec<String>, Vec<String>) {
    let mut jars: Vec<String> = Vec::new();
    let mut missing: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let libraries = version
        .get("libraries")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    for lib in libraries {
        if !rule_allows_value(lib.get("rules"), None, os_name, arch)
            || !for_this_machine(&lib, os_name, arch)
        {
            continue;
        }
        let Some(path) = artifact_path(&lib, mc_root) else {
            continue;
        };
        let key = path_str(&path);
        if seen.contains(&key) {
            continue;
        }
        seen.insert(key);
        if path.is_file() {
            jars.push(path_str(&path));
        } else {
            missing.push(
                path.file_name()
                    .and_then(|name| name.to_str())
                    .unwrap_or("")
                    .to_string(),
            );
        }
    }
    (jars, missing)
}

pub fn collect_classpath(
    version_json: &str,
    mc_root: &str,
    os_name: &str,
    arch: &str,
) -> (Vec<String>, Vec<String>) {
    let Ok(version) = parse_json(version_json) else {
        return (Vec::new(), Vec::new());
    };
    collect_classpath_values(&version, mc_root, os_name, arch)
}

fn client_jar_value(version: &Value, meta_path: &str, mc_root: &str) -> PathBuf {
    let jar_id = if truthy(version.get("jar")) {
        py_str(version.get("jar"))
    } else if truthy(version.get("id")) {
        py_str(version.get("id"))
    } else {
        String::new()
    };
    let candidate = Path::new(mc_root)
        .join("versions")
        .join(&jar_id)
        .join(format!("{jar_id}.jar"));
    if candidate.is_file() {
        return candidate;
    }
    let sibling = Path::new(meta_path).with_extension("jar");
    if sibling.is_file() {
        return sibling;
    }
    candidate
}

pub fn client_jar(version_json: &str, meta_path: &str, mc_root: &str) -> String {
    let version = parse_json(version_json).unwrap_or(Value::Null);
    path_str(&client_jar_value(&version, meta_path, mc_root))
}

fn expand_arg_pairs(value: &str, variables: &[(String, String)]) -> String {
    let mut text = value.to_string();
    for (key, replacement) in variables {
        text = text.replace(&format!("${{{key}}}"), replacement);
    }
    text
}

pub fn expand_arg(value: &str, pairs_json: &str) -> String {
    let parsed: Value = parse_json(pairs_json).unwrap_or(Value::Array(Vec::new()));
    let variables: Vec<(String, String)> = parsed
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let pair = item.as_array()?;
                    let key = pair.first().map(|v| py_str(Some(v)))?;
                    let value = pair.get(1).map(|v| py_str(Some(v)))?;
                    Some((key, value))
                })
                .collect()
        })
        .unwrap_or_default();
    expand_arg_pairs(value, &variables)
}

fn resolved(
    entry: &Value,
    variables: &[(String, String)],
    os_name: &str,
    arch: &str,
) -> Vec<String> {
    match entry {
        Value::String(text) => vec![expand_arg_pairs(text, variables)],
        Value::Object(obj) => {
            if !rule_allows_value(obj.get("rules"), None, os_name, arch) {
                return Vec::new();
            }
            let values: Vec<&Value> = match obj.get("value") {
                None => Vec::new(),
                Some(Value::Array(items)) => items.iter().collect(),
                Some(other) => vec![other],
            };
            values
                .into_iter()
                .map(|item| expand_arg_pairs(&py_str(Some(item)), variables))
                .collect()
        }
        _ => Vec::new(),
    }
}

fn context_str(context: &Value, key: &str) -> String {
    context.get(key).map(|v| py_str(Some(v))).unwrap_or_default()
}

fn context_args(context: &Value, key: &str) -> Vec<String> {
    context
        .get(key)
        .and_then(Value::as_array)
        .map(|items| items.iter().map(|item| py_str(Some(item))).collect())
        .unwrap_or_default()
}

pub fn build_command(
    version_json: &str,
    meta_path: &str,
    context_json: &str,
) -> Result<(Vec<String>, Vec<String>), String> {
    let version = parse_json(version_json)?;
    let context = parse_json(context_json)?;

    let java_exe = context_str(&context, "java_exe");
    let ram_gb = context
        .get("ram_gb")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let natives = context_str(&context, "natives");
    let assets_root = context_str(&context, "assets_root");
    let game_dir = context_str(&context, "game_dir");
    let kind = context_str(&context, "kind");
    let token = context_str(&context, "token");
    let player_uuid = context_str(&context, "player_uuid");
    let auth_name = context_str(&context, "auth_name");
    let xuid = context_str(&context, "xuid");
    let authlib = context_str(&context, "authlib");
    let extra_args = context_args(&context, "extra_args");
    let java_args = context_args(&context, "java_args");
    let app_name = context_str(&context, "app_name");
    let mc_root = context_str(&context, "mc_root");
    let os_name = context_str(&context, "os_name");
    let arch = context_str(&context, "arch");

    let version_id = match version.as_object().and_then(|obj| obj.get("id")) {
        Some(value) => py_str(Some(value)),
        None => Path::new(meta_path)
            .file_stem()
            .and_then(|stem| stem.to_str())
            .unwrap_or("")
            .to_string(),
    };

    let (mut jars, mut missing) =
        collect_classpath_values(&version, &mc_root, &os_name, &arch);
    let client = client_jar_value(&version, meta_path, &mc_root);
    if !client.is_file() {
        missing.push(
            client
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or("")
                .to_string(),
        );
    }
    jars.push(path_str(&client));
    let separator = if os_name == "windows" { ";" } else { ":" };
    let classpath = jars.join(separator);

    let assets_index = version
        .get("assetIndex")
        .and_then(|index| index.get("id"))
        .filter(|value| truthy(Some(value)))
        .map(|value| py_str(Some(value)))
        .or_else(|| {
            version
                .get("assets")
                .filter(|value| truthy(Some(value)))
                .map(|value| py_str(Some(value)))
        })
        .unwrap_or_default();
    let user_type = match kind.as_str() {
        "ely" => "mojang",
        "offline" => "legacy",
        _ => "msa",
    };
    let version_type = match version.as_object().and_then(|obj| obj.get("type")) {
        Some(value) => py_str(Some(value)),
        None => "release".to_string(),
    };
    let library_dir = path_str(&Path::new(&mc_root).join("libraries"));

    let variables: Vec<(String, String)> = vec![
        ("natives_directory".to_string(), natives.clone()),
        ("launcher_name".to_string(), app_name),
        ("launcher_version".to_string(), "1".to_string()),
        ("classpath".to_string(), classpath.clone()),
        ("auth_player_name".to_string(), auth_name),
        ("version_name".to_string(), version_id),
        ("game_directory".to_string(), game_dir),
        ("assets_root".to_string(), assets_root.clone()),
        ("game_assets".to_string(), assets_root),
        ("assets_index_name".to_string(), assets_index),
        ("auth_uuid".to_string(), player_uuid),
        ("auth_access_token".to_string(), token.clone()),
        ("auth_session".to_string(), token),
        ("user_type".to_string(), user_type.to_string()),
        ("version_type".to_string(), version_type),
        ("user_properties".to_string(), "{}".to_string()),
        ("clientid".to_string(), "0".to_string()),
        ("auth_xuid".to_string(), xuid),
        ("classpath_separator".to_string(), separator.to_string()),
        ("library_directory".to_string(), library_dir),
    ];

    let mut command: Vec<String> = vec![
        java_exe,
        format!("-Xmx{ram_gb}G"),
        format!("-Xms{ram_gb}G"),
    ];
    command.extend(java_args);
    if kind == "ely" && !authlib.is_empty() {
        command.push(format!("-javaagent:{authlib}=ely.by"));
    }
    let has_arguments = version
        .as_object()
        .map(|obj| obj.contains_key("arguments"))
        .unwrap_or(false);
    if has_arguments {
        if let Some(jvm) = version
            .get("arguments")
            .and_then(|args| args.get("jvm"))
            .and_then(Value::as_array)
        {
            for entry in jvm {
                command.extend(resolved(entry, &variables, &os_name, &arch));
            }
        }
    } else {
        command.push(format!("-Djava.library.path={natives}"));
        command.push("-cp".to_string());
        command.push(classpath.clone());
    }

    let client_name = client
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("")
        .to_string();
    for arg in command.iter_mut() {
        if let Some(rest) = arg.strip_prefix("-DignoreList=") {
            let mut entries: Vec<String> = rest
                .split(',')
                .filter(|item| !item.is_empty())
                .map(str::to_string)
                .collect();
            if !entries.iter().any(|item| item == &client_name) {
                entries.push(client_name.clone());
            }
            *arg = format!("-DignoreList={}", entries.join(","));
        }
    }

    let main_class = version
        .as_object()
        .and_then(|obj| obj.get("mainClass"))
        .ok_or_else(|| "The version JSON has no mainClass.".to_string())?;
    command.push(py_str(Some(main_class)));

    if has_arguments {
        if let Some(game) = version
            .get("arguments")
            .and_then(|args| args.get("game"))
            .and_then(Value::as_array)
        {
            for entry in game {
                command.extend(resolved(entry, &variables, &os_name, &arch));
            }
        }
    } else if let Some(legacy) = version.get("minecraftArguments").and_then(Value::as_str) {
        for token in legacy.split_whitespace() {
            command.push(expand_arg_pairs(token, &variables));
        }
    }

    command.extend(extra_args);
    Ok((command, missing))
}

pub fn game_version_of(meta_path: &str) -> String {
    let stem = Path::new(meta_path)
        .file_stem()
        .and_then(|stem| stem.to_str())
        .unwrap_or("")
        .to_string();
    let Ok(text) = fs::read_to_string(meta_path) else {
        return stem;
    };
    let Ok(data) = parse_json(&text) else {
        return stem;
    };
    for key in ["inheritsFrom", "id"] {
        let value = data.get(key);
        if truthy(value) {
            return py_str(value);
        }
    }
    stem
}


fn native_classifier_matches(classifier: &str, os_name: &str, arch: &str) -> bool {
    let Some(rest) = classifier.strip_prefix("natives-") else {
        return false;
    };
    let mut os_part = rest.split('-').next().unwrap_or("");
    if os_part == "macos" {
        os_part = "osx";
    }
    if os_part != os_name {
        return false;
    }
    if os_name == "windows" {
        let tail = &rest["natives-windows".len().min(rest.len())..];
        return if arch == "x64" {
            tail.is_empty() || tail == "-x64"
        } else {
            tail.is_empty() || tail == "-x86"
        };
    }
    if os_name == "linux" {
        let tail = &rest["natives-linux".len().min(rest.len())..];
        return if arch == "x64" {
            tail.is_empty() || tail == "-x64"
        } else {
            tail.is_empty() || tail == "-x86"
        };
    }
    true
}

fn extract_zip_safely(jar: &Path, target: &Path, exclude: &[String]) {
    let Ok(file) = fs::File::open(jar) else {
        return;
    };
    let Ok(mut archive) = zip::ZipArchive::new(file) else {
        return;
    };
    let names: Vec<String> = archive.file_names().map(str::to_string).collect();
    for member in names {
        if member.ends_with('/') || member.starts_with("META-INF") {
            continue;
        }
        if exclude.iter().any(|prefix| member.starts_with(prefix)) {
            continue;
        }
        let mut parts: Vec<&str> = Vec::new();
        let mut unsafe_path = false;
        for part in member.split(['/', '\\']) {
            if part.is_empty() || part == "." || part == ".." {
                continue;
            }
            if part.contains(':') {
                unsafe_path = true;
                break;
            }
            parts.push(part);
        }
        if unsafe_path || parts.is_empty() {
            continue;
        }
        let mut destination = target.to_path_buf();
        for part in &parts {
            destination.push(part);
        }
        let Some(parent) = destination.parent() else {
            continue;
        };
        if fs::create_dir_all(parent).is_err() {
            continue;
        }
        let Ok(mut handle) = archive.by_name(&member) else {
            continue;
        };
        let mut buffer = Vec::new();
        if std::io::Read::read_to_end(&mut handle, &mut buffer).is_err() {
            continue;
        }
        let _ = fs::write(&destination, buffer);
    }
}

pub fn extract_natives(
    version_json: &str,
    version_id: &str,
    mc_root: &str,
    os_name: &str,
    arch: &str,
) -> String {
    let root = Path::new(mc_root);
    let target = root.join("versions").join(version_id).join("natives");
    let _ = fs::create_dir_all(&target);
    let Ok(version) = parse_json(version_json) else {
        return path_str(&target);
    };
    let arch_bits = if arch == "x64" { "64" } else { "32" };
    let libraries = version
        .get("libraries")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    for lib in &libraries {
        if !rule_allows_value(lib.get("rules"), None, os_name, arch) {
            continue;
        }
        let Some(lib_obj) = lib.as_object() else {
            continue;
        };
        let name = lib_obj
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let class = classifier(lib);
        let mut jar: Option<PathBuf> = None;
        if !class.is_empty() && native_classifier_matches(&class, os_name, arch) {
            let artifact_path = lib_obj
                .get("downloads")
                .and_then(|d| d.get("artifact"))
                .and_then(|a| a.get("path"))
                .filter(|p| truthy(Some(p)))
                .map(|p| py_str(Some(p)));
            if let Some(rel) = artifact_path {
                jar = Some(root.join("libraries").join(rel));
            } else if !name.is_empty() {
                jar = Some(library_path_buf(&name, mc_root));
            }
        } else {
            let native_cls = lib_obj
                .get("natives")
                .and_then(Value::as_object)
                .and_then(|map| map.get(os_name))
                .filter(|v| truthy(Some(v)))
                .map(|v| py_str(Some(v)));
            let Some(native_cls) = native_cls else {
                continue;
            };
            let native_cls = native_cls.replace("${arch}", arch_bits);
            let classified_path = lib_obj
                .get("downloads")
                .and_then(|d| d.get("classifiers"))
                .and_then(Value::as_object)
                .and_then(|map| map.get(&native_cls))
                .filter(|v| truthy(Some(v)))
                .and_then(|v| v.get("path"))
                .filter(|p| truthy(Some(p)))
                .map(|p| py_str(Some(p)));
            if let Some(rel) = classified_path {
                jar = Some(root.join("libraries").join(rel));
            } else if !name.is_empty() {
                jar = Some(library_path_buf(&format!("{name}:{native_cls}"), mc_root));
            }
        }
        let Some(jar) = jar else {
            continue;
        };
        if !jar.is_file() {
            continue;
        }
        let exclude: Vec<String> = lib_obj
            .get("extract")
            .and_then(|e| e.get("exclude"))
            .and_then(Value::as_array)
            .map(|items| items.iter().map(|item| py_str(Some(item))).collect())
            .unwrap_or_default();
        extract_zip_safely(&jar, &target, &exclude);
    }
    path_str(&target)
}

fn materialize_assets(objects: &Map<String, Value>, root: &Path, mc_root: &Path) {
    for (name, obj) in objects {
        let parts: Vec<&str> = name
            .split(['/', '\\'])
            .filter(|part| !part.is_empty() && *part != ".")
            .collect();
        if parts.is_empty() || parts.iter().any(|part| *part == "..") {
            continue;
        }
        let digest = obj
            .get("hash")
            .filter(|v| truthy(Some(v)))
            .map(|v| py_str(Some(v)))
            .unwrap_or_default();
        if digest.chars().count() < 2 {
            continue;
        }
        let size_value = obj.get("size").filter(|v| truthy(Some(v))).cloned().unwrap_or(Value::from(0));
        let parsed_size: i64 = match &size_value {
            Value::Number(number) => number.as_i64().unwrap_or_else(|| number.as_f64().map(|f| f as i64).unwrap_or(0)),
            Value::String(text) => match text.trim().parse::<i64>() {
                Ok(value) => value,
                Err(_) => continue,
            },
            Value::Bool(flag) => i64::from(*flag),
            Value::Null => 0,
            other => match py_str(Some(other)).trim().parse::<i64>() {
                Ok(value) => value,
                Err(_) => continue,
            },
        };
        let source = mc_root
            .join("assets")
            .join("objects")
            .join(&digest[..2])
            .join(&digest);
        let mut target = root.to_path_buf();
        for part in &parts {
            target.push(part);
        }
        if target.is_file() {
            if let Ok(meta) = fs::metadata(&target) {
                if meta.len() == parsed_size as u64 {
                    continue;
                }
            }
        }
        let Some(parent) = target.parent() else {
            continue;
        };
        if fs::create_dir_all(parent).is_err() {
            continue;
        }
        let _ = fs::copy(&source, &target);
    }
}

pub fn prepare_legacy_assets(version_json: &str, game_dir: &str, mc_root: &str) -> String {
    let mc = Path::new(mc_root);
    let assets = mc.join("assets");
    let Ok(version) = parse_json(version_json) else {
        return path_str(&assets);
    };
    let index_id = {
        let from_index = version
            .get("assetIndex")
            .and_then(Value::as_object)
            .and_then(|map| map.get("id"))
            .filter(|v| truthy(Some(v)))
            .map(|v| py_str(Some(v)));
        match from_index {
            Some(text) if !text.is_empty() => text,
            _ => version
                .get("assets")
                .filter(|v| truthy(Some(v)))
                .map(|v| py_str(Some(v)))
                .unwrap_or_default(),
        }
    };
    if index_id.is_empty() {
        return path_str(&assets);
    }
    let index_path = assets.join("indexes").join(format!("{index_id}.json"));
    let Ok(text) = fs::read_to_string(&index_path) else {
        return path_str(&assets);
    };
    let Ok(index) = parse_json(&text) else {
        return path_str(&assets);
    };
    let objects = index.get("objects").and_then(Value::as_object);
    let Some(objects) = objects.filter(|map| !map.is_empty()) else {
        return path_str(&assets);
    };
    if truthy(index.get("map_to_resources")) {
        materialize_assets(objects, &Path::new(game_dir).join("resources"), mc);
        return path_str(&assets);
    }
    if truthy(index.get("virtual")) {
        let virtual_root = assets.join("virtual").join(&index_id);
        materialize_assets(objects, &virtual_root, mc);
        return path_str(&virtual_root);
    }
    path_str(&assets)
}

pub fn detect_loader(version_json: &str) -> String {
    let Ok(version) = parse_json(version_json) else {
        return "any".to_string();
    };
    let obj = version.as_object();
    let mut parts: Vec<String> = Vec::new();
    for key in ["id", "inheritsFrom", "jar"] {
        parts.push(match obj.and_then(|map| map.get(key)) {
            Some(value) => py_str(Some(value)),
            None => String::new(),
        });
    }
    if let Some(libs) = version.get("libraries").and_then(Value::as_array) {
        for lib in libs {
            parts.push(match lib.get("name") {
                Some(value) => py_str(Some(value)),
                None => String::new(),
            });
        }
    }
    let blob = parts.join(" ").to_lowercase();
    for loader in ["neoforge", "fabric", "quilt", "forge"] {
        if blob.contains(loader) {
            return loader.to_string();
        }
    }
    "any".to_string()
}

pub fn lib_allowed(lib: &Value, os_name: &str, arch: &str) -> bool {
    rule_allows_value(lib.get("rules"), None, os_name, arch)
        && for_this_machine(lib, os_name, arch)
}
