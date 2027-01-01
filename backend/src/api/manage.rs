//! Server bookmarks, world management, pack order and modpack updates
//! (port of ``nexi/api/manage.py``).

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use rayon::prelude::*;
use serde_json::{json, Map, Value};

use crate::state::{self, AppState};
use crate::util;

use super::{arg, arg_str};

const WORLD_ARCHIVE_SUFFIXES: [&str; 3] = [".zip", ".rar", ".7z"];
const WORLD_UPLOAD_LIMIT: usize = 128 * 1024 * 1024;

fn str_of(value: Option<&Value>) -> String {
    util::str_of(value)
}

fn as_int(value: Option<&Value>) -> i64 {
    match value {
        Some(Value::Number(number)) => number
            .as_i64()
            .or_else(|| number.as_f64().map(|f| f as i64))
            .unwrap_or(0),
        Some(Value::String(text)) => text.trim().parse::<f64>().unwrap_or(0.0) as i64,
        Some(Value::Bool(true)) => 1,
        _ => 0,
    }
}

fn now_nanos() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

fn stamp() -> String {
    chrono::Local::now().format("%Y%m%d-%H%M%S").to_string()
}

fn profile(state: &Arc<AppState>, slug: &str) -> Option<Value> {
    let core = state.core.lock().unwrap();
    if slug.is_empty() {
        return core
            .active_instance_index()
            .map(|index| core.instances[index].clone());
    }
    core.instances
        .iter()
        .find(|item| str_of(item.get("_slug")) == slug)
        .cloned()
}

fn game_dir(instance: &Value) -> PathBuf {
    PathBuf::from(str_of(instance.get("_root"))).join("minecraft")
}

fn root_dir(instance: &Value) -> PathBuf {
    PathBuf::from(str_of(instance.get("_root")))
}

fn unique_folder(folder: &Path, name: &str) -> PathBuf {
    let mut target = folder.join(name);
    if !target.exists() {
        return target;
    }
    for index in 2..1000 {
        target = folder.join(format!("{name} ({index})"));
        if !target.exists() {
            return target;
        }
    }
    target
}

fn valid_world_name(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && Path::new(name).file_name().and_then(|n| n.to_str()) == Some(name)
        && !name.contains('\0')
}

fn copy_dir_all(source: &Path, target: &Path) -> io::Result<()> {
    fs::create_dir_all(target)?;
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let path = entry.path();
        let dest = target.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_dir_all(&path, &dest)?;
        } else {
            fs::copy(&path, &dest)?;
        }
    }
    Ok(())
}

fn remove_path(path: &Path) -> io::Result<()> {
    if path.is_dir() {
        fs::remove_dir_all(path)
    } else if path.exists() {
        fs::remove_file(path)
    } else {
        Ok(())
    }
}

fn move_path(source: &Path, target: &Path) -> io::Result<()> {
    match fs::rename(source, target) {
        Ok(()) => Ok(()),
        Err(_) => {
            if source.is_dir() {
                copy_dir_all(source, target)?;
                fs::remove_dir_all(source)
            } else {
                fs::copy(source, target)?;
                fs::remove_file(source)
            }
        }
    }
}

fn collect_files(folder: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(folder) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_files(&path, out);
        } else if path.is_file() {
            out.push(path);
        }
    }
}

// -- servers ------------------------------------------------------------------

fn split_address(address: &str) -> (String, i64) {
    crate::extras::serverlist_split_address(address)
}

fn servers_list(state: &Arc<AppState>, args: &[Value]) -> Value {
    let slug = arg_str(args, 0);
    let Some(instance) = profile(state, &slug) else {
        return json!({"ok": false, "error": "Select a profile first."});
    };
    let path = game_dir(&instance).join("servers.dat");
    let text = crate::serverlist::read_servers(&path.to_string_lossy());
    let entries: Value = serde_json::from_str(&text).unwrap_or_else(|_| json!([]));
    json!({
        "ok": true,
        "servers": entries,
        "path": path.to_string_lossy(),
    })
}

fn servers_ping(args: &[Value]) -> Value {
    let mut addresses: Vec<String> = Vec::new();
    if let Some(Value::Array(items)) = arg(args, 0) {
        for item in items {
            let address = match item {
                Value::Object(map) => str_of(map.get("ip")).trim().to_string(),
                Value::String(text) => text.trim().to_string(),
                _ => String::new(),
            };
            if !address.is_empty() {
                addresses.push(address);
            }
        }
    }
    if addresses.is_empty() {
        return json!({"ok": true, "results": []});
    }
    let results: Vec<Value> = addresses
        .par_iter()
        .map(|address| {
            let (host, port) = split_address(address);
            if host.is_empty() {
                return json!({
                    "online": false,
                    "motd": "",
                    "latency": 0,
                    "players_online": 0,
                    "players_max": 0,
                    "version": "",
                });
            }
            let text = crate::serverlist::ping(&host, port, 4000);
            serde_json::from_str::<Value>(&text).unwrap_or_else(|_| {
                json!({
                    "online": false,
                    "motd": "",
                    "latency": 0,
                    "players_online": 0,
                    "players_max": 0,
                    "version": "",
                })
            })
        })
        .collect();
    json!({"ok": true, "results": results})
}

fn servers_save(state: &Arc<AppState>, args: &[Value]) -> Value {
    let slug = arg_str(args, 0);
    let Some(instance) = profile(state, &slug) else {
        return json!({"ok": false, "error": "Select a profile first."});
    };
    let mut clean: Vec<Value> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    if let Some(Value::Array(items)) = arg(args, 1) {
        for item in items {
            let Some(map) = item.as_object() else {
                continue;
            };
            let ip: String = str_of(map.get("ip")).trim().chars().take(200).collect();
            let (host, _port) = split_address(&ip);
            if host.is_empty() {
                return json!({
                    "ok": false,
                    "error": format!("'{ip}' is not a valid server address."),
                });
            }
            let key = ip.to_lowercase();
            if !seen.insert(key) {
                continue;
            }
            let raw_name = str_of(map.get("name"));
            let name: String = raw_name
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .chars()
                .take(120)
                .collect();
            let icon = str_of(map.get("icon"));
            clean.push(json!({
                "name": if name.is_empty() { ip.clone() } else { name },
                "ip": ip,
                "icon": icon,
                "acceptTextures": util::truthy(map.get("acceptTextures")),
            }));
        }
    }
    let path = game_dir(&instance).join("servers.dat");
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    match crate::serverlist::write_servers(
        &path.to_string_lossy(),
        &Value::Array(clean.clone()).to_string(),
    ) {
        Ok(_) => {
            crate::logging::info(
                "manage",
                &format!("Saved {} server(s) to {}", clean.len(), path.display()),
            );
            json!({
                "ok": true,
                "servers": clean,
                "path": path.to_string_lossy(),
                "message": format!("Saved {} server(s).", clean.len()),
            })
        }
        Err(error) => json!({
            "ok": false,
            "error": format!("Could not write servers.dat: {error}"),
        }),
    }
}

// -- worlds -------------------------------------------------------------------

