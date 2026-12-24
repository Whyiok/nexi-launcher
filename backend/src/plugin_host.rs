//! Bridge to the Python plugin host child process.
//!
//! Plugin modules (``plugin.py``) stay Python: the Rust backend starts
//! ``backend/plugin_host.py`` with the system Python interpreter, sends it
//! commands (load, enable, call actions, auth providers) and serves the
//! requests the plugin code makes back to the launcher core (state, events,
//! accounts, arbitrary launcher bridge methods).
//!
//! The wire format is one JSON object per line on the child's stdin/stdout,
//! the same shape as the Tauri sidecar protocol.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::Duration;

use serde_json::{json, Value};

use crate::state::AppState;

const START_TIMEOUT: Duration = Duration::from_secs(120);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(300);

/// Folders the Python host needs; mirrors the Rust plugin manager layout.
#[derive(Clone)]
pub struct HostPaths {
    pub root: PathBuf,
    pub builtin_root: PathBuf,
    pub optional_root: PathBuf,
    pub state_path: PathBuf,
    pub avatars_root: PathBuf,
}

struct Running {
    child: Mutex<Child>,
    stdin: Mutex<ChildStdin>,
    pending: Mutex<HashMap<u64, mpsc::Sender<Result<Value, String>>>>,
    next_id: AtomicU64,
    closed: AtomicBool,
}

impl Running {
    fn request(&self, method: &str, args: Vec<Value>, timeout: Duration) -> Result<Value, String> {
        if self.closed.load(Ordering::SeqCst) {
            return Err("The Python plugin host is not running.".into());
        }
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = mpsc::channel();
        self.pending.lock().unwrap().insert(id, tx);
        if let Err(error) = self.write(&json!({
            "type": "request",
            "id": id,
            "method": method,
            "args": args,
        })) {
            self.pending.lock().unwrap().remove(&id);
            return Err(error);
        }
        match rx.recv_timeout(timeout) {
            Ok(outcome) => outcome,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                self.pending.lock().unwrap().remove(&id);
                Err(format!("The Python plugin host did not answer {method} in time."))
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                Err("The Python plugin host stopped answering.".into())
            }
        }
    }

    fn write(&self, message: &Value) -> Result<(), String> {
        let line = serde_json::to_string(message).map_err(|error| error.to_string())?;
        let mut guard = self.stdin.lock().unwrap();
        guard
            .write_all(line.as_bytes())
            .and_then(|_| guard.write_all(b"\n"))
            .and_then(|_| guard.flush())
            .map_err(|error| {
                self.closed.store(true, Ordering::SeqCst);
                format!("Could not write to the Python plugin host: {error}")
            })
    }

    fn resolve(&self, message: &Value) {
        let Some(id) = message.get("id").and_then(Value::as_u64) else {
            return;
        };
        let waiter = self.pending.lock().unwrap().remove(&id);
        if let Some(tx) = waiter {
            if message.get("ok").and_then(Value::as_bool).unwrap_or(false) {
                let _ = tx.send(Ok(message.get("result").cloned().unwrap_or(Value::Null)));
            } else {
                let error = message
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("Plugin host request failed.")
                    .to_string();
                let _ = tx.send(Err(error));
            }
        }
    }

    fn fail_pending(&self, message: &str) {
        let waiting: Vec<_> = self
            .pending
            .lock()
            .unwrap()
            .drain()
            .map(|(_, tx)| tx)
            .collect();
        for tx in waiting {
            let _ = tx.send(Err(message.to_string()));
        }
    }

    fn shutdown(&self) {
        self.closed.store(true, Ordering::SeqCst);
        self.fail_pending("The Python plugin host was stopped.");
        if let Ok(mut child) = self.child.lock() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

struct Host {
    running: Mutex<Option<Arc<Running>>>,
    start_lock: Mutex<()>,
    last_warning: Mutex<String>,
}

static HOST: OnceLock<Host> = OnceLock::new();

fn host() -> &'static Host {
    HOST.get_or_init(|| Host {
        running: Mutex::new(None),
        start_lock: Mutex::new(()),
        last_warning: Mutex::new(String::new()),
    })
}

fn warn_once(message: &str) {
    let mut last = host().last_warning.lock().unwrap();
    if last.as_str() != message {
        *last = message.to_string();
        crate::logging::warn("plugins", message);
    }
}

