//! HTTP client, proxy/DNS settings and the in-memory network log
//! (port of the core of ``nexi/net.py``).

use std::collections::HashSet;
use std::fs;
use std::io::{Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, RwLock};
use std::time::{Duration, Instant};

use chrono::Local;
use serde_json::{json, Value};

use crate::config;

static NETWORK_LOG: Mutex<Vec<Value>> = Mutex::new(Vec::new());
static NETWORK_SEQ: Mutex<u64> = Mutex::new(0);
static PROXY: RwLock<String> = RwLock::new(String::new());
static DNS: RwLock<String> = RwLock::new(String::new());
static FAILED: Mutex<Option<HashSet<String>>> = Mutex::new(None);

pub fn sanitize_url(url: &str) -> String {
    crate::netops::sanitize_url_for_log(url)
}

pub fn network_event(level: &str, message: &str) {
    let sanitized = if message.contains("://") {
        message
            .split_whitespace()
            .map(|word| {
                if word.contains("://") {
                    sanitize_url(word)
                } else {
                    word.to_string()
                }
            })
            .collect::<Vec<_>>()
            .join(" ")
    } else {
        message.to_string()
    };
    let mut seq = NETWORK_SEQ.lock().unwrap();
    *seq += 1;
    let entry = json!({
        "seq": *seq,
        "time": Local::now().format("%H:%M:%S").to_string(),
        "level": level,
        "message": sanitized,
    });
    let mut log = NETWORK_LOG.lock().unwrap();
    log.push(entry);
    let len = log.len();
    if len > 400 {
        let drop = len - 400;
        log.drain(0..drop);
    }
}

pub fn network_log() -> Vec<Value> {
    NETWORK_LOG.lock().unwrap().clone()
}

pub fn clear_log() {
    NETWORK_LOG.lock().unwrap().clear();
}

pub fn proxy_url() -> String {
    PROXY.read().unwrap().clone()
}

pub fn set_proxy(value: &str) {
    *PROXY.write().unwrap() = value.to_string();
}

pub fn set_dns(value: &str) {
    *DNS.write().unwrap() = value.to_string();
}

pub fn dns_value() -> String {
    DNS.read().unwrap().clone()
}

pub fn reset_host_state() {
    *FAILED.lock().unwrap() = Some(HashSet::new());
}

pub fn failed_hosts() -> Vec<String> {
    FAILED
        .lock()
        .unwrap()
        .as_ref()
        .map(|set| {
            let mut items: Vec<String> = set.iter().cloned().collect();
            items.sort();
            items
        })
        .unwrap_or_default()
}

pub fn note_failed_host(host: &str) {
    if host.is_empty() {
        return;
    }
    let mut guard = FAILED.lock().unwrap();
    guard.get_or_insert_with(HashSet::new).insert(host.to_lowercase());
}

fn agent(timeout: Duration) -> ureq::Agent {
    let mut builder = ureq::AgentBuilder::new()
        .timeout(timeout)
        .user_agent(config::USER_AGENT);
    let proxy = proxy_url();
    if !proxy.is_empty() {
        if let Ok(parsed) = ureq::Proxy::new(&proxy) {
            builder = builder.proxy(parsed);
        }
    }
    builder.build()
}

pub fn url_host(url: &str) -> String {
    crate::netops::url_host(url)
}

fn check_public(url: &str) -> Result<(), String> {
    let lower = url.trim().to_lowercase();
    if !lower.starts_with("http://") && !lower.starts_with("https://") {
        return Err(format!("Download URL scheme not allowed: {}", url));
    }
    if crate::netops::url_is_private(url) {
        return Err(format!(
            "Download from private/local host not allowed: {}",
            url_host(url)
        ));
    }
    Ok(())
}

fn error_text(error: ureq::Error) -> String {
    match error {
        ureq::Error::Status(code, response) => {
            let text = response.into_string().unwrap_or_default();
            format!("HTTP {code}: {}", text.chars().take(200).collect::<String>())
        }
        ureq::Error::Transport(transport) => transport.to_string(),
    }
}

