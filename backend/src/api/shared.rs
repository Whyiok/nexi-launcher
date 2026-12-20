//! Port of the `shared` API mixin: publish a profile, invite friends, keep
//! copies in sync. Only the Minecraft version, the mod loader and the exact
//! mod/pack versions travel through the site; worlds, screenshots, options
//! and accounts stay in each player's own profile.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use rayon::prelude::*;
use serde_json::{json, Map, Value};
use sha1::Sha1;
use sha2::Sha256;

use super::{arg_str, busy_event, content, emit, status};
use crate::state::AppState;
use crate::util;

const SHARED_UPLOAD_ENABLED: bool = false;
const SHARED_LOADERS: [&str; 3] = ["fabric", "forge", "neoforge"];
const SHARED_PACK_KINDS: [&str; 2] = ["resourcepack", "shader"];

// -- value helpers ------------------------------------------------------------

fn as_int(value: Option<&Value>, default: i64) -> i64 {
    match value {
        Some(Value::Number(number)) => number
            .as_i64()
            .or_else(|| number.as_f64().map(|float| float as i64))
            .unwrap_or(default),
        Some(Value::String(text)) => text
            .trim()
            .parse::<i64>()
            .or_else(|_| text.trim().parse::<f64>().map(|float| float as i64))
            .unwrap_or(default),
        Some(Value::Bool(flag)) => {
            if *flag {
                1
            } else {
                0
            }
        }
        _ => default,
    }
}

/// Python ``int(value or default)`` for JSON scalars.
fn int_or(value: Option<&Value>, default: i64) -> i64 {
    if !util::truthy(value) {
        return default;
    }
    as_int(value, default)
}

fn field_str(value: Option<&Value>, key: &str) -> String {
    util::str_of(value.and_then(|item| item.get(key)))
}

fn map_str(map: &Map<String, Value>, key: &str) -> String {
    util::str_of(map.get(key))
}

fn safe_name(name: &str) -> String {
    crate::text_utils::safe_filename(name)
}

fn instance_root(instance: &Value) -> PathBuf {
    PathBuf::from(field_str(Some(instance), "_root"))
}

fn active_instance(state: &Arc<AppState>) -> Option<Value> {
    let core = state.core.lock().unwrap();
    core.active_instance_index()
        .map(|index| core.instances[index].clone())
}

fn emit_refresh(state: &Arc<AppState>, slug: &str) {
    let mut payload = Map::new();
    payload.insert("select".into(), json!(slug));
    emit(state, "refresh", payload);
}

// -- fingerprint --------------------------------------------------------------

fn canonical_json(value: &Value, out: &mut String) {
    match value {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            out.push('{');
            for (index, key) in keys.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(key).unwrap_or_default());
                out.push(':');
                canonical_json(&map[*key], out);
            }
            out.push('}');
        }
        Value::Array(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                canonical_json(item, out);
            }
            out.push(']');
        }
        other => out.push_str(&serde_json::to_string(other).unwrap_or_default()),
    }
}