fn script_path() -> Option<PathBuf> {
    let root = crate::config::root_dir();
    let app = crate::config::app_dir();
    [
        root.join("backend").join("plugin_host.py"),
        root.join("plugin_host.py"),
        app.join("backend").join("plugin_host.py"),
        app.join("plugin_host.py"),
    ]
    .into_iter()
    .find(|path| path.is_file())
}

/// Interpreter shipped inside the release (``backend\python\python.exe``), so
/// plugins run without Python installed on the machine.
fn bundled_python(script: &std::path::Path) -> Option<(String, Vec<String>)> {
    let dir = script.parent()?;
    let name = if cfg!(windows) { "python.exe" } else { "python3" };
    ["python", "runtime"]
        .into_iter()
        .map(|folder| dir.join(folder).join(name))
        .find(|path| path.is_file())
        .map(|path| (path.to_string_lossy().into_owned(), Vec::new()))
}

fn python_candidates() -> Vec<(String, Vec<String>)> {
    let mut out = Vec::new();
    if let Ok(value) = std::env::var("NEXI_PYTHON") {
        let trimmed = value.trim();
        if !trimmed.is_empty() {
            out.push((trimmed.to_string(), Vec::new()));
        }
    }
    #[cfg(windows)]
    {
        out.push(("python.exe".into(), Vec::new()));
        out.push(("python".into(), Vec::new()));
        out.push(("py.exe".into(), vec!["-3".into()]));
        out.push(("py".into(), vec!["-3".into()]));
        out.push(("python3.exe".into(), Vec::new()));
    }
    #[cfg(not(windows))]
    {
        out.push(("python3".into(), Vec::new()));
        out.push(("python".into(), Vec::new()));
    }
    out
}

impl Running {
    fn start(state: &Arc<AppState>, paths: &HostPaths) -> Result<Arc<Running>, String> {
        let Some(script) = script_path() else {
            return Err(
                "backend/plugin_host.py was not found; install the launcher files next to nexi-backend.exe"
                    .into(),
            );
        };
        let root = crate::config::root_dir();
        let data = crate::config::data_dir();
        let mut last_error = String::new();
        let mut candidates: Vec<(String, Vec<String>)> = Vec::new();
        if let Some(bundled) = bundled_python(&script) {
            candidates.push(bundled);
        }
        candidates.extend(python_candidates());
        for (program, leading) in candidates {
            let mut command = Command::new(&program);
            command
                .args(&leading)
                .arg(&script)
                .arg("--root")
                .arg(&root)
                .arg("--data")
                .arg(&data)
                .arg("--plugins")
                .arg(&paths.root)
                .arg("--builtin")
                .arg(&paths.builtin_root)
                .arg("--optional")
                .arg(&paths.optional_root)
                .arg("--state")
                .arg(&paths.state_path)
                .arg("--avatars")
                .arg(&paths.avatars_root)
                .current_dir(&root)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .env("NEXI_ROOT", &root)
                .env("NEXI_PLUGINS_DIR", &paths.root)
                .env("NEXI_BUILTIN_PLUGINS_DIR", &paths.builtin_root)
                .env("NEXI_OPTIONAL_PLUGINS_DIR", &paths.optional_root)
                .env("PYTHONIOENCODING", "utf-8")
                .env("PYTHONUTF8", "1")
                .env("PYTHONUNBUFFERED", "1");
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                command.creation_flags(0x0800_0000);
            }
            let mut child = match command.spawn() {
                Ok(child) => child,
                Err(error) => {
                    last_error = format!("Could not start {program}: {error}");
                    continue;
                }
            };
            let Some(stdin) = child.stdin.take() else {
                let _ = child.kill();
                last_error = "Could not open the plugin host stdin.".into();
                continue;
            };
            let Some(stdout) = child.stdout.take() else {
                let _ = child.kill();
                last_error = "Could not open the plugin host stdout.".into();
                continue;
            };
            if let Some(stderr) = child.stderr.take() {
                let _ = std::thread::Builder::new()
                    .name("plugin-host-err".into())
                    .spawn(move || {
                        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                            let text = line.trim();
                            if !text.is_empty() {
                                crate::logging::warn("plugin-host", text);
                            }
                        }
                    });
            }
            let running = Arc::new(Running {
                child: Mutex::new(child),
                stdin: Mutex::new(stdin),
                pending: Mutex::new(HashMap::new()),
                next_id: AtomicU64::new(1),
                closed: AtomicBool::new(false),
            });
            let reader_running = Arc::clone(&running);
            let reader_state = Arc::clone(state);
            let spawned = std::thread::Builder::new()
                .name("plugin-host-out".into())
                .spawn(move || read_host(stdout, reader_running, reader_state));
            if let Err(error) = spawned {
                running.shutdown();
                return Err(format!("Could not start the plugin host reader: {error}"));
            }
            return Ok(running);
        }
        Err(if last_error.is_empty() {
            "Python 3 was not found (install it or set NEXI_PYTHON).".into()
        } else {
            last_error
        })
    }
}