pub fn http_get(url: &str, timeout_secs: u64) -> Result<Vec<u8>, String> {
    let started = Instant::now();
    let response = agent(Duration::from_secs(timeout_secs)).get(url).call();
    match response {
        Ok(resp) => {
            let mut data = Vec::new();
            resp.into_reader()
                .read_to_end(&mut data)
                .map_err(|error| error.to_string())?;
            network_event(
                "ok",
                &format!(
                    "GET {} ({} bytes, {} ms)",
                    sanitize_url(url),
                    data.len(),
                    started.elapsed().as_millis()
                ),
            );
            Ok(data)
        }
        Err(error) => {
            let text = error_text(error);
            network_event("error", &format!("GET {}: {}", sanitize_url(url), text));
            note_failed_host(&url_host(url));
            Err(text)
        }
    }
}

pub fn http_get_string(url: &str, timeout_secs: u64) -> Result<String, String> {
    let data = http_get(url, timeout_secs)?;
    Ok(String::from_utf8_lossy(&data).to_string())
}

pub fn http_get_json(url: &str, timeout_secs: u64) -> Result<Value, String> {
    let text = http_get_string(url, timeout_secs)?;
    serde_json::from_str(&text).map_err(|error| format!("Invalid JSON from {url}: {error}"))
}

/// Send an arbitrary request. ``form`` encodes the body as
/// ``application/x-www-form-urlencoded``.
pub fn http_json_request(
    method: &str,
    url: &str,
    body: Option<&Value>,
    token: Option<&str>,
    timeout_secs: u64,
    form: bool,
) -> Result<Value, String> {
    let agent = agent(Duration::from_secs(timeout_secs));
    let mut request = agent.request(method, url);
    if let Some(token) = token {
        if !token.is_empty() {
            request = request.set("Authorization", &format!("Bearer {token}"));
        }
    }
    let response = match body {
        Some(Value::Object(map)) if form => {
            let pairs: Vec<(String, String)> = map
                .iter()
                .map(|(key, value)| {
                    (
                        key.clone(),
                        match value {
                            Value::String(text) => text.clone(),
                            other => other.to_string(),
                        },
                    )
                })
                .collect();
            let refs: Vec<(&str, &str)> = pairs
                .iter()
                .map(|(key, value)| (key.as_str(), value.as_str()))
                .collect();
            request.send_form(&refs)
        }
        Some(payload) => request.set("Content-Type", "application/json").send_string(&payload.to_string()),
        None => match method {
            "POST" | "PUT" => request.set("Content-Type", "application/json").send_string("{}"),
            _ => request.call(),
        },
    };
    match response {
        Ok(resp) => {
            let text = resp.into_string().map_err(|error| error.to_string())?;
            if text.trim().is_empty() {
                return Ok(json!({}));
            }
            serde_json::from_str(&text).map_err(|error| format!("Invalid JSON: {error}"))
        }
        Err(error) => Err(error_text(error)),
    }
}

/// JSON request with the HTTP status separated from the body on failure.
///
/// ``Ok`` carries the parsed JSON body; ``Err((Some(code), body))`` is an HTTP
/// error response (status >= 400), ``Err((None, text))`` a transport error.
pub fn http_json_response(
    method: &str,
    url: &str,
    body: Option<&Value>,
    token: Option<&str>,
    timeout_secs: u64,
) -> Result<Value, (Option<u16>, String)> {
    let agent = agent(Duration::from_secs(timeout_secs));
    let mut request = agent
        .request(method, url)
        .set("Accept", "application/json")
        .set("User-Agent", config::USER_AGENT);
    if let Some(token) = token {
        if !token.is_empty() {
            request = request.set("Authorization", &format!("Bearer {token}"));
        }
    }
    let response = match body {
        Some(payload) => request
            .set("Content-Type", "application/json")
            .send_string(&payload.to_string()),
        None => request.call(),
    };
    match response {
        Ok(resp) => {
            let text = resp.into_string().map_err(|error| (None, error.to_string()))?;
            if text.trim().is_empty() {
                return Ok(json!({}));
            }
            serde_json::from_str(&text).map_err(|_| (Some(200), "__INVALID_JSON__".to_string()))
        }
        Err(ureq::Error::Status(code, resp)) => {
            let text = resp.into_string().unwrap_or_default();
            Err((Some(code), text))
        }
        Err(ureq::Error::Transport(transport)) => Err((None, transport.to_string())),
    }
}

