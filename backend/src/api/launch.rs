//! Game process lifecycle (port of ``nexi/api/launch.py``).

use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::io::{self, BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStderr, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{json, Map, Value};

use crate::config;
use crate::state::{self, AppState};
use crate::util;

use super::{arg, arg_str, emit, log_line};

const SESSION_MARKER_FILE: &str = "game_session.json";
const PLAYTIME_POLL_SECONDS: u64 = 2;
const PRESENCE_HEARTBEAT_SECONDS: f64 = 60.0;

enum LaunchErr {
    Cancel,
    Fail(String),
}

struct GameProcess {
    pid: u32,
    child: Option<Mutex<Child>>,
    exit: Mutex<Option<i32>>,
}

impl GameProcess {
    fn poll(&self) -> Option<i32> {
        if let Some(code) = *self.exit.lock().unwrap() {
            return Some(code);
        }
        if let Some(child_mutex) = &self.child {
            let mut child = child_mutex.lock().unwrap();
            match child.try_wait() {
                Ok(Some(status)) => {
                    let code = status.code().unwrap_or(-1);
                    drop(child);
                    *self.exit.lock().unwrap() = Some(code);
                    Some(code)
                }
                Ok(None) => None,
                Err(_) => {
                    drop(child);
                    *self.exit.lock().unwrap() = Some(-1);
                    Some(-1)
                }
            }
        } else if pid_alive(self.pid as i64) {
            None
        } else {
            *self.exit.lock().unwrap() = Some(0);
            Some(0)
        }
    }
}

#[derive(Default)]
struct GameRuntime {
    processes: HashMap<String, Arc<GameProcess>>,
    launching: HashSet<String>,
    launch_cancel: HashMap<String, Arc<AtomicBool>>,
    stop_requested: HashSet<u32>,
    last_crash: Option<Value>,
    stderr_tail: HashMap<u32, VecDeque<String>>,
    adopted: bool,
}

fn runtime() -> &'static Mutex<GameRuntime> {
    static RUNTIME: OnceLock<Mutex<GameRuntime>> = OnceLock::new();
    RUNTIME.get_or_init(|| Mutex::new(GameRuntime::default()))
}

/// Tell the page which launch step is running now (account, java, files, start).
fn emit_launch_stage(state: &Arc<AppState>, slug: &str, stage: &str) {
    let mut payload = Map::new();
    payload.insert("slug".into(), json!(slug));
    payload.insert("stage".into(), json!(stage));
    emit(state, "launch_stage", payload);
}

fn game_line(state: &Arc<AppState>, line: &str) {
    let mut payload = Map::new();
    payload.insert("line".into(), json!(line));
    emit(state, "game", payload);
}

fn log_game(state: &Arc<AppState>, text: &str) {
    let _ = state;
    log_line(state, "game", text);
}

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

fn mc_root() -> PathBuf {
    config::minecraft_dir()
}

fn mc_root_string() -> String {
    mc_root().to_string_lossy().to_string()
}

fn instance_game_dir(root: &Path) -> PathBuf {
    root.join("minecraft")
}

fn instance_mods_dir(root: &Path) -> PathBuf {
    instance_game_dir(root).join("mods")
}

fn pre_commands_of(instance: &Value) -> Vec<String> {
    match instance.get("pre_commands") {
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| str_of(Some(item)).trim().to_string())
            .filter(|item| !item.is_empty())
            .collect(),
        _ => Vec::new(),
    }
}

/// Run one pre-load command through the system shell in the build's game
/// folder. A non-zero exit code stops the launch and is reported back.
fn run_pre_command(command: &str, cwd: &Path) -> Result<(), String> {
    let mut cmd;
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd = Command::new("cmd");
        cmd.args(["/C", command]);
        cmd.creation_flags(0x0800_0000);
    }
    #[cfg(not(windows))]
    {
        cmd = Command::new("sh");
        cmd.args(["-c", command]);
    }
    if cwd.is_dir() {
        cmd.current_dir(cwd);
    }
    let output = cmd.output().map_err(|error| error.to_string())?;
    if output.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let detail = if !stderr.is_empty() {
        stderr
    } else if !stdout.is_empty() {
        stdout
    } else {
        match output.status.code() {
            Some(code) => format!("exit code {code}"),
            None => "terminated".to_string(),
        }
    };
    let detail: String = detail.chars().take(300).collect();
    Err(format!("\"{command}\" ({detail})"))
}

fn now_secs() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

fn random_hex() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{:016x}{:016x}", nanos as u64, std::process::id())
}

fn stamp() -> String {
    chrono::Local::now().format("%Y%m%d-%H%M%S").to_string()
}

// -- offline identity ---------------------------------------------------------

fn md5(data: &[u8]) -> [u8; 16] {
    const S: [u32; 64] = [
        7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5,
        9, 14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10,
        15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
    ];
    const K: [u32; 64] = [
        0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613,
        0xfd469501, 0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193,
        0xa679438e, 0x49b40821, 0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d,
        0x02441453, 0xd8a1e681, 0xe7d3fbc8, 0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed,
        0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a, 0xfffa3942, 0x8771f681, 0x6d9d6122,
        0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70, 0x289b7ec6, 0xeaa127fa,
        0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665, 0xf4292244,
        0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
        0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb,
        0xeb86d391,
    ];
    let mut msg = data.to_vec();
    let bit_len = (data.len() as u64).wrapping_mul(8);
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_le_bytes());
    let mut a0: u32 = 0x67452301;
    let mut b0: u32 = 0xefcdab89;
    let mut c0: u32 = 0x98badcfe;
    let mut d0: u32 = 0x10325476;
    for chunk in msg.chunks(64) {
        let mut m = [0u32; 16];
        for i in 0..16 {
            m[i] = u32::from_le_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        let (mut a, mut b, mut c, mut d) = (a0, b0, c0, d0);
        for i in 0..64 {
            let (f, g) = match i / 16 {
                0 => ((b & c) | ((!b) & d), i),
                1 => ((d & b) | ((!d) & c), (5 * i + 1) % 16),
                2 => (b ^ c ^ d, (3 * i + 5) % 16),
                _ => (c ^ (b | (!d)), (7 * i) % 16),
            };
            let temp = d;
            d = c;
            c = b;
            let sum = a
                .wrapping_add(f)
                .wrapping_add(K[i])
                .wrapping_add(m[g]);
            b = b.wrapping_add(sum.rotate_left(S[i]));
            a = temp;
        }
        a0 = a0.wrapping_add(a);
        b0 = b0.wrapping_add(b);
        c0 = c0.wrapping_add(c);
        d0 = d0.wrapping_add(d);
    }
    let mut out = [0u8; 16];
    for (i, word) in [a0, b0, c0, d0].iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&word.to_le_bytes());
    }
    out
}