fn world_backup(instance: &Value, world: &str) -> Value {
    let game = game_dir(instance);
    let source = game.join("saves").join(world);
    let backups = root_dir(instance).join("backups");
    let _ = fs::create_dir_all(&backups);
    let target = backups.join(format!(
        "world-{}-{}.zip",
        crate::text_utils::safe_filename(world),
        stamp()
    ));
    let mut paths = Vec::new();
    collect_files(&source, &mut paths);
    let build = (|| -> Result<usize, String> {
        let file = fs::File::create(&target).map_err(|e| e.to_string())?;
        let mut archive = zip::ZipWriter::new(file);
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        let mut count = 0usize;
        for path in &paths {
            let Ok(relative) = path.strip_prefix(&source) else {
                continue;
            };
            let rel = relative
                .components()
                .map(|part| part.as_os_str().to_string_lossy().to_string())
                .collect::<Vec<_>>()
                .join("/");
            if rel.is_empty() {
                continue;
            }
            archive
                .start_file(format!("saves/{world}/{rel}"), options)
                .map_err(|e| e.to_string())?;
            let mut input = fs::File::open(path).map_err(|e| e.to_string())?;
            io::copy(&mut input, &mut archive).map_err(|e| e.to_string())?;
            count += 1;
        }
        archive.finish().map_err(|e| e.to_string())?;
        Ok(count)
    })();
    match build {
        Ok(files) => json!({
            "ok": true,
            "message": format!("Backed up \"{world}\" ({files} file(s))."),
            "archive": target.file_name().and_then(|n| n.to_str()).unwrap_or(""),
        }),
        Err(error) => {
            let _ = fs::remove_file(&target);
            json!({"ok": false, "error": error})
        }
    }
}

fn world_action(state: &Arc<AppState>, args: &[Value]) -> Value {
    let slug = arg_str(args, 0);
    let action = arg_str(args, 1).to_lowercase();
    let world = arg_str(args, 2);
    let name = arg_str(args, 3);
    let Some(instance) = profile(state, &slug) else {
        return json!({"ok": false, "error": "Select a profile first."});
    };
    let saves = game_dir(&instance).join("saves");
    if !valid_world_name(&world) || !saves.join(&world).is_dir() {
        return json!({"ok": false, "error": "That world no longer exists."});
    }
    let source = saves.join(&world);
    let outcome = (|| -> Result<Value, String> {
        match action.as_str() {
            "delete" => {
                let trash = root_dir(&instance).join("backups").join("deleted-worlds");
                fs::create_dir_all(&trash).map_err(|e| e.to_string())?;
                let target = unique_folder(&trash, &format!("{world}-{}", stamp()));
                move_path(&source, &target).map_err(|e| e.to_string())?;
                Ok(json!({
                    "ok": true,
                    "message": format!(
                        "Deleted \"{world}\" — a copy is in backups/deleted-worlds."
                    ),
                }))
            }
            "rename" => {
                let new_name: String = name.split_whitespace().collect::<Vec<_>>().join(" ");
                if !valid_world_name(&new_name) {
                    return Ok(json!({"ok": false, "error": "Enter a valid world name."}));
                }
                if new_name == world {
                    return Ok(json!({"ok": true, "message": "The name is unchanged."}));
                }
                let target = saves.join(&new_name);
                if target.exists() {
                    return Ok(json!({
                        "ok": false,
                        "error": "A world with that name already exists.",
                    }));
                }
                fs::rename(&source, &target).map_err(|e| e.to_string())?;
                Ok(json!({
                    "ok": true,
                    "world": new_name,
                    "message": format!("Renamed \"{world}\" to \"{new_name}\"."),
                }))
            }
            "duplicate" => {
                let mut new_name: String =
                    name.split_whitespace().collect::<Vec<_>>().join(" ");
                if !valid_world_name(&new_name) {
                    new_name = format!("{world} (copy)");
                }
                let target = unique_folder(&saves, &new_name);
                copy_dir_all(&source, &target).map_err(|e| e.to_string())?;
                let target_name = target
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or(&new_name)
                    .to_string();
                Ok(json!({
                    "ok": true,
                    "world": target_name,
                    "message": format!("Duplicated \"{world}\" as \"{target_name}\"."),
                }))
            }
            "backup" => Ok(world_backup(&instance, &world)),
            "open" => {
                util::open_in_system(&source);
                Ok(json!({"ok": true, "path": source.to_string_lossy()}))
            }
            _ => Ok(json!({"ok": false, "error": "Unknown world action."})),
        }
    })();
    match outcome {
        Ok(value) => value,
        Err(error) => json!({"ok": false, "error": error}),
    }
}

fn world_backups(state: &Arc<AppState>, args: &[Value]) -> Value {
    let slug = arg_str(args, 0);
    let Some(instance) = profile(state, &slug) else {
        return json!({"ok": false, "error": "Select a profile first."});
    };
    let folder = root_dir(&instance).join("backups");
    let mut paths: Vec<PathBuf> = Vec::new();
    if folder.is_dir() {
        if let Ok(entries) = fs::read_dir(&folder) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.extension().and_then(|e| e.to_str()) == Some("zip") {
                    paths.push(path);
                }
            }
        }
    }
    paths.sort_by(|a, b| b.file_name().cmp(&a.file_name()));
    let mut entries: Vec<Value> = Vec::new();
    for path in paths {
        let Ok(file) = fs::File::open(&path) else {
            continue;
        };
        let Ok(metadata) = path.metadata() else {
            continue;
        };
        let Ok(mut archive) = zip::ZipArchive::new(file) else {
            continue;
        };
        let mut worlds: Vec<String> = Vec::new();
        for index in 0..archive.len() {
            let Ok(entry) = archive.by_index(index) else {
                continue;
            };
            let name = entry.name().replace('\\', "/");
            let parts: Vec<&str> = name.split('/').collect();
            if parts.len() >= 3 && parts[0] == "saves" && !parts[1].is_empty() {
                worlds.push(parts[1].to_string());
            }
        }
        worlds.sort();
        worlds.dedup();
        if worlds.is_empty() {
            continue;
        }
        let modified = metadata
            .modified()
            .ok()
            .map(|time| {
                let dt: chrono::DateTime<chrono::Local> = time.into();
                dt.format("%Y-%m-%dT%H:%M").to_string()
            })
            .unwrap_or_default();
        entries.push(json!({
            "archive": path.file_name().and_then(|n| n.to_str()).unwrap_or(""),
            "size": metadata.len(),
            "modified": modified,
            "worlds": worlds,
        }));
        if entries.len() >= 60 {
            break;
        }
    }
    json!({"ok": true, "backups": entries})
}