pub fn probe_url(url: &str, timeout_secs: u64) -> Value {
    let started = Instant::now();
    let agent = agent(Duration::from_secs(timeout_secs));
    let result = agent.get(url).call();
    match result {
        Ok(resp) => {
            let status = resp.status();
            let mut sink = Vec::new();
            let _ = resp.into_reader().take(2048).read_to_end(&mut sink);
            json!({
                "ok": true,
                "status": status,
                "note": "",
                "ms": started.elapsed().as_millis() as u64,
            })
        }
        Err(ureq::Error::Status(code, _)) => json!({
            "ok": true,
            "status": code,
            "note": format!("HTTP {code}"),
            "ms": started.elapsed().as_millis() as u64,
        }),
        Err(error) => {
            let text = match error {
                ureq::Error::Transport(transport) => transport.to_string(),
                other => other.to_string(),
            };
            json!({
                "ok": false,
                "status": 0,
                "ms": started.elapsed().as_millis() as u64,
                "error": text,
            })
        }
    }
}

fn network_targets() -> Vec<(&'static str, &'static str, &'static str, String)> {
    vec![
        ("launchermeta", "Mojang launcher metadata", "game", "https://launchermeta.mojang.com/mc/game/version_manifest_v2.json".into()),
        ("piston-meta", "Mojang version metadata", "game", "https://piston-meta.mojang.com/mc/game/version_manifest_v2.json".into()),
        ("piston-data", "Mojang game files", "game", "https://piston-data.mojang.com/".into()),
        ("libraries", "Mojang libraries", "game", "https://libraries.minecraft.net/org/ow2/asm/asm/9.6/asm-9.6.jar".into()),
        ("resources", "Mojang assets", "game", "https://resources.download.minecraft.net/00/000b09dd0ac7ce50943baa154ca37fe22fadf602".into()),
        ("launcher-content", "Mojang launcher artwork", "game", "https://launchercontent.mojang.com/v2/javaPatchNotes.json".into()),
        ("minecraft-wiki", "Minecraft Wiki", "game", "https://minecraft.wiki/api.php?action=query&format=json".into()),
        ("mojang-auth", "Mojang auth", "auth", "https://authserver.mojang.com/".into()),
        ("mojang-session", "Mojang session server", "auth", "https://sessionserver.mojang.com/session/minecraft/profile/069a79f444e94726a5befca90e38aaf5".into()),
        ("mojang-services", "Mojang login services", "auth", "https://api.minecraftservices.com/minecraft/profile".into()),
        ("mojang-skins", "Mojang skin textures", "auth", "https://textures.minecraft.net/".into()),
        ("microsoft-login", "Microsoft sign-in", "auth", "https://login.microsoftonline.com/consumers/oauth2/v2.0/devicecode".into()),
        ("xbox-user", "Xbox Live auth", "auth", "https://user.auth.xboxlive.com/".into()),
        ("xbox-xsts", "Xbox security token", "auth", "https://xsts.auth.xboxlive.com/".into()),
        ("modrinth-api", "Modrinth API", "mods", format!("{}/tag/game_version", config::MODRINTH_API)),
        ("modrinth-cdn", "Modrinth files", "mods", "https://cdn.modrinth.com/data/AANobbMI/icon.png".into()),
        ("curseforge-api", "CurseForge API", "mods", "https://api.curseforge.com/v1/mods/search?gameId=432&classId=6&searchFilter=jei&pageSize=1".into()),
        ("curseforge-site", "CurseForge site", "mods", "https://www.curseforge.com/".into()),
        ("curseforge-files", "CurseForge files", "mods", "https://mediafilez.forgecdn.net/".into()),
        ("cfwidget", "CFWidget lookup", "mods", "https://api.cfwidget.com/".into()),
        ("fabric", "Fabric maven", "loaders", "https://maven.fabricmc.net/net/fabricmc/fabric-loader/maven-metadata.xml".into()),
        ("fabric-meta", "Fabric meta", "loaders", "https://meta.fabricmc.net/v2/versions/loader".into()),
        ("quilt-meta", "Quilt meta", "loaders", "https://meta.quiltmc.org/v3/versions/loader".into()),
        ("forge", "Forge maven", "loaders", "https://maven.minecraftforge.net/net/minecraftforge/forge/maven-metadata.xml".into()),
        ("forge-promotions", "Forge promotions", "loaders", "https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json".into()),
        ("neoforge", "NeoForge maven (official)", "loaders", "https://maven.neoforged.net/releases/net/neoforged/neoforge/maven-metadata.xml".into()),
        ("prism-meta", "Prism meta (NeoForge fallback)", "loaders", "https://meta.prismlauncher.org/v1/net.neoforged/index.json".into()),
        ("github-api", "GitHub API (updates)", "updates", "https://api.github.com/".into()),
        ("github-files", "GitHub release files", "updates", "https://objects.githubusercontent.com/".into()),
    ]
}

