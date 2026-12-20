//! Rust port of the discovery helpers from ``nexi/java_runtime.py``.
//! Network installation of Mojang runtimes stays in Python.

use serde_json::Value;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;

fn java_runtime_intact(javaw: &Path, windows: bool) -> bool {
    if !javaw.is_file() {
        return false;
    }
    if !windows {
        return true;
    }
    let Some(bin) = javaw.parent() else {
        return false;
    };
    let Some(root) = bin.parent() else {
        return false;
    };
    let lib = root.join("lib");
    if lib.join("jvm.cfg").is_file() {
        return true;
    }
    let Ok(entries) = fs::read_dir(&lib) else {
        return false;
    };
    entries
        .filter_map(|item| item.ok())
        .any(|entry| entry.path().join("jvm.cfg").is_file())
}

pub fn is_intact(javaw: &str, os_name: &str) -> bool {
    java_runtime_intact(Path::new(javaw), os_name == "windows")
}

fn pathext() -> Vec<String> {
    env::var("PATHEXT")
        .unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".to_string())
        .split(';')
        .filter(|item| !item.is_empty())
        .map(str::to_string)
        .collect()
}

fn candidate_exists(path: &Path) -> bool {
    path.is_file()
}

pub fn which(command: &str, windows: bool) -> Option<String> {
    if command.is_empty() {
        return None;
    }
    let path_var = env::var_os("PATH")?;
    let sep = if windows { ';' } else { ':' };
    for directory in env::split_paths(&path_var) {
        if windows {
            let exts = pathext();
            let has_ext = Path::new(command)
                .extension()
                .map(|ext| {
                    let ext = format!(".{}", ext.to_string_lossy().to_lowercase());
                    exts.iter().any(|item| item.to_lowercase() == ext)
                })
                .unwrap_or(false);
            if has_ext {
                let candidate = directory.join(command);
                if candidate_exists(&candidate) {
                    return Some(candidate.to_string_lossy().into_owned());
                }
            } else {
                for ext in &exts {
                    let candidate = directory.join(format!("{command}{ext}"));
                    if candidate_exists(&candidate) {
                        return Some(candidate.to_string_lossy().into_owned());
                    }
                }
            }
        } else {
            let candidate = directory.join(command);
            if candidate_exists(&candidate) {
                return Some(candidate.to_string_lossy().into_owned());
            }
        }
    }
    let _ = sep;
    None
}

fn find_first_matching(root: &Path, target: &str, windows: bool) -> Option<PathBuf> {
    if !root.is_dir() {
        return None;
    }
    let Ok(entries) = fs::read_dir(root) else {
        return None;
    };
    for entry in entries.filter_map(|item| item.ok()) {
        let path = entry.path();
        if path.is_dir() {
            if let Some(found) = find_first_matching(&path, target, windows) {
                return Some(found);
            }
        } else if path.is_file()
            && entry.file_name().to_string_lossy() == target
            && java_runtime_intact(&path, windows)
        {
            return Some(path);
        }
    }
    None
}

fn runtime_root(version: &Value, mc_root: &Path) -> Option<PathBuf> {
    let component = version
        .get("javaVersion")
        .and_then(Value::as_object)
        .and_then(|map| map.get("component"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if component.is_empty() {
        return None;
    }
    Some(mc_root.join("runtime").join(component))
}

pub fn runtime_java_path(version_json: &str, mc_root: &str, os_name: &str) -> String {
    let windows = os_name == "windows";
    let Ok(version) = serde_json::from_str::<Value>(version_json) else {
        return String::new();
    };
    let Some(runtime) = runtime_root(&version, Path::new(mc_root)) else {
        return String::new();
    };
    if !runtime.is_dir() {
        return String::new();
    }
    let names: &[&str] = if windows {
        &["javaw.exe", "java.exe"]
    } else {
        &["java"]
    };
    for name in names {
        if let Some(found) = find_first_matching(&runtime, name, windows) {
            return found.to_string_lossy().into_owned();
        }
    }
    String::new()
}

pub fn java_executable(
    version_json: &str,
    mc_root: &str,
    override_path: &str,
    os_name: &str,
) -> String {
    if !override_path.is_empty() {
        return override_path.to_string();
    }
    let windows = os_name == "windows";
    let Ok(version) = serde_json::from_str::<Value>(version_json) else {
        return String::new();
    };
    if let Some(runtime) = runtime_root(&version, Path::new(mc_root)) {
        if runtime.is_dir() {
            let names: &[&str] = if windows {
                &["javaw.exe", "java.exe"]
            } else {
                &["java"]
            };
            for name in names {
                if let Some(found) = find_first_matching(&runtime, name, windows) {
                    return found.to_string_lossy().into_owned();
                }
            }
        }
    }
    if let Some(found) = which("javaw", windows).or_else(|| which("java", windows)) {
        return found;
    }
    if windows {
        "javaw".to_string()
    } else {
        "java".to_string()
    }
}

pub fn java_platform_key(os_name: &str, arch: &str, machine: &str) -> String {
    let machine = machine.to_lowercase();
    if os_name == "windows" {
        if machine == "arm64" || machine == "aarch64" {
            return "windows-arm64".to_string();
        }
        return if arch == "x86" {
            "windows-x86".to_string()
        } else {
            "windows-x64".to_string()
        };
    }
    if os_name == "osx" {
        return if machine == "arm64" || machine == "aarch64" {
            "mac-os-arm64".to_string()
        } else {
            "mac-os".to_string()
        };
    }
    if arch == "x86" {
        "linux-i386".to_string()
    } else {
        "linux".to_string()
    }
}

pub fn system_java_major(os_name: &str) -> i64 {
    let windows = os_name == "windows";
    let Some(exe) = which("java", windows) else {
        return 0;
    };
    let mut command = Command::new(exe);
    command.arg("-version");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let Ok(output) = command.output() else {
        return 0;
    };
    let text = String::from_utf8_lossy(&output.stderr);
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    let re = RE.get_or_init(|| regex::Regex::new(r#"version "(\d+)(?:\.(\d+))?"#).unwrap());
    let Some(caps) = re.captures(&text) else {
        return 0;
    };
    let Some(first) = caps.get(1).and_then(|m| m.as_str().parse::<i64>().ok()) else {
        return 0;
    };
    if first == 1 {
        if let Some(second) = caps.get(2).and_then(|m| m.as_str().parse::<i64>().ok()) {
            return second;
        }
    }
    first
}
