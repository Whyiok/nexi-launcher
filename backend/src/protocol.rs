//! JSON-lines bridge between the Tauri shell and the Rust backend.
//!
//! Same contract as ``nexi/tauri/protocol.py``:
//!
//! Rust -> backend  ``{"type": "call", "id": N, "method": name, "args": [...]}``
//! backend -> Rust  ``{"type": "reply", "id": N, "result": ...}``
//! backend -> Rust  ``{"type": "error", "id": N, "message": ...}``
//! backend -> Rust  ``{"type": "request", "id": "pN", "cmd": name, "args": {...}}``
//! Rust -> backend  ``{"type": "response", "id": "pN", "ok": true, "result": ...}``
//! backend -> Rust  ``{"type": "ready", "url": "http://127.0.0.1:PORT/"}``
//!
//! Every call runs on its own thread so a slow call never blocks window
//! commands or other calls. Requests to the shell (``window.*``) block the
//! calling worker until the matching ``response`` arrives.

use std::collections::HashMap;
use std::io::{self, BufRead, BufWriter, Write};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};

use crate::state::AppState;
use crate::logging;

pub struct Bridge {
    out: Mutex<BufWriter<io::Stdout>>,
    pending: Mutex<HashMap<String, mpsc::Sender<Result<Value, String>>>>,
    next_id: AtomicU64,
    closed: AtomicBool,
}

impl Bridge {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            out: Mutex::new(BufWriter::new(io::stdout())),
            pending: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
            closed: AtomicBool::new(false),
        })
    }

    pub fn write(&self, message: &Value) {
        let line = match serde_json::to_string(message) {
            Ok(text) => text,
            Err(_) => return,
        };
        let mut guard = self.out.lock().unwrap();
        let _ = guard.write_all(line.as_bytes());
        let _ = guard.write_all(b"\n");
        let _ = guard.flush();
    }

    pub fn send_ready(&self, url: &str) {
        self.write(&json!({"type": "ready", "url": url}));
    }

    /// Ask the shell to do something (window controls, etc.).
    pub fn request(&self, cmd: &str, args: Value, timeout: Duration) -> Result<Value, String> {
        if self.closed.load(Ordering::SeqCst) {
            return Err("The launcher shell is not connected.".into());
        }
        let ident = format!("p{}", self.next_id.fetch_add(1, Ordering::SeqCst));
        let (tx, rx) = mpsc::channel();
        self.pending.lock().unwrap().insert(ident.clone(), tx);
        self.write(&json!({"type": "request", "id": ident, "cmd": cmd, "args": args}));
        let outcome = match rx.recv_timeout(timeout) {
            Ok(result) => result,
            Err(_) => Err(format!("The shell did not answer {cmd}.")),
        };
        self.pending.lock().unwrap().remove(&ident);
        outcome
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    fn resolve(&self, message: &Value) {
        let Some(ident) = message.get("id").and_then(Value::as_str) else {
            return;
        };
        let waiter = self.pending.lock().unwrap().remove(ident);
        if let Some(tx) = waiter {
            if message.get("ok").and_then(Value::as_bool).unwrap_or(false) {
                let _ = tx.send(Ok(message.get("result").cloned().unwrap_or(Value::Null)));
            } else {
                let error = message
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("Shell request failed.")
                    .to_string();
                let _ = tx.send(Err(error));
            }
        }
    }

    /// Read loop: dispatch ``call`` messages and resolve ``response`` ones.
    pub fn serve(self: &Arc<Self>, state: Arc<AppState>) {
        let bridge = self.clone();
        let reader_bridge = self.clone();
        let reader_state = state;
        let _ = std::thread::Builder::new()
            .name("nexi-bridge-reader".into())
            .spawn(move || {
                let stdin = io::stdin();
                for line in stdin.lock().lines() {
                    let Ok(line) = line else { break };
                    let line = line.trim();
                    if line.is_empty() {
                        continue;
                    }
                    let Ok(message) = serde_json::from_str::<Value>(line) else {
                        logging::warn("bridge", "ignoring non-JSON input");
                        continue;
                    };
                    match message.get("type").and_then(Value::as_str) {
                        Some("response") => reader_bridge.resolve(&message),
                        Some("call") => {
                            let call_state = reader_state.clone();
                            let call_bridge = reader_bridge.clone();
                            let _ = std::thread::Builder::new()
                                .name("nexi-call".into())
                                .spawn(move || handle_call(&call_bridge, &call_state, message));
                        }
                        _ => {}
                    }
                }
                reader_bridge.closed.store(true, Ordering::SeqCst);
                let waiting: Vec<_> = reader_bridge
                    .pending
                    .lock()
                    .unwrap()
                    .drain()
                    .map(|(_, tx)| tx)
                    .collect();
                for tx in waiting {
                    let _ = tx.send(Err("The launcher shell disconnected.".into()));
                }
            });
        let _ = bridge;
    }
}

fn handle_call(bridge: &Arc<Bridge>, state: &Arc<AppState>, message: Value) {
    let ident = message.get("id").cloned().unwrap_or(Value::Null);
    let method = message
        .get("method")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let args = message
        .get("args")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    // Routine calls are intentionally not logged: poll and log tailing alone
    // fire several calls per second and used to flood launcher.log. Errors and
    // noticeably slow calls still leave a trace for diagnostics.
    let started = std::time::Instant::now();
    let outcome = if method == "@closing" {
        crate::api::on_closing(state);
        Ok(Value::Null)
    } else {
        crate::api::dispatch(state, &method, &args)
    };
    let elapsed_ms = started.elapsed().as_millis();
    if elapsed_ms >= 1500 {
        logging::warn("bridge", &format!("{method} took {elapsed_ms} ms"));
    }
    match outcome {
        Ok(result) => {
            let error = result.get("error").and_then(Value::as_str).unwrap_or("");
            if !error.is_empty() {
                logging::error("bridge", &format!("{method}: {error}"));
            }
            bridge.write(&json!({"type": "reply", "id": ident, "result": result}));
        }
        Err(error) => {
            logging::error("bridge", &format!("{method} failed: {error}"));
            bridge.write(&json!({"type": "error", "id": ident, "message": error}));
        }
    }
}