fn world_restore(state: &Arc<AppState>, args: &[Value]) -> Value {
    let slug = arg_str(args, 0);
    let archive_arg = arg_str(args, 1);
    let wanted = arg_str(args, 2);
    let Some(instance) = profile(state, &slug) else {
        return json!({"ok": false, "error": "Select a profile first."});
    };
    let backups = root_dir(&instance).join("backups");
    let name = Path::new(&archive_arg)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("");
    let source = backups.join(name);
    if name.is_empty() || !source.is_file() {
        return json!({"ok": false, "error": "That backup no longer exists."});
    }
    let saves = game_dir(&instance).join("saves");
    let _ = fs::create_dir_all(&saves);
    let outcome = (|| -> Result<Vec<String>, String> {
        let file = fs::File::open(&source).map_err(|e| e.to_string())?;
        let mut archive_file = zip::ZipArchive::new(file).map_err(|e| e.to_string())?;
        let mut found: Vec<String> = Vec::new();
        for index in 0..archive_file.len() {
            let entry = archive_file.by_index(index).map_err(|e| e.to_string())?;
            let member = entry.name().replace('\\', "/");
            let parts: Vec<&str> = member.split('/').collect();
            if parts.len() >= 3 && parts[0] == "saves" && !parts[1].is_empty() {
                let world_name = parts[1].to_string();
                if !found.contains(&world_name) {
                    found.push(world_name);
                }
            }
        }
        found.sort();
        if !wanted.is_empty() {
            found.retain(|item| item == &wanted);
        }
        if found.is_empty() {
            return Err("This backup has no worlds to restore.".to_string());
        }
        let mut restored = Vec::new();
        for world_name in found {
            let target = unique_folder(&saves, &world_name);
            let _ = fs::create_dir_all(&target);
            let target_text = target.to_string_lossy().to_string();
            let prefix = format!("saves/{world_name}/");
            for index in 0..archive_file.len() {
                let mut entry = archive_file.by_index(index).map_err(|e| e.to_string())?;
                let member = entry.name().replace('\\', "/");
                if !member.starts_with(&prefix) {
                    continue;
                }
                let rest = &member[prefix.len()..];
                if rest.is_empty() || rest.ends_with('/') {
                    continue;
                }
                let full = crate::modpacks::zip_member_target(&target_text, rest);
                if full.is_empty() {
                    continue;
                }
                let path = PathBuf::from(full);
                if let Some(parent) = path.parent() {
                    let _ = fs::create_dir_all(parent);
                }
                let mut out = fs::File::create(&path).map_err(|e| e.to_string())?;
                io::copy(&mut entry, &mut out).map_err(|e| e.to_string())?;
            }
            restored.push(
                target
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or(&world_name)
                    .to_string(),
            );
        }
        Ok(restored)
    })();
    match outcome {
        Ok(restored) => json!({
            "ok": true,
            "worlds": restored,
            "message": format!("Restored: {}", restored.join(", ")),
        }),
        Err(error) => json!({"ok": false, "error": error}),
    }
}

fn world_export(state: &Arc<AppState>, args: &[Value]) -> Value {
    let slug = arg_str(args, 0);
    let world = arg_str(args, 1);
    let Some(instance) = profile(state, &slug) else {
        return json!({"ok": false, "error": "Select a profile first."});
    };
    let source = game_dir(&instance).join("saves").join(&world);
    if !valid_world_name(&world) || !source.is_dir() {
        return json!({"ok": false, "error": "That world no longer exists."});
    }
    let picked = match super::profiles_extra::pick_save(
        "Export world",
        &[("Zip archive", "*.zip")],
        "zip",
        &format!("{world}.zip"),
        "",
    ) {
        Ok(path) => path,
        Err(error) => return json!({"ok": false, "error": error}),
    };
    if picked.trim().is_empty() {
        return json!({"ok": false, "cancelled": true});
    }
    let mut target = PathBuf::from(picked);
    if util::suffix_lower(&target) != ".zip" {
        target.set_extension("zip");
    }
    let build = (|| -> Result<(), String> {
        let file = fs::File::create(&target).map_err(|e| e.to_string())?;
        let mut archive = zip::ZipWriter::new(file);
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        let mut paths = Vec::new();
        collect_files(&source, &mut paths);
        for path in &paths {
            let Ok(relative) = path.strip_prefix(&source) else {
                continue;
            };
            let rel = relative
                .components()
                .map(|part| part.as_os_str().to_string_lossy().to_string())
                .collect::<Vec<_>>()
                .join("/");
            if rel.is_empty() {
                continue;
            }
            archive
                .start_file(format!("saves/{world}/{rel}"), options)
                .map_err(|e| e.to_string())?;
            let mut input = fs::File::open(path).map_err(|e| e.to_string())?;
            io::copy(&mut input, &mut archive).map_err(|e| e.to_string())?;
        }
        archive.finish().map_err(|e| e.to_string())?;
        Ok(())
    })();
    match build {
        Ok(()) => json!({
            "ok": true,
            "message": format!("Exported \"{world}\" to {}.", target.display()),
        }),
        Err(error) => json!({"ok": false, "error": error}),
    }
}

fn extract_zip_prefix(source: &Path, prefix: &str, target: &Path) -> Result<(), String> {
    let file = fs::File::open(source).map_err(|e| e.to_string())?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| e.to_string())?;
    let prefix = if prefix.is_empty() || prefix.ends_with('/') {
        prefix.to_string()
    } else {
        format!("{prefix}/")
    };
    let target_text = target.to_string_lossy().to_string();
    for index in 0..archive.len() {
        let mut entry = archive.by_index(index).map_err(|e| e.to_string())?;
        let member = entry.name().replace('\\', "/");
        let rest = if prefix.is_empty() {
            member.as_str()
        } else if let Some(value) = member.strip_prefix(&prefix) {
            value
        } else {
            continue;
        };
        if rest.is_empty() || rest.ends_with('/') {
            continue;
        }
        let full = crate::modpacks::zip_member_target(&target_text, rest);
        if full.is_empty() {
            continue;
        }
        let path = PathBuf::from(full);
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let mut out = fs::File::create(&path).map_err(|e| e.to_string())?;
        io::copy(&mut entry, &mut out).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn import_world_zip(instance: &Value, source: &Path) -> Result<Vec<String>, String> {
    let saves = game_dir(instance).join("saves");
    fs::create_dir_all(&saves).map_err(|e| e.to_string())?;
    let file = fs::File::open(source).map_err(|e| e.to_string())?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| e.to_string())?;
    let mut names: Vec<String> = Vec::new();
    for index in 0..archive.len() {
        if let Ok(entry) = archive.by_index(index) {
            names.push(entry.name().replace('\\', "/"));
        }
    }
    let mut worlds: Vec<String> = Vec::new();
    for name in &names {
        let parts: Vec<&str> = name.split('/').collect();
        if parts.len() >= 3 && parts[0] == "saves" && !parts[1].is_empty() {
            if !worlds.contains(&parts[1].to_string()) {
                worlds.push(parts[1].to_string());
            }
        }
    }
    worlds.sort();
    let mut restored = Vec::new();
    if !worlds.is_empty() {
        for name in worlds {
            let target = unique_folder(&saves, &name);
            extract_zip_prefix(source, &format!("saves/{name}"), &target)?;
            restored.push(
                target
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or(&name)
                    .to_string(),
            );
        }
    } else if names.iter().any(|name| name == "level.dat") {
        let stem = source
            .file_stem()
            .and_then(|n| n.to_str())
            .filter(|n| !n.is_empty())
            .unwrap_or("World");
        let target = unique_folder(&saves, stem);
        extract_zip_prefix(source, "", &target)?;
        restored.push(
            target
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(stem)
                .to_string(),
        );
    } else {
        let mut tops: HashSet<String> = HashSet::new();
        for name in &names {
            if let Some((top, _)) = name.split_once('/') {
                if !top.is_empty() {
                    tops.insert(top.to_string());
                }
            }
        }
        if tops.len() == 1 {
            let top = tops.into_iter().next().unwrap();
            if names.iter().any(|name| name == &format!("{top}/level.dat")) {
                let target = unique_folder(&saves, &top);
                extract_zip_prefix(source, &top, &target)?;
                restored.push(
                    target
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or(&top)
                        .to_string(),
                );
            }
        }
    }
    if restored.is_empty() {
        return Err("This archive does not contain a world.".to_string());
    }
    Ok(restored)
}