fn offline_uuid(name: &str) -> String {
    let data = format!("OfflinePlayer:{name}");
    let mut hash = md5(data.as_bytes());
    hash[6] = (hash[6] & 0x0f) | 0x30;
    hash[8] = (hash[8] & 0x3f) | 0x80;
    let hex: String = hash.iter().map(|b| format!("{b:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    )
}

// -- process / session helpers -----------------------------------------------

#[cfg(windows)]
fn pid_alive(pid: i64) -> bool {
    use std::ffi::c_void;
    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut c_void;
        fn WaitForSingleObject(handle: *mut c_void, ms: u32) -> u32;
        fn CloseHandle(handle: *mut c_void) -> i32;
    }
    if pid <= 0 || pid > u32::MAX as i64 {
        return false;
    }
    const SYNCHRONIZE: u32 = 0x0010_0000;
    unsafe {
        let handle = OpenProcess(SYNCHRONIZE, 0, pid as u32);
        if handle.is_null() {
            return false;
        }
        let result = WaitForSingleObject(handle, 0);
        CloseHandle(handle);
        result == 0x102
    }
}

#[cfg(not(windows))]
fn pid_alive(_pid: i64) -> bool {
    false
}

fn session_marker() -> PathBuf {
    config::data_dir().join(SESSION_MARKER_FILE)
}

fn read_sessions() -> Map<String, Value> {
    util::read_json(&session_marker())
        .and_then(|value| match value {
            Value::Object(map) => Some(map),
            _ => None,
        })
        .unwrap_or_default()
}

fn write_sessions(data: &Map<String, Value>) {
    let path = session_marker();
    if data.is_empty() {
        let _ = fs::remove_file(&path);
    } else {
        let _ = util::write_json(&path, &Value::Object(data.clone()));
    }
}

fn remember_session(slug: &str, name: &str, pid: u32) {
    let mut data = read_sessions();
    data.insert(
        slug.to_string(),
        json!({"name": name, "pid": pid, "started": now_secs()}),
    );
    write_sessions(&data);
}

fn forget_session(slug: &str, pid: Option<u32>) {
    let mut data = read_sessions();
    if let Some(current) = data.get(slug).cloned() {
        if let Some(pid) = pid {
            if as_int(current.get("pid")) != pid as i64 {
                return;
            }
        }
        data.remove(slug);
        write_sessions(&data);
    }
}

fn adopt_previous_sessions() {
    let mut spawned: Vec<(String, Arc<GameProcess>)> = Vec::new();
    {
        let mut rt = runtime().lock().unwrap();
        if rt.adopted {
            return;
        }
        rt.adopted = true;
        let data = read_sessions();
        let mut changed = false;
        let mut kept = Map::new();
        for (slug, info) in data {
            let pid = as_int(info.get("pid"));
            if pid <= 0 || !pid_alive(pid) {
                changed = true;
                continue;
            }
            kept.insert(slug.clone(), info);
            if rt.processes.contains_key(&slug) {
                continue;
            }
            let process = Arc::new(GameProcess {
                pid: pid as u32,
                child: None,
                exit: Mutex::new(None),
            });
            rt.processes.insert(slug.clone(), process.clone());
            spawned.push((slug, process));
        }
        if changed {
            write_sessions(&kept);
        }
    }
    for (slug, process) in spawned {
        crate::logging::info("game", &format!("game {slug:?} is still running (pid {}) - reattached", process.pid));
        spawn_watch(None, slug, process);
    }
}

pub fn running_slugs() -> Vec<String> {
    adopt_previous_sessions();
    let mut rt = runtime().lock().unwrap();
    let keys: Vec<String> = rt.processes.keys().cloned().collect();
    let mut slugs = Vec::new();
    for slug in keys {
        let alive = rt
            .processes
            .get(&slug)
            .map(|process| process.poll().is_none())
            .unwrap_or(false);
        if alive {
            slugs.push(slug);
        } else {
            rt.processes.remove(&slug);
        }
    }
    slugs
}

pub fn is_instance_running(slug: &str) -> bool {
    running_slugs().iter().any(|item| item == slug)
}

pub fn launching_slugs() -> Vec<String> {
    let rt = runtime().lock().unwrap();
    let mut items: Vec<String> = rt.launching.iter().cloned().collect();
    items.sort();
    items
}

pub fn is_launching() -> bool {
    !runtime().lock().unwrap().launching.is_empty()
}

fn stderr_tail(pid: u32) -> String {
    let rt = runtime().lock().unwrap();
    rt.stderr_tail
        .get(&pid)
        .map(|lines| lines.iter().cloned().collect::<Vec<_>>().join("\n"))
        .unwrap_or_default()
}

fn remember_stderr(pid: u32, line: &str) {
    let mut rt = runtime().lock().unwrap();
    let lines = rt.stderr_tail.entry(pid).or_default();
    lines.push_back(line.to_string());
    while lines.len() > 300 {
        lines.pop_front();
    }
    if rt.stderr_tail.len() > 8 {
        if let Some(first) = rt.stderr_tail.keys().next().cloned() {
            if first != pid {
                rt.stderr_tail.remove(&first);
            }
        }
    }
}

fn spawn_stderr_reader(state: Arc<AppState>, pid: u32, stderr: ChildStderr) {
    let _ = std::thread::Builder::new()
        .name("nexi-game-stderr".into())
        .spawn(move || {
            let reader = BufReader::new(stderr);
            for line in reader.lines() {
                let Ok(raw) = line else { break };
                let text = raw.trim_end().to_string();
                if !text.is_empty() {
                    game_line(&state, &text);
                    remember_stderr(pid, &text);
                }
            }
        });
}

// -- crash explanation / repairs ---------------------------------------------

fn instance_for(state: &Arc<AppState>, slug: &str) -> Option<Value> {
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

fn explain_crash(state: &Arc<AppState>, slug: &str, exit_code: i32, stderr: &str) -> Value {
    let Some(instance) = instance_for(state, slug) else {
        return json!({});
    };
    let root = PathBuf::from(str_of(instance.get("_root")));
    let game_dir = instance_game_dir(&root);
    let mods_dir = instance_mods_dir(&root);
    let mods_present = fs::read_dir(&mods_dir)
        .map(|entries| {
            entries.flatten().any(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .to_lowercase()
                    .ends_with(".jar")
            })
        })
        .unwrap_or(false);
    let (core_ram, java_override) = {
        let core = state.core.lock().unwrap();
        (core.ram, !core.java_path.is_empty())
    };
    let ram = match instance.get("ram").and_then(|v| v.as_i64()) {
        Some(value) if value > 0 => value,
        _ => core_ram,
    };
    let text = crate::crashtool::diagnose(
        &game_dir.to_string_lossy(),
        exit_code as i64,
        ram,
        config::RAM_MAX,
        java_override,
        mods_present,
        game_dir.join("options.txt").is_file(),
        stderr,
    );
    serde_json::from_str(&text).unwrap_or_else(|_| json!({}))
}

fn world_backups(state: &Arc<AppState>, slug: &str) -> Value {
    let Some(instance) = instance_for(state, slug) else {
        return json!({"ok": false, "error": "Select a profile first."});
    };
    let root = PathBuf::from(str_of(instance.get("_root")));
    let folder = root.join("backups");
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
        let Ok(file) = fs::File::open(&path) else { continue };
        let Ok(metadata) = path.metadata() else { continue };
        let Ok(mut archive) = zip::ZipArchive::new(file) else { continue };
        let mut worlds: Vec<String> = Vec::new();
        for index in 0..archive.len() {
            let Ok(entry) = archive.by_index(index) else { continue };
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

fn world_restore(state: &Arc<AppState>, slug: &str, archive: &str, world: &str) -> Value {
    let Some(instance) = instance_for(state, slug) else {
        return json!({"ok": false, "error": "Select a profile first."});
    };
    let root = PathBuf::from(str_of(instance.get("_root")));
    let backups = root.join("backups");
    let name = Path::new(archive)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("");
    let source = backups.join(name);
    if name.is_empty() || !source.is_file() {
        return json!({"ok": false, "error": "That backup no longer exists."});
    }
    let saves = instance_game_dir(&root).join("saves");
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
        if !world.is_empty() {
            found.retain(|item| item == world);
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

pub fn crash_fix(state: &Arc<AppState>, action: &str, slug: &str) -> Value {
    let Some(instance) = instance_for(state, slug) else {
        return json!({"ok": false, "error": "That profile no longer exists."});
    };
    let slug = str_of(instance.get("_slug"));
    let root = PathBuf::from(str_of(instance.get("_root")));
    let game_dir = instance_game_dir(&root);
    match action {
        "raise_ram" => {
            let (current, selected) = {
                let core = state.core.lock().unwrap();
                let current = match instance.get("ram").and_then(|v| v.as_i64()) {
                    Some(value) if value > 0 => value,
                    _ => core.ram,
                };
                (current, core.selected_slug.clone())
            };
            let target = config::RAM_MAX.min(4.max(current + 2));
            if target <= current {
                return json!({
                    "ok": false,
                    "error": format!(
                        "Memory is already at the maximum ({} GB). Close other programs or remove heavy mods.",
                        config::RAM_MAX
                    ),
                });
            }
            {
                let mut core = state.core.lock().unwrap();
                if let Some(index) = core
                    .instances
                    .iter()
                    .position(|item| str_of(item.get("_slug")) == slug)
                {
                    core.instances[index]["ram"] = json!(target);
                    state::write_instance(&root, &core.instances[index]);
                }
                if selected == slug {
                    core.ram = target;
                }
                core.save();
                let selected_now = core.selected_slug.clone();
                core.refresh_instances(Some(selected_now));
            }
            emit(state, "refresh", Map::new());
            json!({
                "ok": true,
                "message": format!("Memory raised to {target} GB. Start the game again."),
                "state": super::profiles::state(state),
            })
        }
        "reset_java" => {
            let has_java = !state.core.lock().unwrap().java_path.is_empty();
            if !has_java {
                return json!({
                    "ok": false,
                    "error": "The launcher already picks Java for this version automatically.",
                });
            }
            let result = super::base::set_java(state, &[json!("")]).unwrap_or_else(|e| json!({"ok": false, "error": e}));
            if !util::truthy(result.get("ok")) {
                return result;
            }
            json!({
                "ok": true,
                "message": "Custom Java disabled - the launcher will use the runtime this version expects.",
                "state": super::profiles::state(state),
            })
        }
        "verify_files" => {
            let selected = state.core.lock().unwrap().selected_slug.clone();
            if selected != slug {
                let _ = super::profiles::refresh_instances(state, &[json!(slug)]);
            }
            let mut result = super::create::verify_files(state, &[])
                .unwrap_or_else(|e| json!({"ok": false, "error": e}));
            if util::truthy(result.get("ok")) {
                result["state"] = super::profiles::state(state);
            }
            result
        }
        "disable_mods" => {
            let mods = game_dir.join("mods");
            if !mods.is_dir() {
                return json!({"ok": false, "error": "This profile has no mods folder."});
            }
            let target = game_dir.join(format!("mods.disabled-{}", stamp()));
            if let Err(error) = fs::rename(&mods, &target) {
                return json!({
                    "ok": false,
                    "error": format!("Could not move the mods folder: {error}"),
                });
            }
            let target_name = target
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("mods.disabled")
                .to_string();
            crate::logging::info("game", &format!("mods disabled for {slug:?}: {target_name}"));
            emit(state, "refresh", Map::new());
            json!({
                "ok": true,
                "message": format!(
                    "Mods moved to {target_name}. Rename that folder back to 'mods' to enable them again."
                ),
                "state": super::profiles::state(state),
            })
        }
        "reset_graphics" => {
            let options = game_dir.join("options.txt");
            if !options.is_file() {
                return json!({"ok": false, "error": "options.txt has already been removed."});
            }
            let backup_name = format!("options.txt.bak-{}", stamp());
            let backup = game_dir.join(&backup_name);
            if let Err(error) = fs::rename(&options, &backup) {
                return json!({
                    "ok": false,
                    "error": format!("Could not reset options.txt: {error}"),
                });
            }
            crate::logging::info("game", &format!("options.txt reset for {slug:?}: {backup_name}"));
            json!({
                "ok": true,
                "message": "Graphics settings were reset. Start the game again.",
                "state": super::profiles::state(state),
            })
        }
        _ => json!({"ok": false, "error": "Unknown crash repair."}),
    }
}

pub fn crash_plan(state: &Arc<AppState>, slug: &str) -> Value {
    let Some(instance) = instance_for(state, slug) else {
        return json!({
            "ok": false,
            "error": "That profile no longer exists.",
            "actions": [],
            "manual": [],
        });
    };
    let slug = str_of(instance.get("_slug"));
    let root = PathBuf::from(str_of(instance.get("_root")));
    let game_dir = instance_game_dir(&root);
    let crash = {
        let rt = runtime().lock().unwrap();
        match &rt.last_crash {
            Some(last) if str_of(last.get("slug")) == slug => last
                .get("crash")
                .filter(|value| value.is_object())
                .cloned()
                .unwrap_or_else(|| json!({})),
            _ => json!({}),
        }
    };
    let kind = {
        let value = str_of(crash.get("kind"));
        if value.is_empty() {
            "unknown".to_string()
        } else {
            value
        }
    };
    let mut actions: Vec<Value> = Vec::new();
    let mut manual: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    {
        let mut add = |kind_name: &str,
                       label: &str,
                       detail: &str,
                       severity: &str,
                       enabled: bool,
                       extra: Option<Map<String, Value>>| {
            let extra_map = extra.unwrap_or_default();
            let key = extra_map
                .get("key")
                .map(|value| str_of(Some(value)))
                .filter(|text| !text.is_empty())
                .unwrap_or_else(|| format!("{kind_name}:{label}"));
            if !seen.insert(key.clone()) {
                return;
            }
            let mut action = Map::new();
            action.insert("kind".into(), json!(kind_name));
            action.insert("key".into(), json!(key));
            action.insert("label".into(), json!(label));
            action.insert("detail".into(), json!(detail));
            action.insert("severity".into(), json!(severity));
            action.insert("enabled".into(), json!(enabled));
            for (k, v) in extra_map {
                action.insert(k, v);
            }
            actions.push(Value::Object(action));
        };

        match kind.as_str() {
            "memory" => {
                let core_ram = state.core.lock().unwrap().ram;
                let current = match instance.get("ram").and_then(|v| v.as_i64()) {
                    Some(value) if value > 0 => value,
                    _ => core_ram,
                };
                let target = config::RAM_MAX.min(4.max(current + 2));
                if target > current {
                    add(
                        "raise_ram",
                        &format!("Raise memory to {target} GB"),
                        &format!("This profile uses {current} GB; the game needed more."),
                        "error",
                        true,
                        None,
                    );
                } else {
                    manual.push(format!(
                        "Memory is already at the launcher maximum ({} GB) - close other programs or remove heavy mods.",
                        config::RAM_MAX
                    ));
                }
            }
            "java" => {
                let has_java = !state.core.lock().unwrap().java_path.is_empty();
                if has_java {
                    add(
                        "reset_java",
                        "Stop forcing a custom Java",
                        "The launcher will pick the runtime this version expects.",
                        "error",
                        true,
                        None,
                    );
                } else {
                    add(
                        "verify_files",
                        "Check the Java runtime and game files",
                        "Re-downloads a damaged runtime and missing libraries.",
                        "error",
                        true,
                        None,
                    );
                }
            }
            "mods" | "mixin" => {
                let plan = super::mods::mods_fix_plan(
                    state,
                    &[Value::Null, json!(slug), Value::Null],
                );
                let plan_ok = util::truthy(plan.get("ok"));
                let mod_actions = if plan_ok {
                    plan.get("actions")
                        .and_then(|v| v.as_array())
                        .cloned()
                        .unwrap_or_default()
                } else {
                    Vec::new()
                };
                for change in &mod_actions {
                    let label = {
                        let value = str_of(change.get("label"));
                        if value.is_empty() {
                            "Change a mod".to_string()
                        } else {
                            value
                        }
                    };
                    let detail = str_of(change.get("detail"));
                    let severity = {
                        let value = str_of(change.get("severity"));
                        if value.is_empty() {
                            "warning".to_string()
                        } else {
                            value
                        }
                    };
                    let change_key = {
                        let value = str_of(change.get("key"));
                        if value.is_empty() {
                            str_of(change.get("label"))
                        } else {
                            value
                        }
                    };
                    let mut extra = Map::new();
                    extra.insert("key".into(), json!(format!("mod:{change_key}")));
                    extra.insert("change".into(), change.clone());
                    add("mod", &label, &detail, &severity, true, Some(extra));
                }
                if let Some(items) = plan.get("manual").and_then(|v| v.as_array()) {
                    for item in items {
                        manual.push(str_of(Some(item)));
                    }
                }
                let has_mods = fs::read_dir(game_dir.join("mods"))
                    .map(|entries| {
                        entries.flatten().any(|entry| {
                            entry
                                .file_name()
                                .to_string_lossy()
                                .to_lowercase()
                                .ends_with(".jar")
                        })
                    })
                    .unwrap_or(false);
                if has_mods {
                    let mut extra = Map::new();
                    extra.insert("key".into(), json!("disable_mods"));
                    add(
                        "disable_mods",
                        "Move the mods folder aside",
                        "Starts the game without mods; rename the folder back to restore them.",
                        "warning",
                        mod_actions.is_empty(),
                        Some(extra),
                    );
                }
            }
            "files" => {
                add(
                    "verify_files",
                    "Check and repair game files",
                    "Re-downloads missing or damaged libraries and assets.",
                    "error",
                    true,
                    None,
                );
            }
            "graphics" => {
                if game_dir.join("options.txt").is_file() {
                    add(
                        "reset_graphics",
                        "Reset graphics settings",
                        "Moves options.txt aside so Minecraft starts with defaults.",
                        "warning",
                        true,
                        None,
                    );
                } else {
                    manual.push("Update the graphics driver from the GPU manufacturer's site.".into());
                }
            }
            "shaders" => {
                if game_dir.join("shaderpacks").is_dir() {
                    add(
                        "disable_shaderpacks",
                        "Switch shaders off",
                        "Moves the shaderpacks folder aside; rename it back to restore the packs.",
                        "warning",
                        true,
                        None,
                    );
                }
                if game_dir.join("options.txt").is_file() {
                    add(
                        "reset_graphics",
                        "Reset graphics settings",
                        "Also clears the saved shader selection.",
                        "warning",
                        false,
                        None,
                    );
                }
            }
            "world" => {
                let world = str_of(crash.get("world"));
                let backups_value = world_backups(state, &slug);
                let backups = if util::truthy(backups_value.get("ok")) {
                    backups_value
                        .get("backups")
                        .and_then(|v| v.as_array())
                        .cloned()
                        .unwrap_or_default()
                } else {
                    Vec::new()
                };
                let mut chosen: Option<Value> = None;
                for entry in &backups {
                    if !world.is_empty() {
                        let matches = entry
                            .get("worlds")
                            .and_then(|v| v.as_array())
                            .map(|items| items.iter().any(|item| str_of(Some(item)) == world))
                            .unwrap_or(false);
                        if !matches {
                            continue;
                        }
                    }
                    chosen = Some(entry.clone());
                    break;
                }
                if chosen.is_none() && !backups.is_empty() {
                    chosen = Some(backups[0].clone());
                }
                if let Some(chosen) = chosen {
                    let names = chosen
                        .get("worlds")
                        .and_then(|v| v.as_array())
                        .map(|items| {
                            items
                                .iter()
                                .map(|item| str_of(Some(item)))
                                .collect::<Vec<_>>()
                                .join(", ")
                        })
                        .filter(|text| !text.is_empty())
                        .unwrap_or_else(|| "the saved world".to_string());
                    let modified = {
                        let value = str_of(chosen.get("modified"));
                        if value.is_empty() {
                            "backup".to_string()
                        } else {
                            value
                        }
                    };
                    let mut extra = Map::new();
                    extra.insert("archive".into(), chosen.get("archive").cloned().unwrap_or(json!("")));
                    extra.insert("world".into(), json!(world));
                    add(
                        "restore_world",
                        "Restore the newest world backup",
                        &format!(
                            "{names} from {modified}; the damaged save stays on disk."
                        ),
                        "warning",
                        true,
                        Some(extra),
                    );
                } else {
                    manual.push("No world backup was found - restore the save from your own copy.".into());
                }
            }
            "auth" => {
                manual.push("Sign in again from Settings \u{2192} Accounts.".into());
            }
            _ => {
                add(
                    "verify_files",
                    "Check and repair game files",
                    "Safe to run when the cause is unknown.",
                    "warning",
                    true,
                    None,
                );
            }
        }
    }
    let message = if actions.is_empty() {
        "No automatic changes."
    } else {
        ""
    };
    json!({
        "ok": true,
        "kind": kind,
        "actions": actions,
        "manual": manual,
        "message": message,
        "profile": ({
            let name = str_of(instance.get("name"));
            if name.is_empty() { slug } else { name }
        }),
        "error": "",
    })
}

pub fn crash_apply(state: &Arc<AppState>, actions: &[Value], slug: &str) -> Value {
    let Some(instance) = instance_for(state, slug) else {
        return json!({"ok": false, "error": "That profile no longer exists."});
    };
    let slug = str_of(instance.get("_slug"));
    let root = PathBuf::from(str_of(instance.get("_root")));
    let game_dir = instance_game_dir(&root);
    let mut mods_changes: Vec<Value> = Vec::new();
    let mut results: Vec<Value> = Vec::new();
    for action in actions {
        if !action.is_object() {
            continue;
        }
        let kind = str_of(action.get("kind"));
        let label = {
            let value = str_of(action.get("label"));
            if value.is_empty() {
                kind.clone()
            } else {
                value
            }
        };
        let mut ok = false;
        let mut message = "Unsupported change.".to_string();
        match kind.as_str() {
            "mod" => {
                let change = action.get("change").cloned().unwrap_or(Value::Null);
                if change.is_object() && !change.as_object().map(|m| m.is_empty()).unwrap_or(true) {
                    mods_changes.push(change);
                    continue;
                }
                message = "That mod change is no longer valid.".into();
            }
            "restore_world" => {
                let archive = str_of(action.get("archive"));
                let world = str_of(action.get("world"));
                let result = world_restore(state, &slug, &archive, &world);
                ok = util::truthy(result.get("ok"));
                message = {
                    let msg = str_of(result.get("message"));
                    if !msg.is_empty() {
                        msg
                    } else {
                        str_of(result.get("error"))
                    }
                };
            }
            "disable_shaderpacks" => {
                let folder = game_dir.join("shaderpacks");
                if !folder.is_dir() {
                    message = "This profile has no shaderpacks folder.".into();
                } else {
                    let target = game_dir.join(format!("shaderpacks.disabled-{}", stamp()));
                    match fs::rename(&folder, &target) {
                        Ok(_) => {
                            ok = true;
                            let target_name = target
                                .file_name()
                                .and_then(|n| n.to_str())
                                .unwrap_or("shaderpacks.disabled")
                                .to_string();
                            message = format!(
                                "Shader packs moved to {target_name}. Rename the folder back to restore them."
                            );
                        }
                        Err(error) => message = error.to_string(),
                    }
                }
            }
            _ => {
                let result = crash_fix(state, &kind, &slug);
                ok = util::truthy(result.get("ok"));
                message = {
                    let msg = str_of(result.get("message"));
                    if !msg.is_empty() {
                        msg
                    } else {
                        str_of(result.get("error"))
                    }
                };
            }
        }
        results.push(json!({"kind": kind, "label": label, "ok": ok, "message": message}));
    }
    if !mods_changes.is_empty() {
        let result = super::mods::mods_fix_apply(
            state,
            &[Value::Array(mods_changes), json!(slug)],
        );
        let items = result
            .get("results")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        if items.is_empty() {
            results.push(json!({
                "kind": "mod",
                "label": "Mod changes",
                "ok": util::truthy(result.get("ok")),
                "message": ({
                    let msg = str_of(result.get("message"));
                    if !msg.is_empty() { msg } else { str_of(result.get("error")) }
                }),
            }));
        } else {
            for item in items {
                let key = str_of(item.get("key"));
                results.push(json!({
                    "kind": "mod",
                    "label": if key.is_empty() { "Mod".to_string() } else { key },
                    "ok": util::truthy(item.get("ok")),
                    "message": str_of(item.get("message")),
                }));
            }
        }
    }
    let done = results
        .iter()
        .filter(|item| util::truthy(item.get("ok")))
        .count();
    let failed: Vec<&Value> = results
        .iter()
        .filter(|item| !util::truthy(item.get("ok")))
        .collect();
    let mut message = format!("Applied {done} of {} change(s).", results.len());
    if !failed.is_empty() {
        let details: Vec<String> = failed
            .iter()
            .take(3)
            .map(|item| format!("{}: {}", str_of(item.get("label")), str_of(item.get("message"))))
            .collect();
        message.push(' ');
        message.push_str(&details.join("; "));
    }
    json!({"ok": failed.is_empty(), "message": message, "results": results})
}

// -- quick play / server history ---------------------------------------------

fn quick_play_supported(version_id: &str) -> bool {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    let re = RE.get_or_init(|| regex::Regex::new(r"^(\d+)\.(\d+)").unwrap());
    let Some(caps) = re.captures(version_id) else {
        return false;
    };
    let major: i64 = caps[1].parse().unwrap_or(0);
    let minor: i64 = caps[2].parse().unwrap_or(0);
    (major, minor) >= (1, 20)
}

fn world_for_quick_play(game_dir: &Path, world: &str) -> String {
    let name = world.to_string();
    if name.is_empty() || name == "." || name == ".." {
        return String::new();
    }
    if Path::new(&name).file_name().and_then(|n| n.to_str()) != Some(name.as_str()) {
        return String::new();
    }
    if game_dir.join("saves").join(&name).is_dir() {
        name
    } else {
        String::new()
    }
}

fn split_server_address(address: &str) -> (String, i64) {
    crate::extras::serverlist_split_address(address)
}

fn server_list_entry(game_dir: &Path, host: &str, port: i64) -> (String, String) {
    let path = game_dir.join("servers.dat");
    let text = crate::serverlist::read_servers(&path.to_string_lossy());
    let Ok(Value::Array(entries)) = serde_json::from_str::<Value>(&text) else {
        return (String::new(), String::new());
    };
    let host_lower = host.to_lowercase();
    let host_port = format!("{host}:{port}").to_lowercase();
    for entry in entries {
        let saved_ip = str_of(entry.get("ip")).to_lowercase();
        if saved_ip == host_lower || saved_ip == host_port {
            return (str_of(entry.get("name")), str_of(entry.get("icon")));
        }
    }
    (String::new(), String::new())
}

fn server_status(host: &str, port: i64) -> (String, String) {
    let text = crate::serverlist::ping(host, port, 2000);
    let Ok(value) = serde_json::from_str::<Value>(&text) else {
        return (String::new(), String::new());
    };
    if !util::truthy(value.get("online")) {
        return (String::new(), String::new());
    }
    (str_of(value.get("motd")), str_of(value.get("icon")))
}

// -- playtime / presence sync ------------------------------------------------

fn current_site_account_id(state: &Arc<AppState>, slug: &str) -> String {
    let core = state.core.lock().unwrap();
    let instance = core
        .instances
        .iter()
        .find(|item| str_of(item.get("_slug")) == slug);
    let mut account = instance
        .and_then(|item| core.account_by_id(&str_of(item.get("account"))))
        .cloned();
    if account
        .as_ref()
        .map(|item| str_of(item.get("type")) != "nexi")
        .unwrap_or(true)
    {
        account = core.active_account().cloned();
    }
    if account
        .as_ref()
        .map(|item| str_of(item.get("type")) != "nexi")
        .unwrap_or(true)
    {
        account = core
            .accounts
            .iter()
            .find(|item| str_of(item.get("type")) == "nexi")
            .cloned();
    }
    account
        .and_then(|item| {
            let site = str_of(item.get("site_id"));
            if site.is_empty() {
                Some(str_of(item.get("id")))
            } else {
                Some(site)
            }
        })
        .unwrap_or_default()
}

fn store_playtime(state: &Arc<AppState>, slug: &str, seconds: i64, account_id: &str) {
    if seconds <= 0 {
        return;
    }
    {
        let mut core = state.core.lock().unwrap();
        let Some(index) = core
            .instances
            .iter()
            .position(|item| str_of(item.get("_slug")) == slug)
        else {
            return;
        };
        let mut instance = core.instances[index].clone();
        let total = as_int(instance.get("playtime")).max(0);
        instance["playtime"] = json!(total + seconds);
        let mut by_account = instance
            .get("playtime_by_account")
            .and_then(|v| v.as_object())
            .cloned()
            .unwrap_or_default();
        if !account_id.is_empty() {
            if by_account.is_empty() {
                by_account.insert(account_id.to_string(), json!(total));
            } else {
                let unassigned = as_int(instance.get("playtime_unassigned")).max(0);
                let current = as_int(by_account.get(account_id)).max(0);
                by_account.insert(account_id.to_string(), json!(current + unassigned));
                instance["playtime_unassigned"] = json!(0);
            }
            let current = as_int(by_account.get(account_id)).max(0);
            by_account.insert(account_id.to_string(), json!(current + seconds));
            instance["playtime_by_account"] = Value::Object(by_account);
        } else if instance
            .get("playtime_by_account")
            .map(|v| v.is_object())
            .unwrap_or(false)
        {
            let unassigned = as_int(instance.get("playtime_unassigned")).max(0);
            instance["playtime_unassigned"] = json!(unassigned + seconds);
        }
        let root = PathBuf::from(str_of(instance.get("_root")));
        state::write_instance(&root, &instance);
        core.instances[index] = instance;
    }
    emit(state, "refresh", Map::new());
}

fn sync_profile_playtime(
    state: &Arc<AppState>,
    slug: &str,
    account_id: &str,
    quiet: bool,
) -> bool {
    let account_id = if account_id.is_empty() {
        current_site_account_id(state, slug)
    } else {
        account_id.to_string()
    };
    if account_id.is_empty() {
        return false;
    }
    let (seconds, profile_id) = {
        let mut core = state.core.lock().unwrap();
        let Some(index) = core
            .instances
            .iter()
            .position(|item| str_of(item.get("_slug")) == slug)
        else {
            return false;
        };
        let mut instance = core.instances[index].clone();
        let total = as_int(instance.get("playtime")).max(0);
        let mut by_account = instance
            .get("playtime_by_account")
            .and_then(|v| v.as_object())
            .cloned()
            .unwrap_or_default();
        let mut changed = false;
        if by_account.is_empty() {
            by_account.insert(account_id.clone(), json!(total));
            instance["playtime_by_account"] = Value::Object(by_account.clone());
            changed = true;
        } else {
            let unassigned = as_int(instance.get("playtime_unassigned")).max(0);
            if unassigned > 0 {
                let current = as_int(by_account.get(&account_id)).max(0);
                by_account.insert(account_id.clone(), json!(current + unassigned));
                instance["playtime_unassigned"] = json!(0);
                instance["playtime_by_account"] = Value::Object(by_account.clone());
                changed = true;
            }
        }
        let seconds = as_int(by_account.get(&account_id)).max(0);
        let mut profile_id = str_of(instance.get("activity_profile_id"));
        if profile_id.is_empty() {
            profile_id = random_hex();
            instance["activity_profile_id"] = json!(profile_id);
            changed = true;
        }
        if changed {
            let root = PathBuf::from(str_of(instance.get("_root")));
            state::write_instance(&root, &instance);
            core.instances[index] = instance;
        }
        (seconds, profile_id)
    };
    let result = super::nexi::sync_profile_playtime(
        state,
        Some(&json!(seconds)),
        &profile_id,
        &account_id,
    );
    let ok = util::truthy(result.get("ok"));
    if !ok && !quiet {
        crate::logging::info(
            "game",
            &format!(
                "Profile play time sync deferred for {slug:?}: {}",
                str_of(result.get("error"))
            ),
        );
    }
    ok
}

pub fn sync_all_profile_playtime(state: &Arc<AppState>, quiet: bool) {
    let mut targets: Vec<(String, String)> = Vec::new();
    {
        let core = state.core.lock().unwrap();
        for instance in &core.instances {
            let slug = str_of(instance.get("_slug"));
            if slug.is_empty() {
                continue;
            }
            let account_ids: Vec<String> = instance
                .get("playtime_by_account")
                .and_then(|v| v.as_object())
                .map(|map| map.keys().cloned().filter(|k| !k.is_empty()).collect())
                .unwrap_or_default();
            for account_id in account_ids {
                targets.push((slug.clone(), account_id));
            }
        }
    }
    // Prefer the currently active site account for every profile.
    for (slug, account_id) in targets {
        let _ = sync_profile_playtime(state, &slug, &account_id, quiet);
    }
}

fn sync_presence(
    state: &Arc<AppState>,
    online: bool,
    slug: &str,
    quiet: bool,
    account_id: &str,
) -> bool {
    let result = super::nexi::send_presence(state, online, account_id);
    if !util::truthy(result.get("ok")) {
        if !quiet {
            crate::logging::info(
                "game",
                &format!(
                    "Presence not updated for {slug:?}: {}",
                    str_of(result.get("error"))
                ),
            );
        }
        return false;
    }
    true
}

fn track_playtime(state: Arc<AppState>, process: Arc<GameProcess>, slug: String) {
    let started = Instant::now();
    let mut stored: i64 = 0;
    let mut last_presence = started;
    let site_account_id = current_site_account_id(&state, &slug);
    let mut presence_warned =
        !sync_presence(&state, true, &slug, false, &site_account_id);
    sync_profile_playtime(&state, &slug, &site_account_id, true);
    while process.poll().is_none() {
        std::thread::sleep(Duration::from_secs(PLAYTIME_POLL_SECONDS));
        let now = Instant::now();
        if now.duration_since(last_presence).as_secs_f64() >= PRESENCE_HEARTBEAT_SECONDS {
            last_presence = now;
            if !sync_presence(&state, true, &slug, presence_warned, &site_account_id) {
                presence_warned = true;
            }
        }
        let elapsed = now.duration_since(started).as_secs() as i64;
        if elapsed - stored >= 60 {
            store_playtime(&state, &slug, elapsed - stored, &site_account_id);
            stored = elapsed;
            sync_profile_playtime(&state, &slug, &site_account_id, true);
        }
    }
    let elapsed = started.elapsed().as_secs() as i64;
    if elapsed > stored {
        store_playtime(&state, &slug, elapsed - stored, &site_account_id);
    }
    sync_profile_playtime(&state, &slug, &site_account_id, true);
    sync_presence(&state, false, &slug, true, &site_account_id);
}

fn track_server_history(
    state: Arc<AppState>,
    process: Arc<GameProcess>,
    slug: String,
    account_id: String,
) {
    let site_account_id = if account_id.is_empty() {
        current_site_account_id(&state, &slug)
    } else {
        account_id
    };
    if site_account_id.is_empty() {
        return;
    }
    let Some(instance) = instance_for(&state, &slug) else {
        return;
    };
    let root = PathBuf::from(str_of(instance.get("_root")));
    let game_dir = instance_game_dir(&root);
    let log_path = game_dir.join("logs").join("latest.log");
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        regex::Regex::new(
            r"(?i)\bConnecting to\s+(\[[^\]\s]+\]|[A-Za-z0-9._-]+)(?:\s*:\s*(\d{1,5}))?(?:\s*,\s*(\d{1,5}))?",
        )
        .unwrap()
    });
    let mut offset: u64 = 0;
    while process.poll().is_none() {
        if let Ok(bytes) = fs::read(&log_path) {
            if (bytes.len() as u64) < offset {
                offset = 0;
            }
            if (bytes.len() as u64) > offset {
                let chunk = String::from_utf8_lossy(&bytes[offset as usize..]).to_string();
                offset = bytes.len() as u64;
                for line in chunk.lines() {
                    let Some(caps) = re.captures(line) else {
                        continue;
                    };
                    let mut host = caps[1].trim().to_lowercase();
                    if host.starts_with('[') && host.ends_with(']') {
                        host = host[1..host.len() - 1].to_string();
                    }
                    let raw_port = caps
                        .get(2)
                        .or_else(|| caps.get(3))
                        .map(|m| m.as_str().to_string());
                    let port: i64 = match &raw_port {
                        Some(text) => match text.parse::<i64>() {
                            Ok(value) if (1..=65535).contains(&value) => value,
                            _ => continue,
                        },
                        None => 25565,
                    };
                    let address_host = if host.contains(':') {
                        format!("[{host}]")
                    } else {
                        host.clone()
                    };
                    let address = if raw_port.is_some() {
                        format!("{address_host}:{port}")
                    } else {
                        address_host
                    };
                    let (saved_name, saved_icon) =
                        server_list_entry(&game_dir, &host, port);
                    let (status_name, status_icon) = server_status(&host, port);
                    let name = if saved_name.is_empty() {
                        status_name
                    } else {
                        saved_name
                    };
                    let icon = if saved_icon.is_empty() {
                        status_icon
                    } else {
                        saved_icon
                    };
                    let result = super::nexi::send_server_activity(
                        &state,
                        &address,
                        &site_account_id,
                        &name,
                        &icon,
                    );
                    if !util::truthy(result.get("ok")) {
                        crate::logging::debug(
                            "game",
                            &format!(
                                "Server activity sync deferred: {}",
                                str_of(result.get("error"))
                            ),
                        );
                    }
                }
            }
        }
        std::thread::sleep(Duration::from_secs(2));
    }
}

// -- process watching / stopping ---------------------------------------------

fn emit_gameproc(state: Option<&Arc<AppState>>, mut payload: Map<String, Value>) {
    if let Some(state) = state {
        emit(state, "gameproc", payload);
        return;
    }
    if let Some(state) = STATE_FOR_WATCH.get() {
        payload.insert("t".into(), json!("gameproc"));
        state.core.lock().unwrap().push_event(Value::Object(payload));
    }
}

fn spawn_watch(state: Option<Arc<AppState>>, slug: String, process: Arc<GameProcess>) {
    let _ = std::thread::Builder::new()
        .name("nexi-game-watch".into())
        .spawn(move || {
            while process.poll().is_none() {
                std::thread::sleep(Duration::from_millis(250));
            }
            let code = process.poll().unwrap_or(0);
            let stopped;
            {
                let mut rt = runtime().lock().unwrap();
                let same = rt
                    .processes
                    .get(&slug)
                    .map(|current| Arc::ptr_eq(current, &process))
                    .unwrap_or(false);
                if !same {
                    return;
                }
                rt.processes.remove(&slug);
                stopped = rt.stop_requested.remove(&process.pid);
            }
            forget_session(&slug, Some(process.pid));
            let mut payload = Map::new();
            payload.insert("running".into(), json!(false));
            payload.insert("slug".into(), json!(slug));
            if stopped {
                payload.insert("message".into(), json!("Game stopped."));
                emit_gameproc(state.as_ref(), payload);
            } else if code != 0 {
                crate::logging::warn(
                    "game",
                    &format!("game {slug:?} exited with code {code}"),
                );
                std::thread::sleep(Duration::from_millis(300));
                let stderr = stderr_tail(process.pid);
                let crash = match &state {
                    Some(state) => explain_crash(state, &slug, code, &stderr),
                    None => json!({}),
                };
                {
                    let mut rt = runtime().lock().unwrap();
                    rt.last_crash = Some(json!({"slug": slug, "crash": crash.clone()}));
                }
                payload.insert("crashed".into(), json!(true));
                payload.insert("exit_code".into(), json!(code));
                payload.insert("crash".into(), crash);
                payload.insert(
                    "message".into(),
                    json!(format!(
                        "Minecraft closed unexpectedly (exit code {code}). Check the game log."
                    )),
                );
                emit_gameproc(state.as_ref(), payload);
            } else {
                payload.insert("message".into(), json!("The game has closed."));
                emit_gameproc(state.as_ref(), payload);
            }
        });
}

static STATE_FOR_WATCH: OnceLock<Arc<AppState>> = OnceLock::new();

fn remember_state(state: &Arc<AppState>) {
    let _ = STATE_FOR_WATCH.set(state.clone());
}

/// Ask every visible top-level window of the game to close, exactly like the
/// window's own X button. Minecraft handles WM_CLOSE by saving the world and
/// quitting normally.
#[cfg(windows)]
fn request_window_close(pid: u32) -> bool {
    use std::ffi::c_void;
    #[link(name = "user32")]
    extern "system" {
        fn EnumWindows(
            callback: unsafe extern "system" fn(*mut c_void, isize) -> i32,
            lparam: isize,
        ) -> i32;
        fn GetWindowThreadProcessId(hwnd: *mut c_void, pid: *mut u32) -> u32;
        fn IsWindowVisible(hwnd: *mut c_void) -> i32;
        fn PostMessageW(hwnd: *mut c_void, msg: u32, wparam: usize, lparam: isize) -> i32;
    }
    const WM_CLOSE: u32 = 0x0010;

    struct Target {
        pid: u32,
        posted: bool,
    }

    unsafe extern "system" fn close_window(hwnd: *mut c_void, lparam: isize) -> i32 {
        let target = &mut *(lparam as *mut Target);
        let mut owner: u32 = 0;
        GetWindowThreadProcessId(hwnd, &mut owner);
        if owner == target.pid && IsWindowVisible(hwnd) != 0 {
            if PostMessageW(hwnd, WM_CLOSE, 0, 0) != 0 {
                target.posted = true;
            }
        }
        1
    }

    let mut target = Target { pid, posted: false };
    unsafe {
        EnumWindows(close_window, &mut target as *mut Target as isize);
    }
    target.posted
}

/// Close the game gracefully. Returns true when the close request was handed
/// to the game right away; otherwise a short background retry waits for the
/// game window (Minecraft opens it a moment after the process starts).
fn request_close_game(process: &Arc<GameProcess>) -> bool {
    #[cfg(windows)]
    {
        if request_window_close(process.pid) {
            return true;
        }
        let process = process.clone();
        let _ = std::thread::Builder::new()
            .name("nexi-game-close".into())
            .spawn(move || {
                for _ in 0..24 {
                    std::thread::sleep(Duration::from_millis(250));
                    if process.poll().is_some() {
                        return;
                    }
                    if request_window_close(process.pid) {
                        return;
                    }
                }
            });
        false
    }
    #[cfg(not(windows))]
    {
        if let Some(child) = &process.child {
            let _ = child.lock().unwrap().kill();
            return true;
        }
        false
    }
}

/// Drop a finished or killed process from the runtime and tell the UI it is
/// no longer running. Returns false when another watcher already did it.
fn finish_stopped_process(
    state: &Arc<AppState>,
    slug: &str,
    process: &Arc<GameProcess>,
    message: &str,
) -> bool {
    let removed = {
        let mut rt = runtime().lock().unwrap();
        let same = rt
            .processes
            .get(slug)
            .map(|current| Arc::ptr_eq(current, process))
            .unwrap_or(false);
        if same {
            rt.processes.remove(slug);
        }
        rt.stop_requested.remove(&process.pid);
        same
    };
    forget_session(slug, Some(process.pid));
    if removed {
        let mut payload = Map::new();
        payload.insert("running".into(), json!(false));
        payload.insert("slug".into(), json!(slug));
        payload.insert("message".into(), json!(message));
        emit_gameproc(Some(state), payload);
    }
    removed
}

fn kill_game(process: &Arc<GameProcess>) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = Command::new("taskkill")
            .args(["/F", "/T", "/PID", &process.pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(0x0800_0000)
            .status();
    }
    #[cfg(not(windows))]
    {
        if let Some(child) = &process.child {
            let _ = child.lock().unwrap().kill();
        }
    }
    if let Some(child) = &process.child {
        let _ = child.lock().unwrap().wait();
    }
}

// -- public API: play / stop / restart ---------------------------------------

fn finish_cancel(state: &Arc<AppState>, slug: &str, cancel: &Arc<AtomicBool>) -> Value {
    {
        let mut rt = runtime().lock().unwrap();
        if let Some(current) = rt.launch_cancel.get(slug) {
            if Arc::ptr_eq(current, cancel) {
                rt.launch_cancel.remove(slug);
            }
        }
        rt.launching.remove(slug);
    }
    let mut payload = Map::new();
    payload.insert("ok".into(), json!(false));
    payload.insert("cancelled".into(), json!(true));
    payload.insert("slug".into(), json!(slug));
    payload.insert("message".into(), json!("Launch cancelled."));
    emit(state, "play", payload);
    json!({"ok": false, "cancelled": true, "error": "Launch cancelled."})
}

fn fail_start(
    state: &Arc<AppState>,
    slug: &str,
    cancel: &Arc<AtomicBool>,
    message: &str,
) -> Value {
    {
        let mut rt = runtime().lock().unwrap();
        if let Some(current) = rt.launch_cancel.get(slug) {
            if Arc::ptr_eq(current, cancel) {
                rt.launch_cancel.remove(slug);
            }
        }
    }
    let mut payload = Map::new();
    payload.insert("ok".into(), json!(false));
    payload.insert("slug".into(), json!(slug));
    payload.insert("message".into(), json!(message));
    emit(state, "play", payload);
    json!({"ok": false, "error": message})
}

/// Select a profile by slug and start it (used by desktop shortcuts).
pub fn launch_profile_by_slug(state: &Arc<AppState>, slug: &str) -> Value {
    let slug = slug.trim();
    if slug.is_empty() {
        return json!({"ok": false, "error": "Profile not found."});
    }
    let known = {
        let mut core = state.core.lock().unwrap();
        let known = core
            .instances
            .iter()
            .any(|item| util::str_of(item.get("_slug")) == slug);
        if known {
            core.selected_slug = slug.to_string();
            core.save();
        }
        known
    };
    if !known {
        crate::logging::warn("launch", &format!("shortcut profile not found: {slug}"));
        return json!({"ok": false, "error": "Profile not found."});
    }
    let mut payload = Map::new();
    payload.insert("select".into(), json!(slug));
    emit(state, "refresh", payload);
    play(state, &[])
}

pub fn play(state: &Arc<AppState>, args: &[Value]) -> Value {
    adopt_previous_sessions();
    remember_state(state);
    let world = arg_str(args, 0);
    let server = arg_str(args, 1);
    let instance = {
        let core = state.core.lock().unwrap();
        core.active_instance_index()
            .map(|index| core.instances[index].clone())
    };
    let Some(instance) = instance else {
        return json!({"ok": false, "error": "Create or select a profile first."});
    };
    let slug = str_of(instance.get("_slug"));
    {
        let rt = runtime().lock().unwrap();
        if rt.launching.contains(&slug) {
            return json!({"ok": false, "error": "The game is already starting."});
        }
    }
    if is_instance_running(&slug) {
        return json!({"ok": false, "error": "This profile is already running."});
    }
    let cancel = Arc::new(AtomicBool::new(false));
    {
        let mut rt = runtime().lock().unwrap();
        rt.launch_cancel.insert(slug.clone(), cancel.clone());
    }
    let cancelled = |cancel: &Arc<AtomicBool>| cancel.load(Ordering::SeqCst);
    emit_launch_stage(state, &slug, "account");

    // Resolve the account / identity.
    let mut account = {
        let core = state.core.lock().unwrap();
        let pinned = str_of(instance.get("account"));
        let pinned_account = if pinned.is_empty() {
            None
        } else {
            core.account_by_id(&pinned).cloned()
        };
        pinned_account.or_else(|| core.active_account().cloned())
    };
    let mut offline_name = String::new();
    if let Some(current) = account.clone() {
        if str_of(current.get("type")) == "nexi" {
            let mc = current.get("mc").cloned().unwrap_or(Value::Null);
            let mc_type = {
                let text = str_of(mc.get("type"));
                if text.is_empty() {
                    "offline".to_string()
                } else {
                    text.trim().to_lowercase()
                }
            };
            let mc_name = {
                let mut name = str_of(mc.get("name"));
                if name.is_empty() {
                    name = str_of(current.get("name"));
                }
                let trimmed: String = name.trim().chars().take(16).collect();
                if trimmed.is_empty() {
                    "Player".to_string()
                } else {
                    trimmed
                }
            };
            let mut linked: Option<Value> = None;
            if (mc_type == "microsoft" || mc_type == "ely") && util::truthy(mc.get("uuid")) {
                let uuid = str_of(mc.get("uuid"));
                let core = state.core.lock().unwrap();
                linked = core
                    .accounts
                    .iter()
                    .find(|item| {
                        str_of(item.get("type")) == mc_type && str_of(item.get("uuid")) == uuid
                    })
                    .cloned();
            }
            if let Some(linked) = linked {
                account = Some(linked);
            } else {
                offline_name = mc_name.clone();
                if mc_type == "microsoft" || mc_type == "ely" {
                    let label = if mc_type == "microsoft" {
                        "Microsoft"
                    } else {
                        "Ely.by"
                    };
                    game_line(
                        state,
                        &format!(
                            "Nexi account is linked to a {label} account that is not signed in to this launcher - starting offline as {mc_name}."
                        ),
                    );
                }
            }
        }
    }
    if !offline_name.is_empty() {
        account = Some(json!({"type": "offline", "name": offline_name, "uuid": ""}));
    }
    let Some(account) = account else {
        return fail_start(
            state,
            &slug,
            &cancel,
            "Sign in with a Microsoft account that owns Minecraft: Java Edition to play.",
        );
    };
    let account_type = str_of(account.get("type"));
    if account_type.is_empty() {
        return fail_start(
            state,
            &slug,
            &cancel,
            "Sign in with a Microsoft account that owns Minecraft: Java Edition to play.",
        );
    }
    let auth: Value = if account_type == "microsoft" {
        let refreshed = super::accounts::ms_refresh(state, &account);
        if cancelled(&cancel) {
            return finish_cancel(state, &slug, &cancel);
        }
        if refreshed.token.is_empty() {
            let message = if refreshed.message.is_empty() {
                super::accounts::refresh_failure_message(state, &account)
            } else {
                refreshed.message
            };
            return fail_start(state, &slug, &cancel, &message);
        }
        json!({
            "name": if str_of(account.get("name")).is_empty() { "Player".to_string() } else { str_of(account.get("name")) },
            "uuid": str_of(account.get("uuid")),
            "token": refreshed.token,
            "xuid": str_of(account.get("xuid")),
            "kind": "microsoft",
        })
    } else if account_type == "offline" {
        let name = {
            let value = str_of(account.get("name"));
            if value.is_empty() { "Player".to_string() } else { value }
        };
        let mut uuid = str_of(account.get("uuid"));
        if uuid.is_empty() {
            uuid = offline_uuid(&name);
        }
        json!({"name": name, "uuid": uuid, "token": "0", "kind": "offline"})
    } else {
        // Custom account types (for example Ely.by) are signed in by Python
        // plugins through the plugin host bridge.
        let Some(value) = super::plugins::auth_for(state, &account, Some(&instance)) else {
            return fail_start(
                state,
                &slug,
                &cancel,
                "This account needs a plugin that provides sign-in. Enable it in Settings \u{2192} Plugins, or use an account that is signed in here.",
            );
        };
        if let Some(message) = value
            .get("error")
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty())
        {
            return fail_start(state, &slug, &cancel, message);
        }
        if str_of(value.get("name")).is_empty() {
            return fail_start(
                state,
                &slug,
                &cancel,
                "This account needs a plugin that provides sign-in. Enable it in Settings \u{2192} Plugins, or use an account that is signed in here.",
            );
        }
        value
    };
    let player = str_of(auth.get("name"));
    {
        let mut rt = runtime().lock().unwrap();
        rt.launching.insert(slug.clone());
    }
    {
        let mut payload = Map::new();
        payload.insert("ok".into(), json!(true));
        payload.insert("starting".into(), json!(true));
        payload.insert("slug".into(), json!(slug));
        payload.insert("message".into(), json!("Starting\u{2026}"));
        emit(state, "play", payload);
    }

    // Pre-load commands run one by one before the game process is started.
    let pre_commands = pre_commands_of(&instance);
    if !pre_commands.is_empty() {
        let root = PathBuf::from(str_of(instance.get("_root")));
        let cwd = instance_game_dir(&root);
        let total = pre_commands.len();
        for (index, command) in pre_commands.iter().enumerate() {
            if cancelled(&cancel) {
                return finish_cancel(state, &slug, &cancel);
            }
            super::status(
                state,
                "launch",
                &format!(
                    "Pre-load command {}/{}: {}",
                    index + 1,
                    total,
                    command
                ),
                false,
            );
            game_line(state, &format!("Pre-load command: {command}"));
            if let Err(error) = run_pre_command(command, &cwd) {
                return fail_start(
                    state,
                    &slug,
                    &cancel,
                    &format!("Pre-load command failed: {error}"),
                );
            }
        }
    }

    let check_cancel = |cancel: &Arc<AtomicBool>| -> Result<(), LaunchErr> {
        if cancel.load(Ordering::SeqCst) {
            Err(LaunchErr::Cancel)
        } else {
            Ok(())
        }
    };

    let launch = || -> Result<(Child, Option<ChildStderr>, u32), LaunchErr> {
        check_cancel(&cancel)?;
        let version_id = str_of(instance.get("version"));
        let mc = mc_root_string();
        let meta = crate::versions::version_meta(&mc, &version_id);
        if !Path::new(&meta).is_file() {
            return Err(LaunchErr::Fail(format!(
                "Version \"{version_id}\" is not installed"
            )));
        }
        let version_json = crate::versions::load_version(&meta, &mc)
            .map_err(LaunchErr::Fail)?;
        let version_value: Value =
            serde_json::from_str(&version_json).unwrap_or(Value::Null);
        emit_launch_stage(state, &slug, "java");

        let java = match super::loaders::ensure_java(state, &version_json, Some(cancel.as_ref())) {
            Ok(path) => path,
            Err(super::loaders::Failure::Cancelled) => return Err(LaunchErr::Cancel),
            Err(failure) => {
                return Err(LaunchErr::Fail(format!(
                    "Java is not available: {}",
                    failure.message()
                )))
            }
        };
        game_line(state, &format!("Java: {java}"));
        check_cancel(&cancel)?;
        emit_launch_stage(state, &slug, "files");

        let game_dir = instance_game_dir(&PathBuf::from(str_of(instance.get("_root"))));
        let _ = fs::create_dir_all(&game_dir);
        if util::truthy(instance.get("auto_backup")) {
            game_line(state, "Auto-backing up worlds\u{2026}");
            match super::create::backup_instance_worlds(
                &PathBuf::from(str_of(instance.get("_root"))),
            ) {
                Ok((_worlds, _files, path)) => game_line(
                    state,
                    &format!(
                        "Backup created: {}",
                        path.file_name()
                            .and_then(|n| n.to_str())
                            .unwrap_or("backup")
                    ),
                ),
                Err(error) => game_line(state, &format!("Backup skipped: {error}")),
            }
        }
        check_cancel(&cancel)?;
        let root_path = PathBuf::from(str_of(instance.get("_root")));
        super::content::sync_datapacks_to_worlds(&root_path);
        // Defaults are only a starting point for a profile that has never
        // been configured. Once options.txt exists it belongs to the player
        // and must not be overwritten on every launch.
        if let Some(defaults) = instance.get("game_defaults") {
            if defaults.is_object()
                && defaults.get("apply_on_launch") != Some(&Value::Bool(false))
                && !game_dir.join("options.txt").exists()
            {
                match super::profiles::write_game_options(&game_dir, defaults) {
                    Ok(_) => game_line(state, "Game defaults written to options.txt."),
                    Err(error) => crate::logging::warn(
                        "game",
                        &format!("Could not write options.txt: {error}"),
                    ),
                }
            }
        }

        let mut extra_args: Vec<String> = Vec::new();
        let target_server = server.trim().to_string();
        let game_version = crate::versions::game_version_of(&meta);
        if !target_server.is_empty() {
            let (host, port) = split_server_address(&target_server);
            if host.is_empty() {
                game_line(state, "Ignoring an invalid server address.");
            } else if quick_play_supported(&game_version) {
                extra_args.push("--quickPlayMultiplayer".into());
                if port == 25565 {
                    extra_args.push(host);
                } else {
                    extra_args.push(format!("{host}:{port}"));
                }
            } else {
                extra_args.extend(["--server".to_string(), host, "--port".into(), port.to_string()]);
            }
        } else {
            let target_world = world_for_quick_play(&game_dir, &world);
            if !target_world.is_empty() {
                if quick_play_supported(&game_version) {
                    extra_args.push("--quickPlaySingleplayer".into());
                    extra_args.push(target_world);
                } else {
                    game_line(
                        state,
                        "This version cannot open a world directly - starting the main menu.",
                    );
                }
            }
        }

        let java_args_raw = match instance.get("java_args") {
            Some(Value::Array(items)) => items
                .iter()
                .map(|item| str_of(Some(item)))
                .collect::<Vec<_>>()
                .join(" "),
            other => str_of(other),
        };
        let java_args = crate::instances::parse_java_args(&java_args_raw).unwrap_or_default();
        if !java_args.is_empty() {
            game_line(state, &format!("Java arguments: {}", java_args.join(" ")));
        }
        let profile_id = {
            let id = str_of(version_value.get("id"));
            if id.is_empty() {
                Path::new(&meta)
                    .file_stem()
                    .and_then(|n| n.to_str())
                    .unwrap_or(&version_id)
                    .to_string()
            } else {
                id
            }
        };
        check_cancel(&cancel)?;

        let runtime_missing = crate::loaders::neoforge_runtime_missing(
            &profile_id,
            &mc,
            config::OS_NAME,
            config::ARCH,
        );
        if !runtime_missing.is_empty() {
            game_line(
                state,
                "NeoForge runtime files are missing - running the installer\u{2026}",
            );
            let java_console = super::loaders::console_java_for(state, &profile_id);
            match super::loaders::repair_neoforge_runtime(
                state,
                &profile_id,
                &java_console,
                Some(cancel.as_ref()),
            ) {
                Ok(true) => {}
                Ok(false) => {
                    return Err(LaunchErr::Fail(
                        "Could not rebuild the NeoForge files: the jars are still missing"
                            .into(),
                    ))
                }
                Err(super::loaders::Failure::Cancelled) => return Err(LaunchErr::Cancel),
                Err(failure) => {
                    return Err(LaunchErr::Fail(format!(
                        "Could not rebuild the NeoForge files: {}",
                        failure.message()
                    )))
                }
            }
        }
        check_cancel(&cancel)?;

        let natives = crate::versions::extract_natives(
            &version_json,
            &profile_id,
            &mc,
            config::OS_NAME,
            config::ARCH,
        );
        let game_dir_text = game_dir.to_string_lossy().to_string();
        let assets_root = crate::versions::prepare_legacy_assets(
            &version_json,
            &game_dir_text,
            &mc,
        );
        let ram = state.core.lock().unwrap().ram;
        let build_context = |auth: &Value| {
            let player_uuid = {
                let value = str_of(auth.get("uuid"));
                if value.is_empty() {
                    offline_uuid(&player)
                } else {
                    value
                }
            };
            let auth_name = {
                let value = str_of(auth.get("name"));
                if value.is_empty() { player.clone() } else { value }
            };
            let xuid = {
                let value = str_of(auth.get("xuid"));
                if value.is_empty() { "0".to_string() } else { value }
            };
            let kind = {
                let value = str_of(auth.get("kind"));
                if value.is_empty() { "microsoft".to_string() } else { value }
            };
            let token = {
                let value = str_of(auth.get("token"));
                if value.is_empty() { "0".to_string() } else { value }
            };
            json!({
                "java_exe": java,
                "ram_gb": ram,
                "natives": natives,
                "assets_root": assets_root,
                "game_dir": game_dir_text,
                "kind": kind,
                "token": token,
                "player_uuid": player_uuid,
                "auth_name": auth_name,
                "xuid": xuid,
                "authlib": str_of(auth.get("authlib")),
                "extra_args": extra_args,
                "java_args": java_args,
                "app_name": config::APP_NAME,
                "mc_root": mc,
                "os_name": config::OS_NAME,
                "arch": config::ARCH,
            })
        };
        let context_json = build_context(&auth).to_string();
        let (mut command, mut missing) =
            crate::versions::build_command(&version_json, &meta, &context_json)
                .map_err(LaunchErr::Fail)?;
        if !missing.is_empty() {
            game_line(
                state,
                &format!(
                    "{} library file(s) are missing - downloading them\u{2026}",
                    missing.len()
                ),
            );
            fetch_missing_libraries(
                state,
                &version_json,
                &meta,
                &mc,
                &cancel,
            )?;
            let context_json = build_context(&auth).to_string();
            let rebuilt = crate::versions::build_command(&version_json, &meta, &context_json)
                .map_err(LaunchErr::Fail)?;
            command = rebuilt.0;
            missing = rebuilt.1;
            let _ = &command;
        }
        if !missing.is_empty() {
            let shown = missing.iter().take(3).cloned().collect::<Vec<_>>().join(", ");
            let extra = if missing.len() > 3 {
                format!(" and {} more", missing.len() - 3)
            } else {
                String::new()
            };
            game_line(
                state,
                "ERROR: could not download the missing files. Use Profile \u{2192} Verify files, then Play again.",
            );
            return Err(LaunchErr::Fail(format!("Missing files: {shown}{extra}")));
        }
        let mode = match str_of(auth.get("kind")).as_str() {
            "ely" => "Ely.by account",
            "offline" => "offline mode",
            _ => "Microsoft account",
        };
        let label = instance_label(&instance);
        game_line(
            state,
            &format!("--- launching {label} as {player} ({ram} GB, {mode}) ---"),
        );
        check_cancel(&cancel)?;
        emit_launch_stage(state, &slug, "start");
        let mut cmd = Command::new(&command[0]);
        cmd.args(&command[1..])
            .current_dir(&game_dir)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        let mut child = cmd.spawn().map_err(|error| LaunchErr::Fail(error.to_string()))?;
        let pid = child.id();
        let stderr = child.stderr.take();
        Ok((child, stderr, pid))
    };

    let (child, stderr, pid) = match launch() {
        Ok(values) => values,
        Err(LaunchErr::Cancel) => {
            game_line(state, "Launch cancelled.");
            return finish_cancel(state, &slug, &cancel);
        }
        Err(LaunchErr::Fail(message)) => {
            game_line(state, &format!("ERROR: {message}"));
            {
                let mut rt = runtime().lock().unwrap();
                rt.launch_cancel.remove(&slug);
                rt.launching.remove(&slug);
            }
            let mut payload = Map::new();
            payload.insert("ok".into(), json!(false));
            payload.insert("slug".into(), json!(slug));
            payload.insert("message".into(), json!(message));
            emit(state, "play", payload);
            return json!({"ok": false, "error": message});
        }
    };

    // Store the running process before any watcher starts.
    let process = Arc::new(GameProcess {
        pid,
        child: Some(Mutex::new(child)),
        exit: Mutex::new(None),
    });
    {
        let mut rt = runtime().lock().unwrap();
        rt.processes.insert(slug.clone(), process.clone());
    }
    // Mark the profile as launched.
    {
        let mut core = state.core.lock().unwrap();
        if let Some(index) = core
            .instances
            .iter()
            .position(|item| str_of(item.get("_slug")) == slug)
        {
            core.instances[index]["last_played"] = json!(now_secs());
            let root = PathBuf::from(str_of(core.instances[index].get("_root")));
            state::write_instance(&root, &core.instances[index]);
        }
        core.refresh_instances(Some(slug.clone()));
    }
    {
        let mut rt = runtime().lock().unwrap();
        if let Some(current) = rt.launch_cancel.get(&slug) {
            if Arc::ptr_eq(current, &cancel) {
                rt.launch_cancel.remove(&slug);
            }
        }
    }

    if let Some(stderr) = stderr {
        spawn_stderr_reader(state.clone(), pid, stderr);
    }
    let name = {
        let value = str_of(instance.get("name"));
        if value.is_empty() { "Minecraft".to_string() } else { value }
    };
    remember_session(&slug, &name, pid);
    spawn_watch(Some(state.clone()), slug.clone(), process.clone());
    {
        let state_clone = state.clone();
        let process_clone = process.clone();
        let slug_clone = slug.clone();
        let _ = std::thread::Builder::new()
            .name("nexi-game-playtime".into())
            .spawn(move || track_playtime(state_clone, process_clone, slug_clone));
    }
    {
        let state_clone = state.clone();
        let process_clone = process.clone();
        let slug_clone = slug.clone();
        let site = current_site_account_id(state, &slug);
        let _ = std::thread::Builder::new()
            .name("nexi-game-servers".into())
            .spawn(move || track_server_history(state_clone, process_clone, slug_clone, site));
    }
    {
        let mut rt = runtime().lock().unwrap();
        rt.launching.remove(&slug);
    }
    let message = format!("{name} is running.");
    {
        let mut payload = Map::new();
        payload.insert("ok".into(), json!(true));
        payload.insert("starting".into(), json!(false));
        payload.insert("running".into(), json!(true));
        payload.insert("slug".into(), json!(slug));
        payload.insert("message".into(), json!(message));
        emit(state, "play", payload);
    }
    json!({"ok": true, "message": message})
}

fn fetch_missing_libraries(
    state: &Arc<AppState>,
    version_json: &str,
    meta: &str,
    mc: &str,
    cancel: &Arc<AtomicBool>,
) -> Result<(), LaunchErr> {
    let mut jobs: Vec<(String, PathBuf, Option<u64>)> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for (url, target, size, _sha1) in
        crate::vanilla::library_downloads(version_json, mc, config::OS_NAME, config::ARCH)
    {
        if !seen.insert(target.clone()) {
            continue;
        }
        let path = PathBuf::from(&target);
        if path.is_file() {
            continue;
        }
        jobs.push((url, path, size.map(|value| value.max(0) as u64)));
    }
    let client = crate::versions::client_jar(version_json, meta, mc);
    if !client.is_empty() && !Path::new(&client).is_file() {
        let data: Value = serde_json::from_str(version_json).unwrap_or(Value::Null);
        if let Some(info) = data.get("downloads").and_then(|d| d.get("client")) {
            let url = str_of(info.get("url"));
            if !url.is_empty() {
                jobs.push((
                    url,
                    PathBuf::from(&client),
                    info.get("size").and_then(|v| v.as_u64()),
                ));
            }
        }
    }
    if jobs.is_empty() {
        return Ok(());
    }
    game_line(state, &format!("Downloading {} missing file(s):", jobs.len()));
    let mut failed = 0usize;
    for (url, target, size) in &jobs {
        if cancel.load(Ordering::SeqCst) {
            return Err(LaunchErr::Cancel);
        }
        let outcome = crate::net::download_file(
            url,
            target,
            *size,
            Some(cancel.as_ref()),
            120,
            |_, _| {},
        );
        if let Err(error) = outcome {
            if cancel.load(Ordering::SeqCst) {
                return Err(LaunchErr::Cancel);
            }
            failed += 1;
            game_line(
                state,
                &format!(
                    "Could not download {}: {error}",
                    target
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or("file")
                ),
            );
        }
    }
    game_line(
        state,
        &format!(
            "Missing files: {}/{} downloaded.",
            jobs.len().saturating_sub(failed),
            jobs.len()
        ),
    );
    Ok(())
}

fn instance_label(instance: &Value) -> String {
    let name = {
        let value = str_of(instance.get("name"));
        if value.is_empty() {
            str_of(instance.get("_slug"))
        } else {
            value
        }
    };
    let version = str_of(instance.get("version"));
    if name == version {
        name
    } else {
        format!("{name}  -  {version}")
    }
}

pub fn game_stop(state: &Arc<AppState>) -> Value {
    adopt_previous_sessions();
    remember_state(state);
    let slug = {
        let core = state.core.lock().unwrap();
        match core.active_instance_index() {
            Some(index) => str_of(core.instances[index].get("_slug")),
            None => core.selected_slug.clone(),
        }
    };
    let (launch_cancel, process, launching) = {
        let rt = runtime().lock().unwrap();
        (
            rt.launch_cancel.get(&slug).cloned(),
            rt.processes.get(&slug).cloned(),
            rt.launching.contains(&slug),
        )
    };
    if let Some(cancel) = &launch_cancel {
        cancel.store(true, Ordering::SeqCst);
    }
    if launching
        && process
            .as_ref()
            .map(|item| item.poll().is_some())
            .unwrap_or(true)
    {
        let mut payload = Map::new();
        payload.insert("ok".into(), json!(false));
        payload.insert("cancelled".into(), json!(true));
        payload.insert("slug".into(), json!(slug));
        payload.insert("message".into(), json!("Launch cancelled."));
        emit(state, "play", payload);
        return json!({"ok": true, "cancelled": true, "message": "Launch cancelled."});
    }
    let Some(process) = process else {
        let mut payload = Map::new();
        payload.insert("running".into(), json!(false));
        payload.insert("slug".into(), json!(slug));
        payload.insert("message".into(), json!("Game stopped."));
        emit_gameproc(Some(state), payload);
        return json!({"ok": true, "message": "Game stopped."});
    };
    if process.poll().is_some() {
        finish_stopped_process(state, &slug, &process, "Game stopped.");
        return json!({"ok": true, "message": "Game stopped."});
    }
    // Stop is graceful: ask the game window to close so Minecraft saves the
    // world and shuts down on its own. The process watcher reports when it
    // really exits; until then the UI offers Kill for a forced termination.
    let already_closing = {
        let mut rt = runtime().lock().unwrap();
        let had = rt.stop_requested.contains(&process.pid);
        rt.stop_requested.insert(process.pid);
        had
    };
    if !already_closing {
        request_close_game(&process);
    }
    json!({
        "ok": true,
        "stopping": true,
        "message": "Closing the game and saving the world\u{2026}"
    })
}

pub fn game_kill(state: &Arc<AppState>) -> Value {
    adopt_previous_sessions();
    remember_state(state);
    let slug = {
        let core = state.core.lock().unwrap();
        match core.active_instance_index() {
            Some(index) => str_of(core.instances[index].get("_slug")),
            None => core.selected_slug.clone(),
        }
    };
    let (launch_cancel, process, launching) = {
        let rt = runtime().lock().unwrap();
        (
            rt.launch_cancel.get(&slug).cloned(),
            rt.processes.get(&slug).cloned(),
            rt.launching.contains(&slug),
        )
    };
    if let Some(cancel) = &launch_cancel {
        cancel.store(true, Ordering::SeqCst);
    }
    if launching
        && process
            .as_ref()
            .map(|item| item.poll().is_some())
            .unwrap_or(true)
    {
        let mut payload = Map::new();
        payload.insert("ok".into(), json!(false));
        payload.insert("cancelled".into(), json!(true));
        payload.insert("slug".into(), json!(slug));
        payload.insert("message".into(), json!("Launch cancelled."));
        emit(state, "play", payload);
        return json!({"ok": true, "cancelled": true, "message": "Launch cancelled."});
    }
    let Some(process) = process else {
        let mut payload = Map::new();
        payload.insert("running".into(), json!(false));
        payload.insert("slug".into(), json!(slug));
        payload.insert("message".into(), json!("Game stopped."));
        emit_gameproc(Some(state), payload);
        return json!({"ok": true, "message": "Game stopped."});
    };
    if process.poll().is_some() {
        finish_stopped_process(state, &slug, &process, "Game stopped.");
        return json!({"ok": true, "message": "Game stopped."});
    }
    {
        let mut rt = runtime().lock().unwrap();
        rt.stop_requested.insert(process.pid);
    }
    kill_game(&process);
    finish_stopped_process(state, &slug, &process, "Game killed.");
    json!({"ok": true, "message": "Game killed."})
}

pub fn game_restart(state: &Arc<AppState>) -> Value {
    adopt_previous_sessions();
    remember_state(state);
    let slug = {
        let core = state.core.lock().unwrap();
        match core.active_instance_index() {
            Some(index) => str_of(core.instances[index].get("_slug")),
            None => return json!({"ok": false, "error": "Create or select a profile first."}),
        }
    };
    if runtime().lock().unwrap().launching.contains(&slug) {
        return json!({"ok": false, "error": "The game is already starting."});
    }
    let process = runtime().lock().unwrap().processes.get(&slug).cloned();
    if let Some(process) = process {
        if process.poll().is_none() {
            {
                let mut rt = runtime().lock().unwrap();
                rt.stop_requested.insert(process.pid);
            }
            kill_game(&process);
            finish_stopped_process(state, &slug, &process, "Game stopped.");
        }
    }
    play(state, &[])
}

// -- dispatch ----------------------------------------------------------------

pub fn dispatch(
    state: &Arc<AppState>,
    method: &str,
    args: &[Value],
) -> Option<Result<Value, String>> {
    match method {
        "play" => Some(Ok(play(state, args))),
        "game_stop" => Some(Ok(game_stop(state))),
        "game_kill" => Some(Ok(game_kill(state))),
        "game_restart" => Some(Ok(game_restart(state))),
        "crash_fix" => Some(Ok(crash_fix(state, &arg_str(args, 0), &arg_str(args, 1)))),
        "crash_plan" => Some(Ok(crash_plan(state, &arg_str(args, 0)))),
        "crash_apply" => {
            let actions = match arg(args, 0) {
                Some(Value::Array(items)) => items.clone(),
                _ => Vec::new(),
            };
            Some(Ok(crash_apply(state, &actions, &arg_str(args, 1))))
        }
        _ => None,
    }
}
