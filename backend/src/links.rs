//! ``nexi://`` protocol links and single-instance forwarding
//! (port of the runtime part of ``nexi/protocol.py`` and
//! ``nexi/app.py::_acquire_single_instance``).

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use crate::state::AppState;

pub const PROTOCOL: &str = "nexi";
const HOST: &str = "127.0.0.1";
const PORT: u16 = 47821;
const MAGIC: &[u8] = b"NEXI-LINK ";
const MAX_URI: usize = 4096;

/// The ``nexi://`` URL passed by the browser, or an empty string.
pub fn link_uri_from_args<S: AsRef<str>>(args: &[S]) -> String {
    crate::extras::protocol_link_uri_from_args(
        args.iter().map(|arg| arg.as_ref().to_string()).collect(),
    )
}

/// Profile slug from a ``--launch-profile <slug>`` shortcut argument.
pub fn launch_profile_from_args<S: AsRef<str>>(args: &[S]) -> String {
    let items: Vec<&str> = args.iter().map(|arg| arg.as_ref()).collect();
    for (index, item) in items.iter().enumerate() {
        if *item == "--launch-profile" {
            if let Some(value) = items.get(index + 1) {
                return value.trim().to_string();
            }
        }
        if let Some(value) = item.strip_prefix("--launch-profile=") {
            return value.trim().to_string();
        }
    }
    String::new()
}

/// The link a fresh launcher process should handle: a ``nexi://`` URL passed
/// by the browser or a profile shortcut (``--launch-profile``).
pub fn startup_link_from_args<S: AsRef<str>>(args: &[S]) -> String {
    let direct = link_uri_from_args(args);
    if !direct.is_empty() {
        return direct;
    }
    let profile = launch_profile_from_args(args);
    if profile.is_empty() {
        return String::new();
    }
    format!("nexi://launch/{}", profile)
}

/// Hold a named mutex so only one launcher runs per Windows session.
///
/// Returns ``Some(true)`` when this process owns the launcher, ``Some(false)``
/// when another instance is already running and ``None`` when the check is not
/// available (non-Windows or disabled with ``MC_LAUNCHER_MULTI=1``).
pub fn acquire_single_instance() -> Option<bool> {
    if let Ok(value) = std::env::var("MC_LAUNCHER_MULTI") {
        let value = value.trim().to_ascii_lowercase();
        if matches!(value.as_str(), "1" | "true" | "yes" | "on") {
            return None;
        }
    }
    #[cfg(windows)]
    {
        use std::sync::OnceLock;
        static HANDLE: OnceLock<usize> = OnceLock::new();
        #[link(name = "kernel32")]
        extern "system" {
            fn CreateMutexW(
                attributes: *mut std::ffi::c_void,
                initial_owner: i32,
                name: *const u16,
            ) -> isize;
            fn GetLastError() -> u32;
        }
        let wide: Vec<u16> = "Local\\NexiLauncher.SingleInstance"
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        let handle = unsafe { CreateMutexW(std::ptr::null_mut(), 0, wide.as_ptr()) };
        if handle == 0 {
            return None;
        }
        // ERROR_ALREADY_EXISTS
        if unsafe { GetLastError() } == 183 {
            return Some(false);
        }
        let _ = HANDLE.set(handle as usize);
        Some(true)
    }
    #[cfg(not(windows))]
    {
        None
    }
}

/// Point ``nexi://`` at the launcher executable in the current user's registry.
pub fn register_protocol() {
    let exe = std::env::var("NEXI_TAURI_EXE")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .or_else(|| {
            std::env::current_exe()
                .ok()
                .map(|path| path.display().to_string())
        });
    let Some(exe) = exe else { return };
    let base = format!("HKCU\\Software\\Classes\\{PROTOCOL}");
    let ok = run_reg(&["add", &base, "/ve", "/d", "URL:Nexi Launcher protocol", "/f"])
        && run_reg(&["add", &base, "/v", "URL Protocol", "/d", "", "/f"])
        && run_reg(&[
            "add",
            &format!("{base}\\shell\\open\\command"),
            "/ve",
            "/d",
            &format!("\"{exe}\" \"%1\""),
            "/f",
        ]);
    if ok {
        crate::logging::info(
            "protocol",
            &format!("nexi:// protocol registered for {exe}"),
        );
    } else {
        crate::logging::warn("protocol", "could not register the nexi:// protocol");
    }
}