fn import_world_from_folder(
    saves: &Path,
    folder: &Path,
    fallback: &str,
) -> Result<Vec<String>, String> {
    fs::create_dir_all(saves).map_err(|e| e.to_string())?;
    let mut restored: Vec<String> = Vec::new();
    let nested = folder.join("saves");
    if nested.is_dir() {
        let mut worlds: Vec<PathBuf> = fs::read_dir(&nested)
            .map(|entries| {
                entries
                    .flatten()
                    .map(|entry| entry.path())
                    .filter(|path| path.is_dir() && path.join("level.dat").is_file())
                    .collect()
            })
            .unwrap_or_default();
        worlds.sort_by(|a, b| {
            a.file_name()
                .map(|n| n.to_string_lossy().to_lowercase())
                .cmp(&b.file_name().map(|n| n.to_string_lossy().to_lowercase()))
        });
        for world in worlds {
            let name = world
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("World")
                .to_string();
            let target = unique_folder(saves, &name);
            move_path(&world, &target).map_err(|e| e.to_string())?;
            restored.push(
                target
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or(&name)
                    .to_string(),
            );
        }
    }
    if restored.is_empty() && folder.join("level.dat").is_file() {
        let target = unique_folder(saves, fallback);
        move_path(folder, &target).map_err(|e| e.to_string())?;
        restored.push(
            target
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(fallback)
                .to_string(),
        );
    }
    if restored.is_empty() {
        let tops: Vec<PathBuf> = fs::read_dir(folder)
            .map(|entries| {
                entries
                    .flatten()
                    .map(|entry| entry.path())
                    .filter(|path| path.is_dir())
                    .collect()
            })
            .unwrap_or_default();
        if tops.len() == 1 && tops[0].join("level.dat").is_file() {
            let name = tops[0]
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(fallback)
                .to_string();
            let target = unique_folder(saves, &name);
            move_path(&tops[0], &target).map_err(|e| e.to_string())?;
            restored.push(
                target
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or(&name)
                    .to_string(),
            );
        }
    }
    if restored.is_empty() {
        return Err("This archive does not contain a world.".to_string());
    }
    Ok(restored)
}

pub(crate) fn extract_archive_bsdtar(source: &Path, target: &Path) -> Result<(), String> {
    let mut command = Command::new("tar");
    command
        .args(["-xf"])
        .arg(source)
        .arg("-C")
        .arg(target)
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    let output = command.output().map_err(|e| {
        format!("No unpacker is available for this archive ({e}).")
    })?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let lines: Vec<&str> = stderr.lines().map(|l| l.trim()).filter(|l| !l.is_empty()).collect();
        let reason = lines.last().copied().unwrap_or("unknown error");
        return Err(format!(
            "Could not unpack this archive ({reason}). A RAR file may need a newer Windows build or 7-Zip installed."
        ));
    }
    Ok(())
}

fn import_world_archive(instance: &Value, source: &Path) -> Result<Vec<String>, String> {
    if source.is_file() && util::suffix_lower(source) == ".zip" {
        return import_world_zip(instance, source);
    }
    // Validate the archive suffix first (matching the upload check).
    let staging = std::env::temp_dir().join(format!(
        "nexi-world-unpack-{}-{}",
        std::process::id(),
        now_nanos()
    ));
    fs::create_dir_all(&staging).map_err(|e| e.to_string())?;
    let outcome = (|| -> Result<Vec<String>, String> {
        extract_archive_bsdtar(source, &staging)?;
        let saves = game_dir(instance).join("saves");
        let fallback = source
            .file_stem()
            .and_then(|n| n.to_str())
            .filter(|n| !n.is_empty())
            .unwrap_or("World");
        import_world_from_folder(&saves, &staging, fallback)
    })();
    let _ = fs::remove_dir_all(&staging);
    outcome
}

fn world_import(state: &Arc<AppState>, args: &[Value]) -> Value {
    let slug = arg_str(args, 0);
    let Some(instance) = profile(state, &slug) else {
        return json!({"ok": false, "error": "Select a profile first."});
    };
    let picked = match crate::dialog::pick_file(
        "Import a world",
        &[
            ("World archives", "*.zip;*.rar;*.7z"),
            ("Zip archives", "*.zip"),
            ("RAR archives", "*.rar"),
            ("7-Zip archives", "*.7z"),
            ("All files", "*.*"),
        ],
        "",
    ) {
        Ok(path) => path,
        Err(error) => return json!({"ok": false, "error": error}),
    };
    let picked = picked.trim().trim_matches('"').to_string();
    if picked.is_empty() {
        return json!({"ok": false, "cancelled": true});
    }
    match import_world_archive(&instance, Path::new(&picked)) {
        Ok(restored) => json!({
            "ok": true,
            "worlds": restored,
            "message": format!("Imported: {}", restored.join(", ")),
        }),
        Err(error) => json!({"ok": false, "error": error}),
    }
}

fn world_import_upload(state: &Arc<AppState>, args: &[Value]) -> Value {
    let slug = arg_str(args, 0);
    let name = arg_str(args, 1);
    let data = arg_str(args, 2);
    let Some(instance) = profile(state, &slug) else {
        return json!({"ok": false, "error": "Select a profile first."});
    };
    let safe = Path::new(if name.is_empty() { "world.zip" } else { &name })
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("world.zip")
        .to_string();
    let suffix = Path::new(&safe)
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy().to_lowercase()))
        .unwrap_or_default();
    if !WORLD_ARCHIVE_SUFFIXES.contains(&suffix.as_str()) {
        return json!({
            "ok": false,
            "error": "Drop a .zip, .rar or .7z world archive.",
        });
    }
    let raw = match base64::engine::general_purpose::STANDARD.decode(data.as_bytes()) {
        Ok(bytes) => bytes,
        Err(_) => return json!({"ok": false, "error": "That file could not be read."}),
    };
    if raw.is_empty() {
        return json!({"ok": false, "error": "That file is empty."});
    }
    if raw.len() > WORLD_UPLOAD_LIMIT {
        return json!({
            "ok": false,
            "error": "That world is larger than 128 MB — use Import and pick the file instead.",
        });
    }
    let folder = std::env::temp_dir().join(format!(
        "nexi-world-{}-{}",
        std::process::id(),
        now_nanos()
    ));
    let outcome = (|| -> Result<Vec<String>, String> {
        fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
        let target = folder.join(&safe);
        fs::write(&target, &raw).map_err(|e| e.to_string())?;
        import_world_archive(&instance, &target)
    })();
    let _ = fs::remove_dir_all(&folder);
    match outcome {
        Ok(restored) => json!({
            "ok": true,
            "worlds": restored,
            "message": format!("Imported: {}", restored.join(", ")),
        }),
        Err(error) => json!({"ok": false, "error": error}),
    }
}

