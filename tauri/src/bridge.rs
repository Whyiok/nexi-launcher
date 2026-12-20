//! Sidecar bridge: spawns ``python -m nexi.tauri`` (or the frozen backend)
//! and exchanges JSON lines over its stdin/stdout. See ``nexi/tauri/protocol.py``
//! for the message shapes.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

use crate::win32;

/// The message loop of the Tauri app and the Python backend.
pub struct Bridge {
    child: Mutex<Option<Child>>,
    stdin: Mutex<Option<ChildStdin>>,
    pending: Mutex<HashMap<u64, mpsc::Sender<Result<Value, String>>>>,
    next_id: AtomicU64,
    closing: AtomicBool,
    app: Mutex<Option<AppHandle>>,
}

impl Bridge {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            child: Mutex::new(None),
            stdin: Mutex::new(None),
            pending: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
            closing: AtomicBool::new(false),
            app: Mutex::new(None),
        })
    }

    pub fn set_app(&self, app: AppHandle) {
        *self.app.lock().unwrap() = Some(app);
    }

    fn write(&self, message: &Value) -> Result<(), String> {
        let mut guard = self.stdin.lock().unwrap();
        let stdin = guard
            .as_mut()
            .ok_or_else(|| "The launcher backend is not connected.".to_string())?;
        let mut line = serde_json::to_string(message).map_err(|e| e.to_string())?;
        line.push('\n');
        stdin
            .write_all(line.as_bytes())
            .and_then(|_| stdin.flush())
            .map_err(|e| format!("The launcher backend stopped: {e}"))
    }

    /// Call a Python ``LauncherApi`` method and wait for its result.
    pub fn call(
        &self,
        method: &str,
        args: Vec<Value>,
        timeout: Option<Duration>,
    ) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = mpsc::channel();
        self.pending.lock().unwrap().insert(id, tx);
        let payload = json!({
            "type": "call", "id": id, "method": method, "args": args,
        });
        if let Err(err) = self.write(&payload) {
            self.pending.lock().unwrap().remove(&id);
            return Err(err);
        }
        let outcome = match timeout {
            Some(limit) => rx.recv_timeout(limit).map_err(|_| {
                "The launcher backend did not answer in time.".to_string()
            })?,
            None => rx
                .recv()
                .map_err(|_| "The launcher backend stopped.".to_string())?,
        };
        self.pending.lock().unwrap().remove(&id);
        outcome
    }

    fn respond(&self, id: &Value, outcome: Result<Value, String>) {
        let payload = match outcome {
            Ok(result) => json!({
                "type": "response", "id": id, "ok": true, "result": result,
            }),
            Err(error) => json!({
                "type": "response", "id": id, "ok": false, "error": error,
            }),
        };
        let _ = self.write(&payload);
    }

    pub fn shutdown(&self) {
        *self.stdin.lock().unwrap() = None;
        let child = self.child.lock().unwrap().take();
        if let Some(mut child) = child {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

/// Ask Python to save its state and then leave the application.
pub fn close_app(app: &AppHandle, bridge: &Arc<Bridge>) {
    if bridge.closing.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    let bridge = bridge.clone();
    thread::spawn(move || {
        let _ = bridge.call("@closing", Vec::new(), Some(Duration::from_secs(8)));
        app.exit(0);
    });
}

/// Start the Python backend and route its messages.
pub fn spawn_backend(
    bridge: &Arc<Bridge>,
    ready_tx: mpsc::Sender<Option<String>>,
    webui_url: Option<&str>,
) -> Result<(), String> {
    let mut command = backend_command();
    // Anything after the executable (for example a nexi:// link Windows
    // started the launcher with) belongs to the backend.
    command.args(std::env::args().skip(1));
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit());
    command.env("NEXI_TAURI", "1");
    if let Some(url) = webui_url {
        // The Rust shell already serves webui/ on this address.
        command.env("NEXI_WEBUI_URL", url);
    }
    command.env("PYTHONUNBUFFERED", "1");
    command.env("PYTHONIOENCODING", "utf-8");
    if let Ok(exe) = std::env::current_exe() {
        command.env("NEXI_TAURI_EXE", exe);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = command
        .spawn()
        .map_err(|err| format!("Could not start the launcher backend: {err}"))?;
    let stdin = child.stdin.take();
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "The launcher backend has no stdout.".to_string())?;
    *bridge.stdin.lock().unwrap() = stdin;
    *bridge.child.lock().unwrap() = Some(child);

    let reader_bridge = bridge.clone();
    thread::Builder::new()
        .name("nexi-backend-reader".into())
        .spawn(move || {
            let mut ready_sent = false;
            let reader = BufReader::new(stdout);
            for line in reader.lines() {
                let Ok(line) = line else { break };
                let line = line.trim();
                if line.is_empty() {
                    continue;
                }
                let Ok(message) = serde_json::from_str::<Value>(line) else {
                    continue;
                };
                match message.get("type").and_then(Value::as_str) {
                    Some("ready") => {
                        ready_sent = true;
                        let url = message
                            .get("url")
                            .and_then(Value::as_str)
                            .map(str::to_string);
                        let _ = ready_tx.send(url);
                    }
                    Some("reply") => {
                        let Some(id) = message.get("id").and_then(Value::as_u64) else {
                            continue;
                        };
                        let waiter =
                            reader_bridge.pending.lock().unwrap().remove(&id);
                        if let Some(tx) = waiter {
                            let result = message
                                .get("result")
                                .cloned()
                                .unwrap_or(Value::Null);
                            let _ = tx.send(Ok(result));
                        }
                    }
                    Some("error") => {
                        let Some(id) = message.get("id").and_then(Value::as_u64) else {
                            continue;
                        };
                        let waiter =
                            reader_bridge.pending.lock().unwrap().remove(&id);
                        if let Some(tx) = waiter {
                            let text = message
                                .get("message")
                                .and_then(Value::as_str)
                                .unwrap_or("Backend error")
                                .to_string();
                            let _ = tx.send(Err(text));
                        }
                    }
                    Some("request") => {
                        let app = reader_bridge.app.lock().unwrap().clone();
                        let Some(app) = app else {
                            let id = message.get("id").cloned().unwrap_or(Value::Null);
                            reader_bridge.respond(
                                &id,
                                Err("The launcher window is not ready.".into()),
                            );
                            continue;
                        };
                        let bridge = reader_bridge.clone();
                        thread::spawn(move || handle_request(app, &bridge, message));
                    }
                    _ => {}
                }
            }
            if !ready_sent {
                let _ = ready_tx.send(None);
            }
            let waiting: Vec<_> = reader_bridge
                .pending
                .lock()
                .unwrap()
                .drain()
                .map(|(_, tx)| tx)
                .collect();
            for tx in waiting {
                let _ = tx.send(Err("The launcher backend stopped.".into()));
            }
        })
        .map_err(|err| format!("Could not watch the launcher backend: {err}"))?;
    Ok(())
}

fn err_text<E: std::fmt::Display>(error: E) -> String {
    error.to_string()
}

fn map_unit<E: std::fmt::Display>(result: Result<(), E>) -> Result<Value, String> {
    result.map(|_| Value::Null).map_err(err_text)
}

/// Handle a request the Python backend sent to the shell.
fn handle_request(app: AppHandle, bridge: &Arc<Bridge>, message: Value) {
    let id = message.get("id").cloned().unwrap_or(Value::Null);
    let cmd = message
        .get("cmd")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let args = message.get("args").cloned().unwrap_or_else(|| json!({}));
    let window = app.get_webview_window("main");

    let mut quit = false;
    let outcome: Result<Value, String> = match (cmd.as_str(), window.as_ref()) {
        (_, None) => Err("The launcher window is not available.".to_string()),
        ("window.minimize", Some(window)) => map_unit(window.minimize()),
        ("window.maximize", Some(window)) => map_unit(window.maximize()),
        ("window.restore", Some(window)) => map_unit(window.unmaximize()),
        ("window.show", Some(window)) => {
            let shown = window.show().map_err(err_text);
            if shown.is_ok() {
                let _ = window.set_focus();
            }
            shown.map(|_| Value::Null)
        }
        ("window.activate", Some(window)) => {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
            Ok(json!(true))
        }
        ("window.is_maximized", Some(window)) => {
            Ok(json!(window.is_maximized().unwrap_or(false)))
        }
        ("window.resize", Some(window)) => {
            let edge = args.get("edge").and_then(Value::as_str).unwrap_or("");
            Ok(json!(crate::start_resize(&app, window, edge)))
        }
        ("window.destroy", Some(_)) | ("window.close", Some(_)) => {
            quit = true;
            Ok(Value::Null)
        }
        (other, Some(_)) => Err(format!("Unknown shell command: {other}")),
    };
    bridge.respond(&id, outcome);
    if quit {
        close_app(&app, bridge);
    }
}

/// Command that starts the backend: an explicit override, a frozen sidecar
/// next to the shell executable in release builds, or the repository checkout.
fn backend_command() -> Command {
    if let Ok(path) = std::env::var("NEXI_BACKEND") {
        let path = PathBuf::from(path);
        if path.is_file() {
            return Command::new(path);
        }
    }
    let exe_name = if cfg!(windows) {
        "nexi-backend.exe"
    } else {
        "nexi-backend"
    };
    if !cfg!(debug_assertions) {
        if let Some(dir) = std::env::current_exe()
            .ok()
            .and_then(|exe| exe.parent().map(PathBuf::from))
        {
            for candidate in [
                dir.join(exe_name),
                dir.join("backend").join(exe_name),
                dir.join("resources").join("backend").join(exe_name),
            ] {
                if candidate.is_file() {
                    return Command::new(candidate);
                }
            }
        }
    }
    // Development: run the backend from the repository checkout.
    let root = std::env::var_os("NEXI_ROOT")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .parent()
                .expect("tauri/ must live inside the repository")
                .to_path_buf()
        });
    if cfg!(debug_assertions) {
        for profile in ["debug", "release"] {
            let candidate = root
                .join("backend")
                .join("target")
                .join(profile)
                .join(exe_name);
            if candidate.is_file() {
                return Command::new(candidate);
            }
        }
    }
    let python = std::env::var("NEXI_PYTHON").unwrap_or_else(|_| "python".to_string());
    let mut command = Command::new(python);
    command.args(["-m", "nexi.tauri"]).current_dir(root);
    command
}

/// Windows starts the new process with ``--nexi-restart <pid>`` so it waits
/// for the old shell to exit before opening a window (same contract as the
/// pywebview build, see nexi/update.py).
pub fn handle_restart_flag() -> bool {
    let mut args = std::env::args().skip(1);
    if args.next().as_deref() != Some("--nexi-restart") {
        return false;
    }
    let Some(pid) = args.next().and_then(|value| value.parse::<u32>().ok()) else {
        return false;
    };
    if let Ok(exe) = std::env::current_exe() {
        win32::wait_for_pid(pid, None);
        let mut command = Command::new(exe);
        command.args(args);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const DETACHED_PROCESS: u32 = 0x0000_0008;
            const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
            command.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
        }
        let _ = command.spawn();
    }
    true
}