fn shared_fingerprint(definition: &Value) -> String {
    let empty = json!({});
    let definition = if definition.is_object() {
        definition
    } else {
        &empty
    };
    let mut text = String::new();
    canonical_json(definition, &mut text);
    let mut hasher = <Sha256 as sha2::Digest>::new();
    sha2::Digest::update(&mut hasher, text.as_bytes());
    let digest = sha2::Digest::finalize(hasher);
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

// -- file tracking ------------------------------------------------------------

fn file_sha1(path: &Path) -> Result<String, String> {
    use std::io::Read;
    let mut file = fs::File::open(path).map_err(|error| error.to_string())?;
    let mut hasher = <Sha1 as sha1::Digest>::new();
    let mut buffer = vec![0u8; 1 << 20];
    loop {
        let read = file.read(&mut buffer).map_err(|error| error.to_string())?;
        if read == 0 {
            break;
        }
        sha1::Digest::update(&mut hasher, &buffer[..read]);
    }
    let digest = sha1::Digest::finalize(hasher);
    Ok(digest.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn modrinth_version_for(path: &Path) -> Option<Value> {
    let sha = file_sha1(path).ok()?;
    let version = content::modrinth_get(
        &format!("/version_file/{sha}"),
        &[("algorithm", "sha1".to_string())],
        25,
    )
    .ok()?;
    if version.is_object() && !field_str(Some(&version), "project_id").is_empty() {
        Some(version)
    } else {
        None
    }
}

enum Row {
    Matched(PathBuf, Value),
    Direct(PathBuf, String, u64),
}

/// Track files that were copied in manually or by a modpack import. Shared
/// builds only know about content the launcher installed itself, so anything
/// that came with an imported pack used to travel as nothing. Match those
/// files to Modrinth by SHA-1 and record them like normal installs. Files no
/// catalog knows are recorded as direct uploads.
fn reconcile_profile_files(root: &Path) -> usize {
    let mut targets: Vec<(&str, PathBuf, &[&str])> = vec![(
        "mod",
        content::instance_mods_dir(root),
        &[".jar"][..],
    )];
    for kind in SHARED_PACK_KINDS {
        targets.push((
            kind,
            content::instance_pack_dir(root, kind),
            &[".zip", ".jar"][..],
        ));
    }

    let mut jobs: Vec<(String, PathBuf)> = Vec::new();
    for (kind, folder, suffixes) in &targets {
        if !folder.is_dir() {
            continue;
        }
        let state: Map<String, Value> = if *kind == "mod" {
            content::read_mods_state(root)
        } else {
            content::read_packs_state(root)
                .get(*kind)
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default()
        };
        let known: BTreeSet<String> = state
            .values()
            .filter(|entry| entry.is_object())
            .map(|entry| safe_name(&field_str(Some(entry), "filename")).to_lowercase())
            .collect();
        let Ok(children) = fs::read_dir(folder) else {
            continue;
        };
        for child in children.flatten() {
            let path = child.path();
            if !path.is_file() {
                continue;
            }
            if !suffixes.contains(&util::suffix_lower(&path).as_str()) {
                continue;
            }
            let name = child.file_name().to_string_lossy().to_string();
            if known.contains(&name.to_lowercase()) {
                continue;
            }
            jobs.push(((*kind).to_string(), path));
        }
    }
    if jobs.is_empty() {
        return 0;
    }

    let found: Vec<(String, PathBuf, Value)> = jobs
        .par_iter()
        .filter_map(|(kind, path)| {
            modrinth_version_for(path).map(|version| (kind.clone(), path.clone(), version))
        })
        .collect();

    let mut rows: BTreeMap<String, Vec<Row>> = BTreeMap::new();
    let mut matched: BTreeSet<PathBuf> = BTreeSet::new();
    for (kind, path, version) in found {
        matched.insert(path.clone());
        rows.entry(kind).or_default().push(Row::Matched(path, version));
    }
    for (kind, path) in &jobs {
        if matched.contains(path) {
            continue;
        }
        let Ok(metadata) = fs::metadata(path) else {
            continue;
        };
        let Ok(sha1) = file_sha1(path) else {
            continue;
        };
        rows.entry(kind.clone())
            .or_default()
            .push(Row::Direct(path.clone(), sha1, metadata.len()));
    }

    let mut added = 0usize;
    for (kind, items) in rows {
        let mut pack_full: Option<Map<String, Value>> = if kind == "mod" {
            None
        } else {
            Some(content::read_packs_state(root))
        };
        let mut state: Map<String, Value> = if kind == "mod" {
            content::read_mods_state(root)
        } else {
            pack_full
                .as_ref()
                .and_then(|full| full.get(&kind))
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default()
        };
        for row in items {
            match row {
                Row::Matched(path, version) => {
                    let project = field_str(Some(&version), "project_id");
                    if project.is_empty() || state.contains_key(&project) {
                        continue;
                    }
                    let filename = path
                        .file_name()
                        .map(|name| name.to_string_lossy().to_string())
                        .unwrap_or_default();
                    let version_name = field_str(Some(&version), "name");
                    let title = if version_name.is_empty() {
                        filename.clone()
                    } else {
                        version_name
                    };
                    let file = json!({"filename": filename});
                    let entry =
                        content::mod_state_entry(&version, &file, &project, "", &title, "modrinth", "");
                    state.insert(project, entry);
                    added += 1;
                }
                Row::Direct(path, sha1, size) => {
                    let project = format!("file:{sha1}");
                    if state.contains_key(&project) {
                        continue;
                    }
                    let filename = path
                        .file_name()
                        .map(|name| name.to_string_lossy().to_string())
                        .unwrap_or_default();
                    let title = path
                        .file_stem()
                        .map(|name| name.to_string_lossy().to_string())
                        .unwrap_or_default();
                    let entry = json!({
                        "filename": filename,
                        "version_id": sha1,
                        "version_number": "",
                        "project_id": project,
                        "slug": "",
                        "title": title,
                        "source": "file",
                        "sha1": sha1,
                        "size": size,
                    });
                    state.insert(project, entry);
                    added += 1;
                }
            }
        }
        if kind == "mod" {
            content::write_mods_state(root, &state);
        } else {
            let mut full = pack_full.take().unwrap_or_default();
            full.insert(kind, Value::Object(state));
            content::write_packs_state(root, &full);
        }
    }
    added
}

/// One state-file entry in the shape the site accepts.
fn shared_entry(entry: &Value) -> Value {
    let raw_source = field_str(Some(entry), "source");
    let source = if raw_source.is_empty() {
        "modrinth".to_string()
    } else {
        raw_source
    };
    json!({
        "project_id": field_str(Some(entry), "project_id"),
        "source": source,
        "version_id": field_str(Some(entry), "version_id"),
        "version_number": field_str(Some(entry), "version_number"),
        "filename": field_str(Some(entry), "filename"),
        "slug": field_str(Some(entry), "slug"),
        "title": field_str(Some(entry), "title"),
        "icon_url": field_str(Some(entry), "icon_url"),
        "sha1": field_str(Some(entry), "sha1"),
        "size": as_int(entry.get("size"), 0),
    })
}

// -- shared link helpers ------------------------------------------------------

fn shared_link(instance: &Value) -> Map<String, Value> {
    match instance.get("shared").and_then(Value::as_object) {
        Some(map) if util::truthy(map.get("build_id")) => map.clone(),
        _ => Map::new(),
    }
}

fn shared_store_link(instance: &mut Value, link: Option<Map<String, Value>>) {
    let root = instance_root(instance);
    if let Some(object) = instance.as_object_mut() {
        match link {
            Some(map) if !map.is_empty() => {
                object.insert("shared".into(), Value::Object(map));
            }
            _ => {
                object.remove("shared");
            }
        }
    }
    crate::state::write_instance(&root, instance);
}

/// The shareable part of a profile: version, loader and exact files.
/// Returns the definition and the number of hand-installed files left out.
fn shared_profile_definition(
    _state: &Arc<AppState>,
    instance: &Value,
) -> Result<(Value, usize), String> {
    let root = instance_root(instance);
    let tracked = reconcile_profile_files(&root);
    if tracked > 0 {
        crate::logging::info(
            "shared",
            &format!(
                "shared {:?}: tracked {tracked} file(s) that were not installed through the launcher",
                field_str(Some(instance), "_slug")
            ),
        );
    }

    let version_id = field_str(Some(instance), "version");
    let mc_root = crate::config::minecraft_dir().to_string_lossy().to_string();
    let meta = crate::versions::version_meta(&mc_root, &version_id);
    let base = crate::versions::game_version_of(&meta);
    let mut loader = match crate::versions::load_version(&meta, &mc_root) {
        Ok(loaded) => crate::versions::detect_loader(&loaded),
        Err(_) => "any".to_string(),
    };
    if !SHARED_LOADERS.contains(&loader.as_str()) {
        if loader != "any" {
            let mut chars = loader.chars();
            let label = match chars.next() {
                Some(first) => first.to_uppercase().collect::<String>() + &chars.as_str().to_lowercase(),
                None => String::new(),
            };
            return Err(format!("{label} profiles can't be shared yet."));
        }
        loader = "any".to_string();
    }
    let loader_version = if loader != "any" {
        crate::instances::profile_loader_version(&version_id, &loader, &base)
    } else {
        String::new()
    };

    let mut direct_skipped = 0usize;
    let mut mods: Vec<Value> = Vec::new();
    let mods_dir = content::instance_mods_dir(&root);
    let mod_state = content::read_mods_state(&root);
    for (project, entry) in &mod_state {
        let Some(object) = entry.as_object() else {
            continue;
        };
        let filename = util::str_of(object.get("filename"));
        if filename.is_empty() {
            continue;
        }
        if !mods_dir.join(safe_name(&filename)).is_file() {
            continue;
        }
        let mut with_project = object.clone();
        with_project.insert("project_id".into(), json!(project));
        let item = shared_entry(&Value::Object(with_project));
        if field_str(Some(&item), "project_id").is_empty() {
            continue;
        }
        if !SHARED_UPLOAD_ENABLED && field_str(Some(&item), "source") == "file" {
            direct_skipped += 1;
            continue;
        }
        mods.push(item);
    }
    mods.sort_by(|left, right| {
        field_str(Some(left), "project_id").cmp(&field_str(Some(right), "project_id"))
    });

    let pack_state = content::read_packs_state(&root);
    let mut packs = Map::new();
    for kind in SHARED_PACK_KINDS {
        let bucket = pack_state
            .get(kind)
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let folder = content::instance_pack_dir(&root, kind);
        let mut items: Vec<Value> = Vec::new();
        for (project, entry) in &bucket {
            let Some(object) = entry.as_object() else {
                continue;
            };
            let filename = util::str_of(object.get("filename"));
            if filename.is_empty() {
                continue;
            }
            if !folder.join(safe_name(&filename)).is_file() {
                continue;
            }
            let mut with_project = object.clone();
            with_project.insert("project_id".into(), json!(project));
            let item = shared_entry(&Value::Object(with_project));
            if field_str(Some(&item), "project_id").is_empty() {
                continue;
            }
            if !SHARED_UPLOAD_ENABLED && field_str(Some(&item), "source") == "file" {
                direct_skipped += 1;
                continue;
            }
            items.push(item);
        }
        items.sort_by(|left, right| {
            field_str(Some(left), "project_id").cmp(&field_str(Some(right), "project_id"))
        });
        packs.insert(kind.to_string(), Value::Array(items));
    }

    Ok((
        json!({
            "mc_version": base,
            "loader": loader,
            "loader_version": loader_version,
            "mods": mods,
            "packs": Value::Object(packs),
        }),
        direct_skipped,
    ))
}

fn shared_unique_name(state: &Arc<AppState>, name: &str) -> String {
    let taken: BTreeSet<String> = {
        let core = state.core.lock().unwrap();
        core.instances
            .iter()
            .map(|item| field_str(Some(item), "name").to_lowercase())
            .collect()
    };
    let base_text = {
        let trimmed: String = name.trim().chars().take(48).collect();
        if trimmed.is_empty() {
            "Shared build".to_string()
        } else {
            trimmed
        }
    };
    let mut candidate = base_text.clone();
    let mut index = 2usize;
    while taken.contains(&candidate.to_lowercase()) {
        candidate = format!("{base_text} ({index})");
        index += 1;
    }
    candidate
}

fn shared_local_slugs(state: &Arc<AppState>) -> Map<String, Value> {
    let core = state.core.lock().unwrap();
    let mut found = Map::new();
    for instance in &core.instances {
        let link = shared_link(instance);
        if link.is_empty() {
            continue;
        }
        let build_id = map_str(&link, "build_id");
        let slug = field_str(Some(instance), "_slug");
        found.insert(build_id, json!(slug));
    }
    found
}

// -- direct files -------------------------------------------------------------

fn shared_url(state: &Arc<AppState>, path: &str) -> String {
    let base = {
        let core = state.core.lock().unwrap();
        core.nexi_base_url
            .trim()
            .trim_end_matches('/')
            .to_string()
    };
    if base.is_empty() {
        String::new()
    } else {
        format!("{base}{path}")
    }
}

fn shared_download_file(
    state: &Arc<AppState>,
    build_id: i64,
    sha1: &str,
    target: &Path,
    token: &str,
    size: i64,
) -> Result<(), String> {
    let url = shared_url(
        state,
        &format!("/api/nexi/builds/{build_id}/files/{sha1}"),
    );
    if url.is_empty() {
        return Err("the Nexi site address is not set".to_string());
    }
    let mut builder = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(600))
        .user_agent(crate::config::USER_AGENT);
    let proxy = crate::net::proxy_url();
    if !proxy.is_empty() {
        if let Ok(parsed) = ureq::Proxy::new(&proxy) {
            builder = builder.proxy(parsed);
        }
    }
    let agent = builder.build();
    let mut part_os = target.as_os_str().to_os_string();
    part_os.push(".part");
    let part = PathBuf::from(part_os);

    let outcome = (|| -> Result<(), String> {
        let response = agent
            .get(&url)
            .set("Authorization", &format!("Bearer {token}"))
            .call()
            .map_err(|error| match error {
                ureq::Error::Status(code, response) => {
                    let body = response.into_string().unwrap_or_default();
                    serde_json::from_str::<Value>(body.trim())
                        .ok()
                        .and_then(|data| {
                            data.get("error")
                                .and_then(Value::as_str)
                                .map(str::to_string)
                        })
                        .unwrap_or_else(|| format!("HTTP {code}"))
                }
                ureq::Error::Transport(transport) => transport.to_string(),
            })?;
        if let Some(parent) = target.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let mut file = fs::File::create(&part).map_err(|error| error.to_string())?;
        let mut reader = response.into_reader();
        std::io::copy(&mut reader, &mut file).map_err(|error| error.to_string())?;
        drop(file);
        if file_sha1(&part)? != sha1 {
            return Err("the downloaded file was corrupted".to_string());
        }
        if size > 0 {
            let length = fs::metadata(&part)
                .map_err(|error| error.to_string())?
                .len();
            if length != size as u64 {
                return Err("the downloaded file has the wrong size".to_string());
            }
        }
        fs::rename(&part, target).map_err(|error| error.to_string())?;
        Ok(())
    })();
    if outcome.is_err() {
        let _ = fs::remove_file(&part);
    }
    outcome
}

/// Upload direct files the site does not have yet. Direct uploads are
/// disabled in this launcher (`SHARED_UPLOAD_ENABLED`), so nothing is sent.
fn shared_upload_missing(
    _state: &Arc<AppState>,
    _instance: &Value,
    _definition: &Value,
    _build: &Value,
    _token: &str,
) -> Vec<String> {
    Vec::new()
}

// -- item files ---------------------------------------------------------------

/// `(file, version)` for one shared item; exact versions never fall back to a
/// different build, so everyone runs the same files.
fn shared_item_file(
    item: &Value,
    kind: &str,
    game: &str,
    loader: &str,
) -> Result<(Option<Value>, Option<Value>), String> {
    let raw_source = field_str(Some(item), "source").to_lowercase();
    let source = if raw_source.is_empty() {
        "modrinth".to_string()
    } else {
        raw_source
    };
    let project = field_str(Some(item), "project_id");
    let version_id = field_str(Some(item), "version_id");
    if source == "curseforge" {
        if !version_id.is_empty() {
            let resolved = content::resolve_manifest_file(&project, &version_id)?;
            let Some(resolved) = resolved else {
                return Err("CurseForge has no file for this version".to_string());
            };
            let file = json!({
                "url": field_str(Some(&resolved), "url"),
                "filename": field_str(Some(&resolved), "filename"),
                "size": as_int(resolved.get("filesize"), 0),
            });
            return Ok((Some(file), None));
        }
        let versions = content::curseforge_versions(&project, game, loader, kind)?;
        let version = versions.into_iter().next();
        let file = version.as_ref().and_then(content::primary_file);
        return Ok((file, version));
    }
    if !version_id.is_empty() {
        let version = content::modrinth_get(&format!("/version/{version_id}"), &[], 45)
            .map_err(|exc| format!("Modrinth has no file for this version ({exc})"))?;
        if !version.is_object() {
            return Err("Modrinth has no file for this version".to_string());
        }
        let file = content::primary_file(&version);
        let Some(file) = file else {
            return Err("This version has no downloadable file".to_string());
        };
        return Ok((Some(file), Some(version)));
    }
    let versions = content::mod_versions(&project, game, loader, kind, 45)?;
    let version = versions.into_iter().next();
    let file = version.as_ref().and_then(content::primary_file);
    Ok((file, version))
}

/// Install exact versions and drop tracked files no longer listed.
/// Returns `(changed, removed, failed)`.
fn shared_apply_items(
    state: &Arc<AppState>,
    root: &Path,
    items: &[Value],
    kind: &str,
    game: &str,
    loader: &str,
    build_id: i64,
    token: &str,
) -> (usize, usize, Vec<String>) {
    let (folder, mut state_map, packs_full) = if kind == "mod" {
        (
            content::instance_mods_dir(root),
            content::read_mods_state(root),
            None,
        )
    } else {
        let mut full = content::read_packs_state(root);
        let bucket = full
            .get(kind)
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        full.insert(kind.to_string(), Value::Object(Map::new()));
        (
            content::instance_pack_dir(root, kind),
            bucket,
            Some(full),
        )
    };
    let mut packs_full = packs_full;

    let mut desired: BTreeMap<String, &Value> = BTreeMap::new();
    for item in items {
        if item.is_object() && util::truthy(item.get("project_id")) {
            desired.insert(field_str(Some(item), "project_id"), item);
        }
    }
    if let Err(error) = fs::create_dir_all(&folder) {
        return (
            0,
            0,
            vec![format!("could not create the folder: {error}")],
        );
    }

    let mut changed = 0usize;
    let mut failed: Vec<String> = Vec::new();
    for (project, item) in &desired {
        let raw_source = field_str(Some(item), "source");
        let source = if raw_source.is_empty() {
            "modrinth".to_string()
        } else {
            raw_source
        };
        let title = {
            let title = field_str(Some(item), "title");
            if !title.is_empty() {
                title
            } else {
                let filename = field_str(Some(item), "filename");
                if !filename.is_empty() {
                    filename
                } else {
                    project.clone()
                }
            }
        };
        let version_id = field_str(Some(item), "version_id");
        let entry: Map<String, Value> = state_map
            .get(project)
            .filter(|value| value.is_object())
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let current = safe_name(&map_str(&entry, "filename"));

        if source == "file" {
            let sha1 = field_str(Some(item), "sha1").to_lowercase();
            let name = safe_name(&field_str(Some(item), "filename"));
            let target = folder.join(&name);
            let size = as_int(item.get("size"), 0);
            let ready = !entry.is_empty()
                && !name.is_empty()
                && current == name
                && target.is_file()
                && map_str(&entry, "sha1") == sha1
                && (size == 0
                    || fs::metadata(&target)
                        .map(|meta| meta.len() == size as u64)
                        .unwrap_or(false));
            if ready {
                continue;
            }
            if sha1.is_empty() || field_str(Some(item), "filename").is_empty() {
                failed.push(format!("{title}: invalid direct file"));
                continue;
            }
            if build_id == 0 || token.is_empty() {
                failed.push(format!("{title}: sign in to Nexi to receive it"));
                continue;
            }
            status(state, "profiles", &format!("Downloading {name}…"), false);
            let mut payload = Map::new();
            payload.insert("task".into(), json!("shared"));
            payload.insert("on".into(), json!(true));
            payload.insert("label".into(), json!(format!("Downloading {name}")));
            emit(state, "busy", payload);
            if let Err(error) =
                shared_download_file(state, build_id, &sha1, &target, token, size)
            {
                failed.push(format!("{title}: {error}"));
                continue;
            }
            let mut new_entry = Map::new();
            new_entry.insert("filename".into(), json!(name));
            new_entry.insert("version_id".into(), json!(sha1));
            new_entry.insert(
                "version_number".into(),
                json!(field_str(Some(item), "version_number")),
            );
            new_entry.insert("project_id".into(), json!(project));
            new_entry.insert("slug".into(), json!(field_str(Some(item), "slug")));
            new_entry.insert("title".into(), json!(field_str(Some(item), "title")));
            new_entry.insert("source".into(), json!("file"));
            new_entry.insert("sha1".into(), json!(sha1));
            new_entry.insert("size".into(), json!(size));
            state_map.insert(project.clone(), Value::Object(new_entry));
            if !current.is_empty() && current != name {
                let _ = fs::remove_file(folder.join(&current));
            }
            changed += 1;
            continue;
        }

        if !entry.is_empty()
            && folder.join(&current).is_file()
            && (version_id.is_empty() || map_str(&entry, "version_id") == version_id)
        {
            continue;
        }
        let (file, version) = match shared_item_file(item, kind, game, loader) {
            Ok(pair) => pair,
            Err(error) => {
                failed.push(format!("{title}: {error}"));
                continue;
            }
        };
        let raw_name = {
            let from_file = file
                .as_ref()
                .map(|value| field_str(Some(value), "filename"))
                .unwrap_or_default();
            if from_file.is_empty() {
                field_str(Some(item), "filename")
            } else {
                from_file
            }
        };
        let Some(file_value) = file.as_ref() else {
            failed.push(format!("{title}: no downloadable file"));
            continue;
        };
        if raw_name.is_empty() {
            failed.push(format!("{title}: no downloadable file"));
            continue;
        }
        let name = safe_name(&raw_name);
        let target = folder.join(&name);
        if !target.is_file() {
            status(state, "profiles", &format!("Downloading {name}…"), false);
            let mut payload = Map::new();
            payload.insert("task".into(), json!("shared"));
            payload.insert("on".into(), json!(true));
            payload.insert("label".into(), json!(format!("Downloading {name}")));
            emit(state, "busy", payload);
            let url = field_str(Some(file_value), "url");
            let size = as_int(file_value.get("size"), 0);
            let expected = if size > 0 { Some(size as u64) } else { None };
            if let Err(error) =
                crate::net::download_file(&url, &target, expected, None, 180, |_, _| {})
            {
                failed.push(format!("{title}: {error}"));
                continue;
            }
        }
        if let Some(version_value) = version.as_ref() {
            let entry_value = content::mod_state_entry(
                version_value,
                file_value,
                project,
                &field_str(Some(item), "slug"),
                &field_str(Some(item), "title"),
                &source,
                "",
            );
            state_map.insert(project.clone(), entry_value);
        } else {
            let resolved_version = if !version_id.is_empty() {
                version_id.clone()
            } else {
                version
                    .as_ref()
                    .map(|value| field_str(Some(value), "id"))
                    .unwrap_or_default()
            };
            let mut new_entry = Map::new();
            new_entry.insert("filename".into(), json!(name));
            new_entry.insert("version_id".into(), json!(resolved_version));
            new_entry.insert(
                "version_number".into(),
                json!(field_str(Some(item), "version_number")),
            );
            new_entry.insert("project_id".into(), json!(project));
            new_entry.insert("slug".into(), json!(field_str(Some(item), "slug")));
            new_entry.insert("title".into(), json!(field_str(Some(item), "title")));
            new_entry.insert("source".into(), json!(source));
            state_map.insert(project.clone(), Value::Object(new_entry));
        }
        if !current.is_empty() && current != name {
            let _ = fs::remove_file(folder.join(&current));
        }
        changed += 1;
    }

    let mut removed = 0usize;
    let existing: Vec<String> = state_map.keys().cloned().collect();
    for project in existing {
        if desired.contains_key(&project) {
            continue;
        }
        let raw_name = if state_map
            .get(&project)
            .map(Value::is_object)
            .unwrap_or(false)
        {
            field_str(state_map.get(&project), "filename")
        } else {
            String::new()
        };
        let name = safe_name(&raw_name);
        if !name.is_empty() {
            let _ = fs::remove_file(folder.join(&name));
        }
        state_map.remove(&project);
        removed += 1;
    }

    if kind == "mod" {
        content::write_mods_state(root, &state_map);
    } else {
        let mut full = packs_full.take().unwrap_or_default();
        full.insert(kind.to_string(), Value::Object(state_map));
        content::write_packs_state(root, &full);
    }
    (changed, removed, failed)
}

// -- apply --------------------------------------------------------------------

/// Make a profile match a shared build; worlds are never touched.
fn shared_apply(
    state: &Arc<AppState>,
    instance: &mut Value,
    build: &Value,
) -> Result<(usize, usize, Vec<String>), String> {
    let empty = json!({});
    let definition = build
        .get("definition")
        .filter(|value| value.is_object())
        .unwrap_or(&empty);
    let base = field_str(Some(definition), "mc_version").trim().to_string();
    if base.is_empty() {
        return Err("the shared build has no Minecraft version".to_string());
    }
    let raw_loader = field_str(Some(definition), "loader");
    let loader = if raw_loader.is_empty() {
        "any".to_string()
    } else {
        raw_loader.to_lowercase()
    };
    let loader_version = field_str(Some(definition), "loader_version")
        .trim()
        .to_string();
    let name = {
        let value = field_str(Some(build), "name");
        if value.is_empty() {
            "shared build".to_string()
        } else {
            value
        }
    };
    let root = instance_root(instance);

    status(state, "profiles", &format!("Applying “{name}”…"), false);
    super::loaders::content_prepare_base(state, &base, "profiles", None)?;
    let mut version = base.clone();
    if SHARED_LOADERS.contains(&loader.as_str()) && !loader_version.is_empty() {
        let mc_root = crate::config::minecraft_dir().to_string_lossy().to_string();
        let mut profile = crate::loaders::find_loader_profile(
            &loader,
            &base,
            &loader_version,
            &mc_root,
            crate::config::OS_NAME,
            crate::config::ARCH,
        );
        if profile.is_empty() {
            if let Err(error) = super::loaders::content_ensure_java(state, &base, None) {
                crate::logging::warn(
                    "shared",
                    &format!("shared: Java could not be prepared: {error}"),
                );
            }
            status(
                state,
                "profiles",
                &format!("Installing {loader} {loader_version}…"),
                false,
            );
            profile = super::loaders::content_install_loader(
                state,
                &loader,
                &base,
                &loader_version,
                "profiles",
                None,
            )?;
        }
        if profile.is_empty() {
            return Err(format!("{loader} {loader_version} could not be installed"));
        }
        version = profile;
    }
    if let Some(object) = instance.as_object_mut() {
        object.insert("version".into(), json!(version));
    }

    let build_id = int_or(build.get("id"), 0);
    let (_account, token, _error) = super::nexi::token_account(state, "");
    let mods = definition
        .get("mods")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let (mut changed, mut removed, mut failed) = shared_apply_items(
        state, &root, &mods, "mod", &base, &loader, build_id, &token,
    );
    let packs = definition
        .get("packs")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    for kind in SHARED_PACK_KINDS {
        let items = packs
            .get(kind)
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let (kind_changed, kind_removed, kind_failed) = shared_apply_items(
            state, &root, &items, kind, &base, &loader, build_id, &token,
        );
        changed += kind_changed;
        removed += kind_removed;
        failed.extend(kind_failed);
    }

    let mut link = shared_link(instance);
    if !link.is_empty() && failed.is_empty() {
        let owner = build
            .get("owner")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        link.insert("revision".into(), json!(int_or(build.get("revision"), 1)));
        link.insert("fingerprint".into(), json!(shared_fingerprint(definition)));
        link.insert("name".into(), json!(name));
        let owner_name = {
            let nick = map_str(&owner, "nick");
            if nick.is_empty() {
                map_str(&owner, "account_name")
            } else {
                nick
            }
        };
        link.insert("owner_name".into(), json!(owner_name));
        link.insert("updated".into(), json!(field_str(Some(build), "updated")));
        if let Some(object) = instance.as_object_mut() {
            object.insert("shared".into(), Value::Object(link));
        }
    }
    crate::state::write_instance(&root, instance);
    Ok((changed, removed, failed))
}

// -- remote -------------------------------------------------------------------

struct SharedError {
    missing: bool,
    message: String,
}

impl SharedError {
    fn other(message: impl Into<String>) -> Self {
        Self {
            missing: false,
            message: message.into(),
        }
    }

    fn missing(message: impl Into<String>) -> Self {
        Self {
            missing: true,
            message: message.into(),
        }
    }
}

fn shared_push(
    state: &Arc<AppState>,
    instance: &mut Value,
    token: &str,
    definition: Option<&Value>,
) -> Result<(bool, Vec<String>), SharedError> {
    let computed: Value;
    let definition = match definition {
        Some(value) => value,
        None => {
            computed = shared_profile_definition(state, instance)
                .map_err(SharedError::other)?
                .0;
            &computed
        }
    };
    let mut link = shared_link(instance);
    let fingerprint = shared_fingerprint(definition);
    let build_id = int_or(link.get("build_id"), 0);
    let mut build = json!({
        "id": build_id,
        "files": link.get("files").cloned().unwrap_or_else(|| json!([])),
    });
    let mut changed = false;
    if fingerprint != map_str(&link, "fingerprint") {
        let old_name = map_str(&link, "name");
        let payload_name = if old_name.is_empty() {
            field_str(Some(instance), "name")
        } else {
            old_name
        };
        let payload = json!({
            "definition": definition,
            "name": payload_name,
            "description": map_str(&link, "description"),
        });
        let (ok, data) = super::nexi::nexi_call(
            state,
            &format!("/api/nexi/builds/{build_id}"),
            Some(&payload),
            token,
            "",
        );
        if !ok {
            if data.get("status").and_then(Value::as_i64) == Some(404) {
                return Err(SharedError::missing("The owner deleted this shared build."));
            }
            let message = field_str(Some(&data), "error");
            return Err(SharedError::other(if message.is_empty() {
                "Could not update the shared build.".to_string()
            } else {
                message
            }));
        }
        build = data
            .get("build")
            .cloned()
            .filter(Value::is_object)
            .unwrap_or_else(|| json!({}));
        let mut revision = int_or(build.get("revision"), 0);
        if revision == 0 {
            revision = int_or(link.get("revision"), 1);
        }
        link.insert("revision".into(), json!(revision));
        link.insert("fingerprint".into(), json!(fingerprint));
        let build_name = field_str(Some(&build), "name");
        let previous_name = map_str(&link, "name");
        link.insert(
            "name".into(),
            json!(if build_name.is_empty() {
                previous_name
            } else {
                build_name
            }),
        );
        link.insert("updated".into(), json!(field_str(Some(&build), "updated")));
        link.insert(
            "files".into(),
            json!(build
                .get("files")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default()),
        );
        let root = instance_root(instance);
        if let Some(object) = instance.as_object_mut() {
            object.insert("shared".into(), Value::Object(link.clone()));
        }
        crate::state::write_instance(&root, instance);
        changed = true;
    }
    let upload_failed = shared_upload_missing(state, instance, definition, &build, token);
    link.insert(
        "files".into(),
        json!(build
            .get("files")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()),
    );
    let root = instance_root(instance);
    if let Some(object) = instance.as_object_mut() {
        object.insert("shared".into(), Value::Object(link));
    }
    crate::state::write_instance(&root, instance);
    Ok((changed, upload_failed))
}

fn shared_pull(
    state: &Arc<AppState>,
    instance: &mut Value,
    link: &Map<String, Value>,
    token: &str,
    build: Option<&Value>,
) -> Result<(usize, usize, Vec<String>, Value), SharedError> {
    let pulled: Value;
    let build = match build {
        Some(value) => value,
        None => {
            let build_id = int_or(link.get("build_id"), 0);
            let (ok, data) = super::nexi::nexi_call(
                state,
                &format!("/api/nexi/builds/{build_id}"),
                None,
                token,
                "",
            );
            if !ok {
                if data.get("status").and_then(Value::as_i64) == Some(404) {
                    return Err(SharedError::missing("The owner deleted this shared build."));
                }
                let message = field_str(Some(&data), "error");
                return Err(SharedError::other(if message.is_empty() {
                    "Could not read the shared build.".to_string()
                } else {
                    message
                }));
            }
            pulled = data
                .get("build")
                .cloned()
                .filter(Value::is_object)
                .unwrap_or_else(|| json!({}));
            &pulled
        }
    };
    let (changed, removed, failed) =
        shared_apply(state, instance, build).map_err(SharedError::other)?;
    Ok((changed, removed, failed, build.clone()))
}

// -- public methods -----------------------------------------------------------

/// The card in Profile settings: link, remote build and friends.
pub fn shared_info(state: &Arc<AppState>) -> Value {
    let instance = active_instance(state);
    let (account, token, error) = super::nexi::token_account(state, "");
    let mut result = json!({
        "ok": true,
        "signed_in": !token.is_empty(),
        "account": field_str(account.as_ref(), "name"),
        "instance": field_str(instance.as_ref(), "name"),
        "linked": false,
        "owner": false,
        "link": {},
        "build": null,
        "missing": false,
        "friends": [],
        "error": "",
    });
    let Some(instance) = instance else {
        return result;
    };
    let link = shared_link(&instance);
    if link.is_empty() {
        return result;
    }
    result["linked"] = json!(true);
    let owner = util::truthy(link.get("owner"));
    result["owner"] = json!(owner);
    let mut link_out = Map::new();
    for key in [
        "build_id",
        "owner",
        "revision",
        "name",
        "owner_name",
        "description",
    ] {
        if let Some(value) = link.get(key) {
            link_out.insert(key.to_string(), value.clone());
        }
    }
    result["link"] = Value::Object(link_out);
    if token.is_empty() {
        result["error"] = json!(error);
        return result;
    }
    let build_id = int_or(link.get("build_id"), 0);
    let (ok, data) = super::nexi::nexi_call(
        state,
        &format!("/api/nexi/builds/{build_id}"),
        None,
        &token,
        "",
    );
    if !ok {
        if data.get("status").and_then(Value::as_i64) == Some(404) {
            result["missing"] = json!(true);
        } else {
            let message = field_str(Some(&data), "error");
            result["error"] = json!(if message.is_empty() {
                "Could not read the shared build.".to_string()
            } else {
                message
            });
        }
        return result;
    }
    let build = data
        .get("build")
        .cloned()
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    result["build"] = build.clone();
    if owner {
        let (ok2, friends) = super::nexi::nexi_call(state, "/api/nexi/friends", None, &token, "");
        let members: BTreeSet<String> = build
            .get("members")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .map(|item| field_str(Some(item), "id"))
                    .collect()
            })
            .unwrap_or_default();
        let rows = if ok2 {
            friends
                .get("friends")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        let mut list = Vec::new();
        for item in rows {
            if !item.is_object() {
                continue;
            }
            let id = field_str(Some(&item), "id");
            let name = {
                let nick = field_str(Some(&item), "nick");
                if !nick.is_empty() {
                    nick
                } else {
                    let account_name = field_str(Some(&item), "account_name");
                    if !account_name.is_empty() {
                        account_name
                    } else {
                        field_str(Some(&item), "nexi_id")
                    }
                }
            };
            list.push(json!({
                "id": item.get("id").cloned().unwrap_or(Value::Null),
                "name": name,
                "handle": field_str(Some(&item), "handle"),
                "added": members.contains(&id),
                "online": util::truthy(item.get("online")),
            }));
        }
        result["friends"] = Value::Array(list);
    }
    result
}

/// Builds shared with the player, for the Home panel.
pub fn shared_available(state: &Arc<AppState>) -> Value {
    let (_account, token, error) = super::nexi::token_account(state, "");
    if token.is_empty() {
        return json!({"ok": true, "signed_in": false, "builds": [], "error": error});
    }
    let (ok, data) = super::nexi::nexi_call(state, "/api/nexi/builds", None, &token, "");
    if !ok {
        let message = field_str(Some(&data), "error");
        return json!({
            "ok": false,
            "signed_in": true,
            "builds": [],
            "error": if message.is_empty() {
                "Could not load shared builds.".to_string()
            } else {
                message
            },
        });
    }
    let local = shared_local_slugs(state);
    let empty = json!({});
    let mut builds = Vec::new();
    for build in data
        .get("builds")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
    {
        if !build.is_object() {
            continue;
        }
        let definition = build
            .get("definition")
            .filter(|value| value.is_object())
            .unwrap_or(&empty);
        let owner = build
            .get("owner")
            .filter(|value| value.is_object())
            .unwrap_or(&empty);
        let packs = definition
            .get("packs")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let packs_count: usize = packs
            .values()
            .map(|value| value.as_array().map(|items| items.len()).unwrap_or(0))
            .sum();
        let name = {
            let value = field_str(Some(&build), "name");
            if value.is_empty() {
                "Shared build".to_string()
            } else {
                value
            }
        };
        let owner_name = {
            let nick = field_str(Some(owner), "nick");
            if !nick.is_empty() {
                nick
            } else {
                let account_name = field_str(Some(owner), "account_name");
                if !account_name.is_empty() {
                    account_name
                } else {
                    let nexi_id = field_str(Some(owner), "nexi_id");
                    if nexi_id.is_empty() {
                        "Friend".to_string()
                    } else {
                        nexi_id
                    }
                }
            }
        };
        let id_key = field_str(Some(&build), "id");
        let loader = {
            let value = field_str(Some(definition), "loader");
            if value.is_empty() {
                "any".to_string()
            } else {
                value
            }
        };
        builds.push(json!({
            "id": build.get("id").cloned().unwrap_or(Value::Null),
            "name": name,
            "description": field_str(Some(&build), "description"),
            "revision": int_or(build.get("revision"), 1),
            "owner_name": owner_name,
            "owner_id": owner.get("id").cloned().unwrap_or(Value::Null),
            "is_owner": util::truthy(build.get("is_owner")),
            "members": build.get("members").and_then(Value::as_array).map(|items| items.len()).unwrap_or(0),
            "mc_version": field_str(Some(definition), "mc_version"),
            "loader": loader,
            "loader_version": field_str(Some(definition), "loader_version"),
            "mods": definition.get("mods").and_then(Value::as_array).map(|items| items.len()).unwrap_or(0),
            "packs": packs_count,
            "local_slug": local.get(&id_key).cloned().unwrap_or_else(|| json!("")),
        }));
    }
    json!({"ok": true, "signed_in": true, "builds": builds})
}

/// Publish the active profile, or update its shared definition.
pub fn shared_publish(state: &Arc<AppState>, name: &str, description: &str) -> Value {
    let Some(mut instance) = active_instance(state) else {
        return json!({"ok": false, "error": "Select a profile first."});
    };
    let (account, token, error) = super::nexi::token_account(state, "");
    if token.is_empty() {
        return json!({
            "ok": false,
            "signed_in": account.is_some(),
            "error": if error.is_empty() { "Sign in to Nexi first.".to_string() } else { error },
        });
    }
    let link = shared_link(&instance);
    if !link.is_empty() && !util::truthy(link.get("owner")) {
        return json!({
            "ok": false,
            "error": "This profile follows a friend's build. Stop following it first to publish your own.",
        });
    }
    let (definition, skipped) = match shared_profile_definition(state, &instance) {
        Ok(pair) => pair,
        Err(exc) => {
            return json!({"ok": false, "error": format!("Could not read this profile: {exc}")})
        }
    };
    if field_str(Some(&definition), "mc_version").is_empty() {
        return json!({"ok": false, "error": "This profile has no Minecraft version."});
    }
    let version_id = field_str(Some(&instance), "version");
    let mc_root = crate::config::minecraft_dir().to_string_lossy().to_string();
    let meta = crate::versions::version_meta(&mc_root, &version_id);
    let loader = match crate::versions::load_version(&meta, &mc_root) {
        Ok(text) => crate::versions::detect_loader(&text),
        Err(_) => field_str(Some(&definition), "loader"),
    };
    if !SHARED_LOADERS.contains(&loader.as_str()) && loader != "any" {
        return json!({"ok": false, "error": format!("{loader} profiles can't be shared yet.")});
    }
    let build_name = {
        let trimmed = name.trim();
        let candidate: String = if !trimmed.is_empty() {
            trimmed.chars().take(64).collect()
        } else {
            let instance_name = field_str(Some(&instance), "name");
            if !instance_name.is_empty() {
                instance_name.chars().take(64).collect()
            } else {
                "Shared build".to_string()
            }
        };
        if candidate.is_empty() {
            "Shared build".to_string()
        } else {
            candidate
        }
    };
    let desc: String = description.trim().chars().take(300).collect();
    let payload = json!({
        "name": build_name,
        "description": desc,
        "definition": definition,
    });
    let old_link = !link.is_empty();
    let (ok, data) = if old_link {
        let build_id = int_or(link.get("build_id"), 0);
        super::nexi::nexi_call(
            state,
            &format!("/api/nexi/builds/{build_id}"),
            Some(&payload),
            &token,
            "",
        )
    } else {
        super::nexi::nexi_call(state, "/api/nexi/builds", Some(&payload), &token, "")
    };
    if !ok {
        let message = field_str(Some(&data), "error");
        return json!({
            "ok": false,
            "error": if message.is_empty() {
                "Could not publish the shared build.".to_string()
            } else {
                message
            },
        });
    }
    let build = data
        .get("build")
        .cloned()
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    let mut build_id = int_or(build.get("id"), 0);
    if build_id == 0 {
        build_id = int_or(link.get("build_id"), 0);
    }
    let stored_name = {
        let value = field_str(Some(&build), "name");
        if value.is_empty() {
            build_name.clone()
        } else {
            value
        }
    };
    let mut new_link = Map::new();
    new_link.insert("build_id".into(), json!(build_id));
    new_link.insert("owner".into(), json!(true));
    new_link.insert("revision".into(), json!(int_or(build.get("revision"), 1)));
    new_link.insert("fingerprint".into(), json!(shared_fingerprint(&definition)));
    new_link.insert("name".into(), json!(stored_name));
    new_link.insert("owner_name".into(), json!(field_str(account.as_ref(), "name")));
    new_link.insert("description".into(), json!(desc));
    new_link.insert(
        "files".into(),
        json!(build
            .get("files")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()),
    );
    shared_store_link(&mut instance, Some(new_link));
    let upload_failed = shared_upload_missing(state, &instance, &definition, &build, &token);
    let mut link_now = shared_link(&instance);
    link_now.insert(
        "files".into(),
        json!(build
            .get("files")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()),
    );
    if let Some(object) = instance.as_object_mut() {
        object.insert("shared".into(), Value::Object(link_now));
    }
    crate::state::write_instance(&instance_root(&instance), &instance);
    let slug = field_str(Some(&instance), "_slug");
    crate::logging::info(
        "shared",
        &format!(
            "Shared build {} saved for {:?} (revision {})",
            field_str(Some(&build), "id"),
            slug,
            field_str(Some(&build), "revision")
        ),
    );
    emit_refresh(state, &slug);
    if !upload_failed.is_empty() {
        let message = format!(
            "Shared build saved, but {} direct file(s) could not be uploaded: {}",
            upload_failed.len(),
            upload_failed.iter().take(3).cloned().collect::<Vec<_>>().join("; ")
        );
        return json!({
            "ok": true,
            "warning": true,
            "message": message,
            "state": super::profiles::state(state),
        });
    }
    let mut message = if old_link {
        format!(
            "Shared build updated (revision {}).",
            field_str(Some(&build), "revision")
        )
    } else {
        format!("Published \"{build_name}\" to your friends.")
    };
    if skipped > 0 {
        message.push_str(&format!(
            " {skipped} hand-installed file(s) stay local — use Export profile to pass them along."
        ));
    }
    json!({"ok": true, "message": message, "state": super::profiles::state(state)})
}

/// Owner deletes the remote build; a member stops following it.
pub fn shared_unpublish(state: &Arc<AppState>) -> Value {
    let Some(mut instance) = active_instance(state) else {
        return json!({"ok": false, "error": "Select a profile first."});
    };
    let link = shared_link(&instance);
    if link.is_empty() {
        return json!({"ok": false, "error": "This profile is not shared."});
    }
    let (account, token, _error) = super::nexi::token_account(state, "");
    let owner = util::truthy(link.get("owner"));
    let build_id = int_or(link.get("build_id"), 0);
    if !token.is_empty() {
        if owner {
            let (ok, data) = super::nexi::nexi_call(
                state,
                &format!("/api/nexi/builds/{build_id}"),
                None,
                &token,
                "DELETE",
            );
            if !ok && data.get("status").and_then(Value::as_i64) != Some(404) {
                let message = field_str(Some(&data), "error");
                return json!({
                    "ok": false,
                    "error": if message.is_empty() {
                        "Could not delete the shared build.".to_string()
                    } else {
                        message
                    },
                });
            }
        } else {
            let site_id = field_str(account.as_ref(), "site_id");
            if !site_id.is_empty() {
                let member_id = site_id.trim().parse::<i64>().unwrap_or(0);
                let _ = super::nexi::nexi_call(
                    state,
                    &format!("/api/nexi/builds/{build_id}/members/{member_id}"),
                    None,
                    &token,
                    "DELETE",
                );
            }
        }
    }
    shared_store_link(&mut instance, None);
    let slug = field_str(Some(&instance), "_slug");
    crate::logging::info(
        "shared",
        &format!(
            "Shared build {} unlinked from {:?}",
            map_str(&link, "build_id"),
            slug
        ),
    );
    emit_refresh(state, &slug);
    let message = if owner {
        "The shared build was deleted — friends keep their files but stop receiving updates."
            .to_string()
    } else {
        let name = map_str(&link, "name");
        format!(
            "Stopped following \"{}\".",
            if name.is_empty() { "the build".to_string() } else { name }
        )
    };
    json!({"ok": true, "message": message, "state": super::profiles::state(state)})
}

pub fn shared_add_member(state: &Arc<AppState>, user_id: &str) -> Value {
    let link = active_instance(state)
        .map(|instance| shared_link(&instance))
        .unwrap_or_default();
    if link.is_empty() || !util::truthy(link.get("owner")) {
        return json!({"ok": false, "error": "Publish this profile before adding friends."});
    }
    let Ok(user_id) = user_id.trim().parse::<i64>() else {
        return json!({"ok": false, "error": "That friend is invalid."});
    };
    let (_account, token, error) = super::nexi::token_account(state, "");
    if token.is_empty() {
        return json!({
            "ok": false,
            "error": if error.is_empty() { "Sign in to Nexi first.".to_string() } else { error },
        });
    }
    let build_id = int_or(link.get("build_id"), 0);
    let (ok, data) = super::nexi::nexi_call(
        state,
        &format!("/api/nexi/builds/{build_id}/members"),
        Some(&json!({"id": user_id})),
        &token,
        "",
    );
    if !ok {
        let message = field_str(Some(&data), "error");
        return json!({
            "ok": false,
            "error": if message.is_empty() {
                "Could not add that friend.".to_string()
            } else {
                message
            },
        });
    }
    json!({
        "ok": true,
        "message": "Friend added to the shared build.",
        "info": shared_info(state),
    })
}

pub fn shared_remove_member(state: &Arc<AppState>, user_id: &str) -> Value {
    let link = active_instance(state)
        .map(|instance| shared_link(&instance))
        .unwrap_or_default();
    if link.is_empty() {
        return json!({"ok": false, "error": "This profile is not shared."});
    }
    let Ok(user_id) = user_id.trim().parse::<i64>() else {
        return json!({"ok": false, "error": "That friend is invalid."});
    };
    let (_account, token, error) = super::nexi::token_account(state, "");
    if token.is_empty() {
        return json!({
            "ok": false,
            "error": if error.is_empty() { "Sign in to Nexi first.".to_string() } else { error },
        });
    }
    let build_id = int_or(link.get("build_id"), 0);
    let (ok, data) = super::nexi::nexi_call(
        state,
        &format!("/api/nexi/builds/{build_id}/members/{user_id}"),
        None,
        &token,
        "DELETE",
    );
    if !ok {
        let message = field_str(Some(&data), "error");
        return json!({
            "ok": false,
            "error": if message.is_empty() {
                "Could not remove that friend.".to_string()
            } else {
                message
            },
        });
    }
    json!({
        "ok": true,
        "message": "Friend removed from the shared build.",
        "info": shared_info(state),
    })
}

/// Create a local profile that follows a build shared with the player.
pub fn shared_join(state: &Arc<AppState>, build_id: &str) -> Value {
    let (account, token, error) = super::nexi::token_account(state, "");
    if token.is_empty() {
        return json!({
            "ok": false,
            "signed_in": account.is_some(),
            "error": if error.is_empty() { "Sign in to Nexi first.".to_string() } else { error },
        });
    }
    let Ok(build_id) = build_id.trim().parse::<i64>() else {
        return json!({"ok": false, "error": "That shared build is invalid."});
    };
    {
        let core = state.core.lock().unwrap();
        for instance in &core.instances {
            let link = shared_link(instance);
            if !link.is_empty() && map_str(&link, "build_id") == build_id.to_string() {
                let name = field_str(Some(instance), "name");
                return json!({
                    "ok": false,
                    "error": format!("This shared build is already in \"{name}\"."),
                });
            }
        }
    }
    let (ok, data) = super::nexi::nexi_call(
        state,
        &format!("/api/nexi/builds/{build_id}"),
        None,
        &token,
        "",
    );
    if !ok {
        let message = field_str(Some(&data), "error");
        return json!({
            "ok": false,
            "error": if message.is_empty() {
                "Could not read the shared build.".to_string()
            } else {
                message
            },
        });
    }
    let build = data
        .get("build")
        .cloned()
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    let empty = json!({});
    let definition = build
        .get("definition")
        .filter(|value| value.is_object())
        .unwrap_or(&empty);
    let base = field_str(Some(definition), "mc_version").trim().to_string();
    if base.is_empty() {
        return json!({"ok": false, "error": "The shared build has no Minecraft version."});
    }
    let raw_build_name = field_str(Some(&build), "name");
    let build_name = if raw_build_name.is_empty() {
        "Shared build".to_string()
    } else {
        raw_build_name.clone()
    };
    let name = shared_unique_name(state, &build_name);
    let owner = build
        .get("owner")
        .filter(|value| value.is_object())
        .unwrap_or(&empty);
    state.core.lock().unwrap().busy = "shared".to_string();
    busy_event(state, "shared", true);
    let result = (|| -> Value {
        let default_ram = state.core.lock().unwrap().default_ram;
        let mut instance = content::create_instance(&name, &base, default_ram);
        super::create::apply_default_banner(&instance, &base, &|text| {
            crate::logging::info("shared", text)
        });
        let owner_name = {
            let nick = field_str(Some(owner), "nick");
            if nick.is_empty() {
                field_str(Some(owner), "account_name")
            } else {
                nick
            }
        };
        let mut link = Map::new();
        link.insert("build_id".into(), json!(build_id));
        link.insert("owner".into(), json!(false));
        link.insert("revision".into(), json!(0));
        link.insert("fingerprint".into(), json!(""));
        link.insert(
            "name".into(),
            json!(if raw_build_name.is_empty() {
                name.clone()
            } else {
                raw_build_name
            }),
        );
        link.insert("owner_name".into(), json!(owner_name));
        link.insert(
            "description".into(),
            json!(field_str(Some(&build), "description")),
        );
        shared_store_link(&mut instance, Some(link));
        let slug = field_str(Some(&instance), "_slug");
        {
            let mut core = state.core.lock().unwrap();
            core.refresh_instances(Some(slug.clone()));
            core.save();
        }
        emit_refresh(state, &slug);
        match shared_apply(state, &mut instance, &build) {
            Err(exc) => {
                let slug = field_str(Some(&instance), "_slug");
                state
                    .core
                    .lock()
                    .unwrap()
                    .refresh_instances(Some(slug));
                let message = format!(
                    "Added \"{name}\", but the files are not ready yet: {exc}. It will retry automatically."
                );
                status(state, "profiles", &message, true);
                json!({
                    "ok": false,
                    "partial": true,
                    "error": message,
                    "state": super::profiles::state(state),
                })
            }
            Ok((changed, removed, failed)) => {
                let slug = field_str(Some(&instance), "_slug");
                state
                    .core
                    .lock()
                    .unwrap()
                    .refresh_instances(Some(slug.clone()));
                if !failed.is_empty() {
                    let message = format!(
                        "Added \"{name}\" — {changed} item(s) downloaded, {} will retry: {}",
                        failed.len(),
                        failed.iter().take(3).cloned().collect::<Vec<_>>().join("; ")
                    );
                    status(state, "profiles", &message, true);
                    return json!({
                        "ok": true,
                        "warning": true,
                        "message": message,
                        "state": super::profiles::state(state),
                    });
                }
                let mut message =
                    format!("Added \"{name}\" with {changed} item(s) from the shared build.");
                if removed > 0 {
                    message.push_str(&format!(" Removed {removed} leftover item(s)."));
                }
                status(state, "profiles", &message, false);
                crate::logging::info(
                    "shared",
                    &format!("Shared build {build_id} joined as {:?}", slug),
                );
                json!({
                    "ok": true,
                    "message": message,
                    "state": super::profiles::state(state),
                })
            }
        }
    })();
    state.core.lock().unwrap().busy.clear();
    busy_event(state, "shared", false);
    result
}

fn sync_error_result(state: &Arc<AppState>, error: SharedError) -> Value {
    if error.missing {
        status(state, "profiles", &error.message, true);
        return json!({
            "ok": false,
            "missing": true,
            "error": error.message,
            "state": super::profiles::state(state),
        });
    }
    let message = format!("Shared build sync failed: {}", error.message);
    status(state, "profiles", &message, true);
    json!({"ok": false, "error": message, "state": super::profiles::state(state)})
}

/// Push owner changes or pull a newer revision for the active profile.
pub fn shared_sync(state: &Arc<AppState>) -> Value {
    let Some(mut instance) = active_instance(state) else {
        return json!({"ok": false, "error": "Select a profile first."});
    };
    let link = shared_link(&instance);
    if link.is_empty() {
        return json!({"ok": false, "error": "This profile is not linked to a shared build."});
    }
    let (account, token, error) = super::nexi::token_account(state, "");
    if token.is_empty() {
        return json!({
            "ok": false,
            "signed_in": account.is_some(),
            "error": if error.is_empty() { "Sign in to Nexi first.".to_string() } else { error },
        });
    }
    state.core.lock().unwrap().busy = "shared".to_string();
    busy_event(state, "shared", true);
    let result = (|| -> Value {
        if util::truthy(link.get("owner")) {
            let (changed, upload_failed) = match shared_push(state, &mut instance, &token, None) {
                Ok(pair) => pair,
                Err(error) => return sync_error_result(state, error),
            };
            if !upload_failed.is_empty() {
                let message = format!(
                    "{} direct file(s) could not be uploaded and will retry: {}",
                    upload_failed.len(),
                    upload_failed.iter().take(3).cloned().collect::<Vec<_>>().join("; ")
                );
                status(state, "profiles", &message, true);
                return json!({
                    "ok": true,
                    "warning": true,
                    "changed": changed,
                    "message": message,
                    "state": super::profiles::state(state),
                });
            }
            let message = if changed {
                "Shared build updated — friends get the new revision on their next check."
            } else {
                "The shared build is already up to date."
            };
            status(state, "profiles", message, false);
            json!({
                "ok": true,
                "changed": changed,
                "message": message,
                "state": super::profiles::state(state),
            })
        } else {
            let previous = int_or(link.get("revision"), 0);
            let (changed, removed, failed, build) =
                match shared_pull(state, &mut instance, &link, &token, None) {
                    Ok(value) => value,
                    Err(error) if error.missing => {
                        status(state, "profiles", &error.message, true);
                        return json!({
                            "ok": false,
                            "missing": true,
                            "error": error.message,
                            "state": super::profiles::state(state),
                        });
                    }
                    Err(error) => return sync_error_result(state, error),
                };
            if !failed.is_empty() {
                let message = format!(
                    "Updated {changed} item(s); {} failed and will retry: {}",
                    failed.len(),
                    failed.iter().take(3).cloned().collect::<Vec<_>>().join("; ")
                );
                status(state, "profiles", &message, true);
                return json!({
                    "ok": true,
                    "warning": true,
                    "changed": changed,
                    "message": message,
                    "state": super::profiles::state(state),
                });
            }
            let message = if changed > 0 || removed > 0 || int_or(build.get("revision"), 1) != previous
            {
                "Updated to the latest revision."
            } else {
                "Already up to date with the shared build."
            };
            status(state, "profiles", message, false);
            json!({
                "ok": true,
                "changed": changed,
                "message": message,
                "build": build,
                "state": super::profiles::state(state),
            })
        }
    })();
    state.core.lock().unwrap().busy.clear();
    busy_event(state, "shared", false);
    result
}

/// Quiet periodic sync: owners push changes, members pull revisions.
pub fn shared_auto_sync(state: &Arc<AppState>) -> Value {
    let (_account, token, _error) = super::nexi::token_account(state, "");
    if token.is_empty() {
        return json!({"ok": true, "signed_in": false, "changed": 0});
    }
    enum Pending {
        Push(Value, Value),
        Pull(Value, Map<String, Value>, Value),
    }
    let instances: Vec<Value> = state.core.lock().unwrap().instances.clone();
    let mut pending: Vec<Pending> = Vec::new();
    for instance in &instances {
        let link = shared_link(instance);
        if link.is_empty() {
            continue;
        }
        let checked: Result<Option<Pending>, String> = (|| {
            if util::truthy(link.get("owner")) {
                let (definition, _skipped) = shared_profile_definition(state, instance)?;
                if shared_fingerprint(&definition) != map_str(&link, "fingerprint") {
                    return Ok(Some(Pending::Push(instance.clone(), definition)));
                }
            } else {
                let build_id = int_or(link.get("build_id"), 0);
                let (ok, data) = super::nexi::nexi_call(
                    state,
                    &format!("/api/nexi/builds/{build_id}"),
                    None,
                    &token,
                    "",
                );
                if !ok {
                    return Ok(None);
                }
                let build = data
                    .get("build")
                    .cloned()
                    .filter(Value::is_object)
                    .unwrap_or_else(|| json!({}));
                let empty = json!({});
                let definition = build
                    .get("definition")
                    .filter(|value| value.is_object())
                    .unwrap_or(&empty)
                    .clone();
                if int_or(build.get("revision"), 1) != int_or(link.get("revision"), 0)
                    || shared_fingerprint(&definition) != map_str(&link, "fingerprint")
                {
                    return Ok(Some(Pending::Pull(
                        instance.clone(),
                        link.clone(),
                        build,
                    )));
                }
            }
            Ok(None)
        })();
        match checked {
            Ok(Some(item)) => pending.push(item),
            Ok(None) => {}
            Err(exc) => crate::logging::debug(
                "shared",
                &format!(
                    "shared auto check failed for {:?}: {exc}",
                    field_str(Some(instance), "_slug")
                ),
            ),
        }
    }
    if pending.is_empty() {
        return json!({"ok": true, "signed_in": true, "changed": 0});
    }
    state.core.lock().unwrap().busy = "shared".to_string();
    busy_event(state, "shared", true);
    let mut changed = 0i64;
    for action in pending {
        match action {
            Pending::Push(mut instance, definition) => {
                match shared_push(state, &mut instance, &token, Some(&definition)) {
                    Ok((pushed, upload_failed)) => {
                        if pushed {
                            changed += 1;
                        }
                        if !upload_failed.is_empty() {
                            crate::logging::warn(
                                "shared",
                                &format!(
                                    "shared auto sync: {} direct file(s) failed to upload for {:?}: {}",
                                    upload_failed.len(),
                                    field_str(Some(&instance), "_slug"),
                                    upload_failed
                                        .iter()
                                        .take(3)
                                        .cloned()
                                        .collect::<Vec<_>>()
                                        .join("; ")
                                ),
                            );
                        }
                    }
                    Err(error) => crate::logging::warn(
                        "shared",
                        &format!("shared auto sync failed: {}", error.message),
                    ),
                }
            }
            Pending::Pull(mut instance, link, build) => {
                match shared_pull(state, &mut instance, &link, &token, Some(&build)) {
                    Ok((got, removed, failed, _build)) => {
                        if !failed.is_empty() {
                            crate::logging::warn(
                                "shared",
                                &format!(
                                    "shared auto sync: {} item(s) failed for {:?}",
                                    failed.len(),
                                    field_str(Some(&instance), "_slug")
                                ),
                            );
                        } else {
                            changed += std::cmp::max(1, (got + removed) as i64);
                        }
                    }
                    Err(error) => crate::logging::warn(
                        "shared",
                        &format!(
                            "shared auto sync failed for {:?}: {}",
                            field_str(Some(&instance), "_slug"),
                            error.message
                        ),
                    ),
                }
            }
        }
    }
    state.core.lock().unwrap().busy.clear();
    busy_event(state, "shared", false);
    if changed > 0 {
        let selected = {
            let mut core = state.core.lock().unwrap();
            let slug = core.selected_slug.clone();
            core.refresh_instances(Some(slug.clone()));
            core.save();
            slug
        };
        emit_refresh(state, &selected);
        status(
            state,
            "profiles",
            &format!("Shared builds updated ({changed} change(s))."),
            false,
        );
    }
    json!({"ok": true, "signed_in": true, "changed": changed})
}

// -- dispatch -----------------------------------------------------------------

pub fn dispatch(
    state: &Arc<AppState>,
    method: &str,
    args: &[Value],
) -> Option<Result<Value, String>> {
    match method {
        "shared_info" => Some(Ok(shared_info(state))),
        "shared_available" => Some(Ok(shared_available(state))),
        "shared_publish" => Some(Ok(shared_publish(
            state,
            &arg_str(args, 0),
            &arg_str(args, 1),
        ))),
        "shared_unpublish" => Some(Ok(shared_unpublish(state))),
        "shared_add_member" => Some(Ok(shared_add_member(state, &arg_str(args, 0)))),
        "shared_remove_member" => Some(Ok(shared_remove_member(state, &arg_str(args, 0)))),
        "shared_join" => Some(Ok(shared_join(state, &arg_str(args, 0)))),
        "shared_sync" => Some(Ok(shared_sync(state))),
        "shared_auto_sync" => Some(Ok(shared_auto_sync(state))),
        _ => None,
    }
}