// -- packs --------------------------------------------------------------------

fn options_path(game: &Path) -> PathBuf {
    game.join("options.txt")
}

fn read_options_lines(path: &Path) -> Vec<String> {
    match fs::read_to_string(path) {
        Ok(text) => text
            .trim_start_matches('\u{feff}')
            .lines()
            .map(|line| line.trim_end_matches('\r').to_string())
            .collect(),
        Err(_) => Vec::new(),
    }
}

fn write_options_lines(path: &Path, lines: &[String]) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let temp = path.with_file_name(format!(
        "{}.tmp",
        path.file_name().and_then(|n| n.to_str()).unwrap_or("options.txt")
    ));
    let mut text = lines.join("\n");
    if !lines.is_empty() {
        text.push('\n');
    }
    fs::write(&temp, text)?;
    fs::rename(&temp, path)
}

fn option_value(lines: &[String], key: &str) -> String {
    let prefix = format!("{key}:");
    for line in lines {
        if let Some(value) = line.strip_prefix(&prefix) {
            return value.to_string();
        }
    }
    String::new()
}

fn set_option(lines: &mut Vec<String>, key: &str, value: &str) {
    let prefix = format!("{key}:");
    for line in lines.iter_mut() {
        if line.starts_with(&prefix) {
            *line = format!("{prefix}{value}");
            return;
        }
    }
    lines.push(format!("{prefix}{value}"));
}

fn parse_pack_list(raw: &str) -> Vec<String> {
    let text = raw.trim();
    if text.is_empty() {
        return Vec::new();
    }
    if let Ok(Value::Array(items)) = serde_json::from_str::<Value>(text) {
        return items
            .into_iter()
            .filter_map(|item| match item {
                Value::String(s) => Some(s),
                _ => None,
            })
            .collect();
    }
    text.trim_matches(|c| c == '[' || c == ']')
        .split(',')
        .map(|item| item.trim().trim_matches('"').to_string())
        .filter(|item| !item.is_empty())
        .collect()
}

fn pack_id(filename: &str) -> String {
    format!("file/{filename}")
}

fn pack_file(identifier: &str) -> String {
    identifier
        .strip_prefix("file/")
        .unwrap_or("")
        .to_string()
}

fn pack_kind(kind: &str) -> Option<&'static str> {
    match kind.trim().to_lowercase().as_str() {
        "resourcepack" | "resourcepacks" => Some("resourcepack"),
        "shader" | "shaderpack" | "shaderpacks" => Some("shader"),
        "datapack" | "datapacks" => Some("datapack"),
        _ => None,
    }
}

fn pack_name_ok(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && name.chars().count() <= 200
        && !name
            .chars()
            .any(|c| matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*'))
        && !name.ends_with(' ')
        && !name.ends_with('.')
}

fn unique_pack_copy(folder: &Path, filename: &str) -> PathBuf {
    let path = Path::new(filename);
    let (stem, suffix) = match (path.file_stem(), path.extension()) {
        (Some(stem), Some(ext)) => (
            stem.to_string_lossy().to_string(),
            format!(".{}", ext.to_string_lossy()),
        ),
        _ => (filename.to_string(), String::new()),
    };
    let mut candidate = folder.join(format!("{stem} copy{suffix}"));
    let mut index = 2;
    while candidate.exists() {
        candidate = folder.join(format!("{stem} copy {index}{suffix}"));
        index += 1;
    }
    candidate
}

fn shader_properties(game: &Path) -> PathBuf {
    let config = game.join("config");
    for name in ["iris.properties", "oculus.properties"] {
        let path = config.join(name);
        if path.is_file() {
            return path;
        }
    }
    config.join("iris.properties")
}

fn active_shader(game: &Path) -> String {
    let path = shader_properties(game);
    for line in read_options_lines(&path) {
        if let Some(value) = line.strip_prefix("shaderPack=") {
            return value.trim().to_string();
        }
    }
    String::new()
}

fn write_disabled_datapacks(root: &Path, disabled: &HashSet<String>) {
    let mut state_map = super::content::read_packs_state(root);
    let mut items: Vec<String> = disabled
        .iter()
        .map(|name| crate::text_utils::safe_filename(name))
        .filter(|name| !name.is_empty())
        .collect();
    items.sort();
    items.dedup();
    state_map.insert("disabled_datapacks".into(), json!(items));
    super::content::write_packs_state(root, &state_map);
}

fn packs_state(state: &Arc<AppState>, args: &[Value]) -> Value {
    let slug = arg_str(args, 0);
    let Some(instance) = profile(state, &slug) else {
        return json!({"ok": false, "error": "Select a profile first."});
    };
    let game = game_dir(&instance);
    let lines = read_options_lines(&options_path(&game));
    let enabled = parse_pack_list(&option_value(&lines, "resourcePacks"));
    let incompatible: HashSet<String> =
        parse_pack_list(&option_value(&lines, "incompatibleResourcePacks"))
            .into_iter()
            .collect();
    let mut installed: Vec<String> = Vec::new();
    let folder = game.join("resourcepacks");
    if let Ok(entries) = fs::read_dir(&folder) {
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            if path.is_dir() {
                installed.push(name);
            } else {
                let suffix = util::suffix_lower(&path);
                if suffix == ".zip" || suffix == ".jar" {
                    installed.push(name);
                }
            }
        }
    }
    installed.sort_by_key(|name| name.to_lowercase());
    let mut order: Vec<Value> = Vec::new();
    for identifier in &enabled {
        let filename = pack_file(identifier);
        if !filename.is_empty() {
            order.push(json!({
                "file": filename,
                "incompatible": incompatible.contains(identifier),
            }));
        }
    }
    let mut shaders: Vec<String> = Vec::new();
    let shader_dir = game.join("shaderpacks");
    if let Ok(entries) = fs::read_dir(&shader_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file() {
                let suffix = util::suffix_lower(&path);
                if suffix == ".zip" || suffix == ".jar" {
                    shaders.push(entry.file_name().to_string_lossy().to_string());
                }
            }
        }
    }
    shaders.sort_by_key(|name| name.to_lowercase());
    json!({
        "ok": true,
        "order": order,
        "installed": installed,
        "shaders": shaders,
        "shader": active_shader(&game),
    })
}