fn read_host(stdout: ChildStdout, running: Arc<Running>, state: Arc<AppState>) {
    for line in BufReader::new(stdout).lines().map_while(Result::ok) {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Ok(message) = serde_json::from_str::<Value>(line) else {
            crate::logging::warn("plugin-host", "ignoring non-JSON output from the plugin host");
            continue;
        };
        match message.get("type").and_then(Value::as_str) {
            Some("response") => running.resolve(&message),
            Some("request") => {
                let rpc = Arc::clone(&running);
                let call_state = Arc::clone(&state);
                let _ = std::thread::Builder::new()
                    .name("plugin-host-call".into())
                    .spawn(move || handle_host_request(&rpc, &call_state, &message));
            }
            _ => {}
        }
    }
    let was_closed = running.closed.swap(true, Ordering::SeqCst);
    running.fail_pending("The Python plugin host stopped.");
    if !was_closed {
        crate::logging::warn("plugins", "the Python plugin host disconnected");
    }
}

fn handle_host_request(running: &Arc<Running>, state: &Arc<AppState>, message: &Value) {
    let id = message.get("id").cloned().unwrap_or(Value::Null);
    let method = message
        .get("method")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let args: Vec<Value> = message
        .get("args")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let plugin = message
        .get("plugin")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let outcome = crate::api::plugins::host_request(state, &method, &args, plugin.as_deref());
    let reply = match outcome {
        Ok(result) => json!({"type": "response", "id": id, "ok": true, "result": result}),
        Err(error) => json!({"type": "response", "id": id, "ok": false, "error": error}),
    };
    let _ = running.write(&reply);
}

fn current_running() -> Option<Arc<Running>> {
    host()
        .running
        .lock()
        .unwrap()
        .clone()
        .filter(|running| !running.closed.load(Ordering::SeqCst))
}

/// Start the Python host (if needed), load enabled plugins and return the
/// current metadata snapshot (actions, load errors, account labels).
pub fn ensure_loaded(state: &Arc<AppState>, paths: &HostPaths) -> Result<Value, String> {
    let _guard = host().start_lock.lock().unwrap();
    let (running, first) = match current_running() {
        Some(running) => (running, false),
        None => {
            if let Some(old) = host().running.lock().unwrap().take() {
                old.shutdown();
            }
            let started = Running::start(state, paths).map_err(|error| {
                warn_once(&format!("Python plugin host is unavailable: {error}"));
                error
            })?;
            *host().running.lock().unwrap() = Some(Arc::clone(&started));
            (started, true)
        }
    };
    let outcome = if first {
        running.request("load_enabled", Vec::new(), START_TIMEOUT)
    } else {
        running.request("snapshot", Vec::new(), START_TIMEOUT)
    };
    if let Err(error) = &outcome {
        warn_once(&format!("Python plugin host failed: {error}"));
    }
    outcome
}

/// Send one command to the running host. The host must have been started with
/// [`ensure_loaded`] first.
pub fn request(_state: &Arc<AppState>, method: &str, args: Vec<Value>) -> Result<Value, String> {
    let running = current_running().ok_or_else(|| "The Python plugin host is not running.".to_string())?;
    running.request(method, args, REQUEST_TIMEOUT)
}

/// Ask the host to shut down (used when the backend exits).
pub fn stop() {
    let old = host().running.lock().unwrap().take();
    if let Some(running) = old {
        let _ = running.request("unload_all", Vec::new(), Duration::from_secs(5));
        running.shutdown();
    }
}
