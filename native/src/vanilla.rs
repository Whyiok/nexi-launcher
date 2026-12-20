//! Pure parts of ``nexi/vanilla.py``: library/asset download jobs.

use crate::loaders;
use crate::versions;
use serde_json::Value;
use std::path::Path;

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

const MOJANG_LIBRARIES: &str = "https://libraries.minecraft.net";

pub fn library_downloads(
    version_json: &str,
    mc_root: &str,
    os_name: &str,
    arch: &str,
) -> Vec<(String, String, Option<i64>, String)> {
    let mc = Path::new(mc_root);
    let Ok(data) = serde_json::from_str::<Value>(version_json) else {
        return Vec::new();
    };
    let mut jobs = Vec::new();
    let libraries = data
        .get("libraries")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    for lib in &libraries {
        if !versions::lib_allowed(lib, os_name, arch) {
            continue;
        }
        let Some(lib_obj) = lib.as_object() else {
            continue;
        };
        let downloads = lib_obj.get("downloads").and_then(Value::as_object);
        let artifact = downloads.and_then(|d| d.get("artifact"));
        let name = lib_obj.get("name").map(|v| py_str(Some(v))).unwrap_or_default();
        let artifact_url = artifact
            .and_then(|a| a.get("url"))
            .filter(|v| truthy(Some(v)))
            .map(|v| py_str(Some(v)));
        if let Some(url) = artifact_url {
            let mut relative = artifact
                .and_then(|a| a.get("path"))
                .filter(|v| truthy(Some(v)))
                .map(|v| py_str(Some(v)))
                .unwrap_or_default();
            if relative.is_empty() && !name.is_empty() {
                relative = loaders::maven_path(&name);
            }
            if !relative.is_empty() {
                let target = mc.join("libraries").join(&relative);
                let size = artifact
                    .and_then(|a| a.get("size"))
                    .filter(|v| !matches!(v, Value::Null))
                    .and_then(|v| v.as_i64());
                let sha1 = artifact
                    .and_then(|a| a.get("sha1"))
                    .map(|v| py_str(Some(v)))
                    .unwrap_or_default();
                jobs.push((
                    url,
                    target.to_string_lossy().into_owned(),
                    size,
                    sha1,
                ));
            }
        } else if !name.is_empty()
            && !truthy(lib_obj.get("natives"))
            && !truthy(downloads.and_then(|d| d.get("classifiers")))
        {
            let base = lib_obj
                .get("url")
                .filter(|v| truthy(Some(v)))
                .map(|v| py_str(Some(v)))
                .unwrap_or_else(|| MOJANG_LIBRARIES.to_string());
            let base = base.trim_end_matches('/').to_string();
            let relative = loaders::maven_path(&name);
            let target = mc.join("libraries").join(&relative);
            jobs.push((
                format!("{}/{}", base, relative),
                target.to_string_lossy().into_owned(),
                None,
                String::new(),
            ));
        }

        let native_key = lib_obj
            .get("natives")
            .and_then(Value::as_object)
            .and_then(|map| map.get(os_name))
            .filter(|v| truthy(Some(v)))
            .map(|v| py_str(Some(v)));
        if let Some(mut native_key) = native_key {
            if !name.is_empty() {
                native_key = native_key.replace(
                    "${arch}",
                    if arch == "x64" { "64" } else { "32" },
                );
                let info = downloads
                    .and_then(|d| d.get("classifiers"))
                    .and_then(Value::as_object)
                    .and_then(|map| map.get(&native_key));
                let info_url = info
                    .and_then(|i| i.get("url"))
                    .filter(|v| truthy(Some(v)))
                    .map(|v| py_str(Some(v)));
                if let (Some(url), Some(info)) = (info_url, info) {
                    let relative = info
                        .get("path")
                        .filter(|v| truthy(Some(v)))
                        .map(|v| py_str(Some(v)))
                        .unwrap_or_else(|| {
                            loaders::maven_path(&format!("{}:{}", name, native_key))
                        });
                    let target = mc.join("libraries").join(&relative);
                    let size = info
                        .get("size")
                        .filter(|v| !matches!(v, Value::Null))
                        .and_then(|v| v.as_i64());
                    let sha1 = info
                        .get("sha1")
                        .map(|v| py_str(Some(v)))
                        .unwrap_or_default();
                    jobs.push((url, target.to_string_lossy().into_owned(), size, sha1));
                }
            }
        }
    }
    jobs
}