fn packs_save(state: &Arc<AppState>, args: &[Value]) -> Value {
    let slug = arg_str(args, 0);
    let mut kind = arg_str(args, 1);
    if kind.is_empty() {
        kind = "resourcepack".to_string();
    }
    let Some(instance) = profile(state, &slug) else {
        return json!({"ok": false, "error": "Select a profile first."});
    };
    let game = game_dir(&instance);
    let entries: Vec<Value> = match arg(args, 2) {
        Some(Value::Array(items)) => items
            .iter()
            .filter(|item| item.is_object())
            .cloned()
            .collect(),
        _ => Vec::new(),
    };
    let outcome = (|| -> Result<Value, String> {
        if kind == "shader" {
            let mut active = String::new();
            for entry in &entries {
                if util::truthy(entry.get("enabled")) {
                    active = str_of(entry.get("file"));
                }
            }
            let path = shader_properties(&game);
            let mut lines = read_options_lines(&path);
            set_option(&mut lines, "shaderPack", &active);
            if !entries.is_empty() && active.is_empty() {
                set_option(&mut lines, "shaderPackEnabled", "false");
            } else if !active.is_empty() {
                set_option(&mut lines, "shaderPackEnabled", "true");
            }
            write_options_lines(&path, &lines).map_err(|e| e.to_string())?;
            let message = if active.is_empty() {
                "Shaders disabled.".to_string()
            } else {
                format!("Shader set to {active}.")
            };
            return Ok(json!({"ok": true, "message": message}));
        }

        let path = options_path(&game);
        let mut lines = read_options_lines(&path);
        let current = parse_pack_list(&option_value(&lines, "resourcePacks"));
        let mut builtins: Vec<String> = current
            .iter()
            .filter(|item| !item.starts_with("file/"))
            .cloned()
            .collect();
        let mut picked: Vec<String> = Vec::new();
        for entry in &entries {
            let filename = str_of(entry.get("file"));
            if !filename.is_empty() && util::truthy(entry.get("enabled")) {
                let identifier = pack_id(&filename);
                if !picked.contains(&identifier) {
                    picked.push(identifier);
                }
            }
        }
        builtins.extend(picked.iter().cloned());
        let new_list = builtins;
        let picked_set: HashSet<String> = picked.iter().cloned().collect();
        let incompatible: Vec<String> =
            parse_pack_list(&option_value(&lines, "incompatibleResourcePacks"))
                .into_iter()
                .filter(|item| picked_set.contains(item))
                .collect();
        let list_text = serde_json::to_string(&new_list).map_err(|e| e.to_string())?;
        set_option(&mut lines, "resourcePacks", &list_text);
        if !incompatible.is_empty()
            || !option_value(&lines, "incompatibleResourcePacks").is_empty()
        {
            let text = serde_json::to_string(&incompatible).map_err(|e| e.to_string())?;
            set_option(&mut lines, "incompatibleResourcePacks", &text);
        }
        write_options_lines(&path, &lines).map_err(|e| e.to_string())?;
        let count = picked_set.len();
        Ok(json!({
            "ok": true,
            "enabled": count,
            "message": format!("{count} resource pack(s) enabled."),
        }))
    })();
    match outcome {
        Ok(value) => value,
        Err(error) => json!({
            "ok": false,
            "error": format!("Could not save the pack list: {error}"),
        }),
    }
}

fn pack_renamed(root: &Path, kind: &str, old_name: &str, new_name: &str) {
    let mut state_map = super::content::read_packs_state(root);
    if let Some(Value::Object(bucket)) = state_map.get_mut(kind) {
        for entry in bucket.values_mut() {
            if let Some(obj) = entry.as_object_mut() {
                if str_of(obj.get("filename")) == old_name {
                    obj.insert("filename".into(), json!(new_name));
                }
            }
        }
    }
    super::content::write_packs_state(root, &state_map);
    if kind == "datapack" {
        let mut disabled = super::content::read_disabled_datapacks(root);
        if disabled.remove(old_name) {
            disabled.insert(new_name.to_string());
            write_disabled_datapacks(root, &disabled);
        }
    }
}

fn pack_rename_config(game: &Path, kind: &str, old_name: &str, new_name: &str) {
    if kind == "shader" {
        let path = shader_properties(game);
        if !path.is_file() {
            return;
        }
        let mut lines = read_options_lines(&path);
        if option_value(&lines, "shaderPack") == old_name {
            set_option(&mut lines, "shaderPack", new_name);
            let _ = write_options_lines(&path, &lines);
        }
        return;
    }
    let path = options_path(game);
    if !path.is_file() {
        return;
    }
    let mut lines = read_options_lines(&path);
    let old_id = pack_id(old_name);
    let new_id = pack_id(new_name);
    for key in ["resourcePacks", "incompatibleResourcePacks"] {
        let values = parse_pack_list(&option_value(&lines, key));
        if !values.contains(&old_id) {
            continue;
        }
        let updated: Vec<String> = values
            .into_iter()
            .map(|item| if item == old_id { new_id.clone() } else { item })
            .collect();
        if let Ok(text) = serde_json::to_string(&updated) {
            set_option(&mut lines, key, &text);
        }
    }
    let _ = write_options_lines(&path, &lines);
}

fn pack_delete_config(game: &Path, kind: &str, filename: &str) {
    if kind == "shader" {
        let path = shader_properties(game);
        if !path.is_file() {
            return;
        }
        let mut lines = read_options_lines(&path);
        if option_value(&lines, "shaderPack") == filename {
            set_option(&mut lines, "shaderPack", "");
            set_option(&mut lines, "shaderPackEnabled", "false");
            let _ = write_options_lines(&path, &lines);
        }
        return;
    }
    let path = options_path(game);
    if !path.is_file() {
        return;
    }
    let mut lines = read_options_lines(&path);
    let target = pack_id(filename);
    for key in ["resourcePacks", "incompatibleResourcePacks"] {
        let values = parse_pack_list(&option_value(&lines, key));
        if !values.contains(&target) {
            continue;
        }
        let updated: Vec<String> = values
            .into_iter()
            .filter(|item| item != &target)
            .collect();
        if let Ok(text) = serde_json::to_string(&updated) {
            set_option(&mut lines, key, &text);
        }
    }
    let _ = write_options_lines(&path, &lines);
}

fn pack_deleted(root: &Path, kind: &str, filename: &str) {
    let mut state_map = super::content::read_packs_state(root);
    if let Some(Value::Object(bucket)) = state_map.get_mut(kind) {
        let remove: Vec<String> = bucket
            .iter()
            .filter(|(_, entry)| {
                entry
                    .as_object()
                    .map(|obj| str_of(obj.get("filename")) == filename)
                    .unwrap_or(false)
            })
            .map(|(project, _)| project.clone())
            .collect();
        for project in remove {
            bucket.remove(&project);
        }
    }
    super::content::write_packs_state(root, &state_map);
    if kind == "datapack" {
        let mut disabled = super::content::read_disabled_datapacks(root);
        if disabled.remove(filename) {
            write_disabled_datapacks(root, &disabled);
        }
    }
}