pub fn network_check() -> Value {
    let targets = network_targets();
    let started = Local::now().format("%H:%M:%S").to_string();
    let results: Vec<Value> = std::thread::scope(|scope| {
        let handles: Vec<_> = targets
            .iter()
            .map(|(key, label, group, url)| {
                let url = url.clone();
                scope.spawn(move || {
                    let mut outcome = probe_url(&url, 15);
                    outcome["key"] = json!(key);
                    outcome["label"] = json!(label);
                    outcome["url"] = json!(url);
                    outcome["group"] = json!(group);
                    outcome
                })
            })
            .collect();
        handles.into_iter().filter_map(|handle| handle.join().ok()).collect()
    });
    for item in &results {
        let label = item.get("label").and_then(Value::as_str).unwrap_or("");
        if item.get("ok").and_then(Value::as_bool).unwrap_or(false) {
            network_event(
                "ok",
                &format!(
                    "check: {label} is reachable ({} ms)",
                    item.get("ms").and_then(Value::as_u64).unwrap_or(0)
                ),
            );
        } else {
            let url = item.get("url").and_then(Value::as_str).unwrap_or("");
            note_failed_host(&url_host(url));
            network_event(
                "error",
                &format!(
                    "check: {label} is unreachable ({})",
                    item.get("error").and_then(Value::as_str).unwrap_or("")
                ),
            );
        }
    }
    let groups = [
        ("game", "Game files"),
        ("auth", "Accounts & skins"),
        ("mods", "Mods"),
        ("loaders", "Loaders"),
        ("updates", "Updates"),
    ]
    .iter()
    .map(|(id, title)| json!({"id": id, "title": title}))
    .collect::<Vec<_>>();
    json!({
        "results": results,
        "blocked": failed_hosts(),
        "time": started,
        "groups": groups,
    })
}

/// Download *url* to *target*, reporting progress to *on_progress*.
/// Returns the number of bytes written.
pub fn download_file<F>(
    url: &str,
    target: &Path,
    expected_size: Option<u64>,
    cancel: Option<&AtomicBool>,
    timeout_secs: u64,
    mut on_progress: F,
) -> Result<u64, String>
where
    F: FnMut(u64, u64),
{
    check_public(url)?;
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let tmp = target.with_extension(format!(
        "{}.part",
        target
            .extension()
            .map(|ext| ext.to_string_lossy().to_string())
            .unwrap_or_default()
    ));
    let agent = agent(Duration::from_secs(timeout_secs));
    let response = agent
        .get(url)
        .call()
        .map_err(|error| {
            let text = error_text(error);
            network_event("error", &format!("GET {}: {}", sanitize_url(url), text));
            text
        })?;
    let total = expected_size
        .or_else(|| {
            response
                .header("Content-Length")
                .and_then(|value| value.parse::<u64>().ok())
        })
        .unwrap_or(0);
    let mut reader = response.into_reader();
    let mut file = fs::File::create(&tmp).map_err(|error| error.to_string())?;
    let mut buffer = [0u8; 64 * 1024];
    let mut done: u64 = 0;
    let mut last_report = Instant::now();
    loop {
        if let Some(flag) = cancel {
            if flag.load(Ordering::SeqCst) {
                drop(file);
                let _ = fs::remove_file(&tmp);
                return Err("Cancelled".into());
            }
        }
        let read = reader.read(&mut buffer).map_err(|error| error.to_string())?;
        if read == 0 {
            break;
        }
        file.write_all(&buffer[..read]).map_err(|error| error.to_string())?;
        done += read as u64;
        if last_report.elapsed().as_millis() >= 80 {
            on_progress(done, total);
            last_report = Instant::now();
        }
    }
    file.flush().map_err(|error| error.to_string())?;
    drop(file);
    fs::rename(&tmp, target).map_err(|error| error.to_string())?;
    on_progress(done, total.max(done));
    Ok(done)
}