fn run_reg(args: &[&str]) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        std::process::Command::new("reg")
            .args(args)
            .creation_flags(CREATE_NO_WINDOW)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map(|status| status.success())
            .unwrap_or(false)
    }
    #[cfg(not(windows))]
    {
        let _ = args;
        false
    }
}

/// Send *uri* to the running launcher; true when it accepted it.
pub fn forward_link(uri: &str) -> bool {
    let mut payload = MAGIC.to_vec();
    payload.extend_from_slice(uri.as_bytes());
    for _ in 0..6 {
        if let Ok(mut stream) = TcpStream::connect((HOST, PORT)) {
            let _ = stream.set_write_timeout(Some(Duration::from_millis(1500)));
            if stream.write_all(&payload).is_ok() {
                let _ = stream.set_read_timeout(Some(Duration::from_millis(1500)));
                let mut reply = [0u8; 8];
                if let Ok(read) = stream.read(&mut reply) {
                    if reply[..read].starts_with(b"OK") {
                        return true;
                    }
                }
            }
        }
        thread::sleep(Duration::from_millis(200));
    }
    false
}

/// Start the loopback server that receives links from second instances.
/// Returns false when the port is already busy (another launcher runs).
pub fn start_link_server<F>(callback: F) -> bool
where
    F: Fn(String) + Send + Sync + 'static,
{
    let listener = match TcpListener::bind((HOST, PORT)) {
        Ok(listener) => listener,
        Err(_) => return false,
    };
    let callback = Arc::new(callback);
    thread::Builder::new()
        .name("nexi-links".into())
        .spawn(move || {
            for stream in listener.incoming() {
                let Ok(stream) = stream else { return };
                let callback = callback.clone();
                thread::spawn(move || handle_connection(stream, callback));
            }
        })
        .is_ok()
}

fn handle_connection<F>(mut stream: TcpStream, callback: Arc<F>)
where
    F: Fn(String) + Send + Sync + 'static,
{
    let _ = stream.set_read_timeout(Some(Duration::from_millis(3000)));
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 1024];
    while buffer.len() < MAX_URI {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(read) => {
                buffer.extend_from_slice(&chunk[..read]);
                if chunk[..read].contains(&b'\n') {
                    break;
                }
            }
            Err(_) => break,
        }
    }
    let trimmed = buffer
        .iter()
        .copied()
        .rev()
        .skip_while(|byte| byte.is_ascii_whitespace())
        .collect::<Vec<u8>>();
    let raw: Vec<u8> = trimmed.into_iter().rev().collect();
    if !raw.starts_with(MAGIC) {
        return;
    }
    let uri = String::from_utf8_lossy(&raw[MAGIC.len()..]).trim().to_string();
    let _ = stream.write_all(b"OK");
    if !uri.is_empty() {
        callback(uri);
    }
}

/// Open a link at startup or from the link server: activate the window and
/// hand the URL to the API in the background.
pub fn open_link(state: &Arc<AppState>, uri: &str, activate: bool) {
    if activate {
        let _ = crate::api::window::window_activate(state);
    }
    if let Some(slug) = uri.strip_prefix("nexi://launch/") {
        let slug = slug.trim_matches('/').trim().to_string();
        let state = state.clone();
        thread::Builder::new()
            .name("nexi-launch-profile".into())
            .spawn(move || {
                crate::api::launch::launch_profile_by_slug(&state, &slug);
            })
            .ok();
        return;
    }
    if !uri.is_empty() {
        let state = state.clone();
        let uri = uri.to_string();
        thread::Builder::new()
            .name("nexi-link".into())
            .spawn(move || {
                crate::api::nexi::handle_link(&state, &uri);
            })
            .ok();
    }
}