fn pack_action(state: &Arc<AppState>, args: &[Value]) -> Value {
    let slug = arg_str(args, 0);
    let kind_raw = arg_str(args, 1);
    let action = arg_str(args, 2).trim().to_lowercase();
    let filename = arg_str(args, 3);
    let name = arg_str(args, 4).trim().to_string();
    let Some(instance) = profile(state, &slug) else {
        return json!({"ok": false, "error": "Select a profile first."});
    };
    let Some(kind) = pack_kind(&kind_raw) else {
        return json!({"ok": false, "error": "Unknown pack type."});
    };
    let root = root_dir(&instance);
    let folder = super::content::instance_pack_dir(&root, kind);
    let target_text = crate::modpacks::zip_member_target(&folder.to_string_lossy(), &filename);
    let source = if target_text.is_empty() {
        None
    } else {
        Some(PathBuf::from(target_text))
    };
    let Some(source) = source.filter(|path| path.exists()) else {
        return json!({"ok": false, "error": "That pack no longer exists."});
    };
    let label = match kind {
        "resourcepack" => "resource pack",
        "shader" => "shader pack",
        _ => "datapack",
    };
    let source_name = source
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_string();
    match action.as_str() {
        "open" => {
            if let Some(parent) = source.parent() {
                util::open_in_system(parent);
            }
            json!({"ok": true})
        }
        "rename" => {
            if !pack_name_ok(&name) {
                return json!({
                    "ok": false,
                    "error": "That name is not valid — use a plain file name.",
                });
            }
            let destination = folder.join(&name);
            if destination == source {
                return json!({"ok": true, "filename": source_name});
            }
            if destination.exists() {
                return json!({
                    "ok": false,
                    "error": "An item with that name already exists.",
                });
            }
            if let Err(error) = fs::rename(&source, &destination) {
                return json!({"ok": false, "error": format!("Could not rename it: {error}")});
            }
            pack_renamed(&root, kind, &source_name, &name);
            if kind == "resourcepack" || kind == "shader" {
                pack_rename_config(&game_dir(&instance), kind, &source_name, &name);
            }
            if kind == "datapack" {
                super::content::sync_datapacks_to_worlds(&root);
            }
            json!({
                "ok": true,
                "filename": name,
                "message": format!("Renamed to \"{name}\"."),
            })
        }
        "duplicate" => {
            let destination = unique_pack_copy(&folder, &source_name);
            let copy_result = if source.is_dir() {
                copy_dir_all(&source, &destination)
            } else {
                fs::copy(&source, &destination).map(|_| ())
            };
            if let Err(error) = copy_result {
                return json!({"ok": false, "error": format!("Could not copy it: {error}")});
            }
            if kind == "datapack" {
                super::content::sync_datapacks_to_worlds(&root);
            }
            let name = destination
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("")
                .to_string();
            json!({
                "ok": true,
                "filename": name,
                "message": format!("Created \"{name}\"."),
            })
        }
        "delete" => {
            if let Err(error) = remove_path(&source) {
                return json!({
                    "ok": false,
                    "error": format!("Could not delete {source_name}: {error}"),
                });
            }
            pack_deleted(&root, kind, &source_name);
            if kind == "resourcepack" || kind == "shader" {
                pack_delete_config(&game_dir(&instance), kind, &source_name);
            }
            if kind == "datapack" {
                super::content::sync_datapacks_to_worlds(&root);
            }
            json!({"ok": true, "message": format!("Removed {source_name}.")})
        }
        _ => json!({"ok": false, "error": format!("Unknown action for this {label}.")}),
    }
}

fn pack_toggle(state: &Arc<AppState>, args: &[Value]) -> Value {
    let slug = arg_str(args, 0);
    let kind_raw = arg_str(args, 1);
    let filename = arg_str(args, 2);
    let enabled = util::truthy(arg(args, 3));
    let Some(instance) = profile(state, &slug) else {
        return json!({"ok": false, "error": "Select a profile first."});
    };
    if pack_kind(&kind_raw) != Some("datapack") {
        return json!({"ok": false, "error": "Only datapacks can be switched here."});
    }
    let root = root_dir(&instance);
    let folder = super::content::instance_pack_dir(&root, "datapack");
    let target_text = crate::modpacks::zip_member_target(&folder.to_string_lossy(), &filename);
    let source = if target_text.is_empty() {
        None
    } else {
        Some(PathBuf::from(target_text))
    };
    let Some(source) = source.filter(|path| path.exists()) else {
        return json!({"ok": false, "error": "That datapack no longer exists."});
    };
    let name = source
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_string();
    let mut disabled = super::content::read_disabled_datapacks(&root);
    if enabled {
        disabled.remove(&name);
    } else {
        disabled.insert(name.clone());
    }
    write_disabled_datapacks(&root, &disabled);
    super::content::sync_datapacks_to_worlds(&root);
    json!({
        "ok": true,
        "enabled": enabled,
        "message": format!("{} {name}.", if enabled { "Enabled" } else { "Disabled" }),
    })
}

// -- modpacks -----------------------------------------------------------------

fn modpack_status(state: &Arc<AppState>, args: &[Value]) -> Value {
    let slug = arg_str(args, 0);
    let Some(instance) = profile(state, &slug) else {
        return json!({"ok": false, "error": "Select a profile first."});
    };
    let meta = instance.get("modpack").cloned().unwrap_or(Value::Null);
    let tracked = meta
        .as_object()
        .map(|map| !str_of(map.get("project_id")).is_empty())
        .unwrap_or(false);
    if !tracked {
        return json!({"ok": true, "tracked": false});
    }
    let source = {
        let value = str_of(meta.get("source"));
        if value.is_empty() { "modrinth".to_string() } else { value }
    };
    let project = str_of(meta.get("project_id"));
    let installed_id = str_of(meta.get("version_id"));
    let versions = match super::content::content_versions(&source, &project, "", "", "modpack") {
        Ok(items) => items,
        Err(error) => {
            return json!({
                "ok": false,
                "tracked": true,
                "error": format!("Could not check for updates: {error}"),
            })
        }
    };
    let latest = versions.first().cloned();
    let update = latest
        .as_ref()
        .map(|item| str_of(item.get("id")) != installed_id)
        .unwrap_or(false);
    let latest_obj = match &latest {
        Some(item) => json!({
            "version_id": str_of(item.get("id")),
            "version_number": str_of(item.get("version_number")),
            "date": ({
                let text = str_of(item.get("date_published"));
                text.chars().take(10).collect::<String>()
            }),
            "changelog": ({
                let text = str_of(item.get("changelog"));
                text.chars().take(4000).collect::<String>()
            }),
        }),
        None => json!({
            "version_id": "",
            "version_number": "",
            "date": "",
            "changelog": "",
        }),
    };
    let name = {
        let value = str_of(meta.get("name"));
        if value.is_empty() { str_of(instance.get("name")) } else { value }
    };
    json!({
        "ok": true,
        "tracked": true,
        "name": name,
        "source": source,
        "installed": {
            "version_id": installed_id,
            "version_number": str_of(meta.get("version_number")),
        },
        "latest": latest_obj,
        "update_available": update,
    })
}

fn copy_worlds(state: &Arc<AppState>, old_root: &Path, new_slug: &str) -> usize {
    let Some(new_instance) = profile(state, new_slug) else {
        return 0;
    };
    let old_game = old_root.join("minecraft");
    let new_game = game_dir(&new_instance);
    let _ = fs::create_dir_all(&new_game);
    let mut worlds = 0usize;
    let saves = old_game.join("saves");
    if saves.is_dir() {
        let destination = new_game.join("saves");
        let _ = fs::create_dir_all(&destination);
        if let Ok(entries) = fs::read_dir(&saves) {
            for entry in entries.flatten() {
                let world = entry.path();
                if !world.is_dir() || !world.join("level.dat").is_file() {
                    continue;
                }
                let name = entry.file_name().to_string_lossy().to_string();
                let target = unique_folder(&destination, &name);
                if copy_dir_all(&world, &target).is_ok() {
                    worlds += 1;
                }
            }
        }
    }
    for name in ["options.txt", "servers.dat"] {
        let source = old_game.join(name);
        if source.is_file() {
            let _ = fs::copy(&source, new_game.join(name));
        }
    }
    worlds
}

fn modpack_update(state: &Arc<AppState>, args: &[Value]) -> Value {
    let slug = arg_str(args, 0);
    let Some(instance) = profile(state, &slug) else {
        return json!({"ok": false, "error": "Select a profile first."});
    };
    let meta = instance.get("modpack").cloned().unwrap_or(Value::Null);
    let tracked = meta
        .as_object()
        .map(|map| !str_of(map.get("project_id")).is_empty())
        .unwrap_or(false);
    if !tracked {
        return json!({
            "ok": false,
            "error": "This profile was not installed from a modpack.",
        });
    }
    let source = {
        let value = str_of(meta.get("source"));
        if value.is_empty() { "modrinth".to_string() } else { value }
    };
    let project = str_of(meta.get("project_id"));
    let installed_id = str_of(meta.get("version_id"));
    let versions = match super::content::content_versions(&source, &project, "", "", "modpack") {
        Ok(items) => items,
        Err(error) => {
            return json!({"ok": false, "error": format!("Could not check for updates: {error}")});
        }
    };
    let version = versions
        .iter()
        .find(|item| str_of(item.get("id")) != installed_id)
        .cloned();
    let Some(version) = version else {
        return json!({
            "ok": true,
            "up_to_date": true,
            "message": "This modpack is up to date.",
        });
    };
    let Some(file) = super::content::primary_file(&version) else {
        return json!({"ok": false, "error": "This version has no download."});
    };
    let raw_name = {
        let value = str_of(file.get("filename"));
        if value.is_empty() { "modpack.mrpack".to_string() } else { value }
    };
    let name = crate::text_utils::safe_filename(&raw_name);
    let mut icon_url = str_of(meta.get("icon_url"));
    if icon_url.is_empty() && source == "curseforge" {
        icon_url = super::content::curseforge_icon(&project);
    }
    super::status(
        state,
        "modpack",
        &format!("Downloading {name}…"),
        false,
    );
    let tmp = std::env::temp_dir().join(format!(
        "nexi-pack-update-{}-{}",
        std::process::id(),
        now_nanos()
    ));
    let outcome = (|| -> Value {
        if let Err(error) = fs::create_dir_all(&tmp) {
            return json!({"ok": false, "error": format!("Could not download the update: {error}")});
        }
        let target = tmp.join(&name);
        let url = str_of(file.get("url"));
        if url.is_empty() {
            return json!({"ok": false, "error": "Could not download the update: no URL."});
        }
        let size = file.get("size").and_then(|v| v.as_u64());
        if let Err(error) = crate::net::download_file(&url, &target, size, None, 300, |_, _| {}) {
            return json!({"ok": false, "error": format!("Could not download the update: {error}")});
        }
        super::status(state, "modpack", "Installing the new modpack version…", false);
        let pack_name = {
            let value = str_of(meta.get("name"));
            if value.is_empty() { str_of(instance.get("name")) } else { value }
        };
        let payload = json!({
            "source": source,
            "project_id": project,
            "version_id": str_of(version.get("id")),
            "version_number": str_of(version.get("version_number")),
            "name": pack_name,
            "icon_url": icon_url,
            "updated_from": str_of(instance.get("_slug")),
        });
        let icon_arg = if icon_url.is_empty() {
            None
        } else {
            Some(icon_url.as_str())
        };
        match super::content::import_modpack(
            state,
            &target.to_string_lossy(),
            None,
            None,
            None,
            icon_arg,
            Some(payload),
            None,
        ) {
            Ok(result) => result,
            Err(error) => json!({"ok": false, "error": error}),
        }
    })();
    let _ = fs::remove_dir_all(&tmp);
    if !util::truthy(outcome.get("ok")) {
        return outcome;
    }
    let new_slug = str_of(outcome.get("state").and_then(|s| s.get("selected")));
    let old_root = root_dir(&instance);
    let copied = copy_worlds(state, &old_root, &new_slug);
    let mut message = {
        let value = str_of(outcome.get("message"));
        if value.is_empty() { "Modpack updated.".to_string() } else { value }
    };
    if copied > 0 {
        message.push_str(&format!(
            " Worlds, options and server bookmarks were copied into the new profile ({copied} world(s))."
        ));
    }
    json!({
        "ok": true,
        "message": message,
        "state": outcome.get("state").cloned().unwrap_or(Value::Null),
        "slug": new_slug,
    })
}

// -- dispatch -----------------------------------------------------------------

pub fn world_backups_api(state: &Arc<AppState>, args: &[Value]) -> Value {
    world_backups(state, args)
}

pub fn world_restore_api(state: &Arc<AppState>, args: &[Value]) -> Value {
    world_restore(state, args)
}

pub fn dispatch(
    state: &Arc<AppState>,
    method: &str,
    args: &[Value],
) -> Option<Result<Value, String>> {
    match method {
        "servers_list" => Some(Ok(servers_list(state, args))),
        "servers_ping" => Some(Ok(servers_ping(args))),
        "servers_save" => Some(Ok(servers_save(state, args))),
        "world_action" => Some(Ok(world_action(state, args))),
        "world_backups" => Some(Ok(world_backups(state, args))),
        "world_restore" => Some(Ok(world_restore(state, args))),
        "world_export" => Some(Ok(world_export(state, args))),
        "world_import" => Some(Ok(world_import(state, args))),
        "world_import_upload" => Some(Ok(world_import_upload(state, args))),
        "packs_state" => Some(Ok(packs_state(state, args))),
        "packs_save" => Some(Ok(packs_save(state, args))),
        "pack_action" => Some(Ok(pack_action(state, args))),
        "pack_toggle" => Some(Ok(pack_toggle(state, args))),
        "modpack_status" => Some(Ok(modpack_status(state, args))),
        "modpack_update" => Some(Ok(modpack_update(state, args))),
        _ => None,
    }
}
