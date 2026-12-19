//! Tauri shell for Nexi Launcher.
//!
//! The web interface and the Python backend stay untouched; this binary
//! replaces the pywebview shell. It starts the backend as a sidecar, shows
//! the page it serves in a frameless window with a custom title bar, and
//! executes window commands (minimize / maximize / close / resize / drag /
//! activate) natively through Tauri. See ``tauri/README.md``.

#![windows_subsystem = "windows"]

mod bridge;
mod webui_server;
mod win32;

use std::sync::Arc;
use std::thread;
use std::time::Duration;

use serde_json::{json, Value};
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{
    AppHandle, Manager, RunEvent, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};

use bridge::Bridge;

const WINDOW_LABEL: &str = "main";

/// WebView2 flags that keep hardware acceleration on for the frosted panels
/// and canvas animations (the same set nexi/app.py passes to pywebview).
const BROWSER_ARGS_BASE: &str =
    "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection";
const BROWSER_ARGS_GPU: &str = "--enable-gpu-rasterization --enable-zero-copy \
--ignore-gpu-blocklist --enable-features=CanvasOopRasterization";

fn browser_args() -> String {
    let disabled = std::env::var("MC_LAUNCHER_NO_GPU")
        .map(|value| matches!(value.to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on"))
        .unwrap_or(false);
    if disabled {
        BROWSER_ARGS_BASE.to_string()
    } else {
        format!("{BROWSER_ARGS_BASE} {BROWSER_ARGS_GPU}")
    }
}

fn main() {
    // A restart helper waits for the old window to exit, then opens a fresh
    // launcher; it never starts a webview itself.
    if bridge::handle_restart_flag() {
        return;
    }

    let bridge = Bridge::new();
    // Serve the static interface from Rust so the window can open at once;
    // the Python process only has to provide the API and finishes loading in
    // the background. If the files are missing, fall back to the Python server.
    let webui_url = match webui_server::start() {
        Ok(url) => Some(url),
        Err(error) => {
            eprintln!("nexi-launcher: {error}");
            None
        }
    };
    let (ready_tx, ready_rx) = std::sync::mpsc::channel::<Option<String>>();
    if let Err(error) = bridge::spawn_backend(&bridge, ready_tx, webui_url.as_deref()) {
        eprintln!("nexi-launcher: {error}");
        win32::message_box("Nexi Launcher", &error);
        return;
    }

    let setup_bridge = bridge.clone();
    let setup_webui = webui_url.clone();
    let app = tauri::Builder::default()
        .manage(bridge.clone())
        .invoke_handler(tauri::generate_handler![
            bridge_call,
            window_command,
            window_drag
        ])
        .setup(move |app| {
            setup_bridge.set_app(app.handle().clone());
            let window = build_window(app)?;
            if let Err(error) = setup_tray(app.handle()) {
                // The tray is a convenience; the launcher still works without it.
                eprintln!("nexi-launcher: tray icon failed: {error}");
            }
            let mut shown_url = None;
            if let Some(url) = setup_webui {
                if let Ok(parsed) = url.parse::<tauri::Url>() {
                    if window.navigate(parsed).is_ok() {
                        shown_url = Some(url);
                        let _ = window.show();
                        let _ = window.set_focus();
                    }
                }
            }
            let handle = app.handle().clone();
            let target = window.clone();
            thread::spawn(move || {
                let url = ready_rx
                    .recv_timeout(Duration::from_secs(90))
                    .ok()
                    .flatten();
                let Some(url) = url else {
                    // The backend exited before it could serve the page: a
                    // second instance handing over a link, or a startup error.
                    handle.exit(0);
                    return;
                };
                if shown_url.as_deref() == Some(url.as_str()) {
                    return;
                }
                let parsed = match url.parse::<tauri::Url>() {
                    Ok(parsed) => parsed,
                    Err(_) => {
                        handle.exit(0);
                        return;
                    }
                };
                let fail_handle = handle.clone();
                let _ = handle.run_on_main_thread(move || {
                    if target.navigate(parsed).is_ok() {
                        let _ = target.show();
                        let _ = target.set_focus();
                    } else {
                        fail_handle.exit(0);
                    }
                });
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                // Alt+F4 and the taskbar close button go through here: let the
                // backend save its state before the process ends.
                api.prevent_close();
                let app = window.app_handle().clone();
                let bridge = app.state::<Arc<Bridge>>().inner().clone();
                bridge::close_app(&app, &bridge);
            }
        })
        .build(tauri::generate_context!())
        .expect("failed to build Nexi Launcher");

    app.run(|handle, event| {
        if let RunEvent::Exit = event {
            let bridge = handle.state::<Arc<Bridge>>().inner().clone();
            bridge.shutdown();
        }
    });
}

fn build_window(app: &mut tauri::App) -> tauri::Result<WebviewWindow> {
    // The window starts hidden with the bundled placeholder, then navigates
    // to the loopback server (preferably the Rust one) once its port is known.
    WebviewWindowBuilder::new(app, WINDOW_LABEL, WebviewUrl::App("index.html".into()))
        .title("Nexi Launcher")
        .inner_size(1180.0, 780.0)
        .min_inner_size(1000.0, 690.0)
        // The page draws its own title bar (logo, minimize, close).
        .decorations(false)
        .visible(false)
        .background_color(tauri::window::Color(3, 4, 5, 255))
        .additional_browser_args(&browser_args())
        .build()
}

/// Jump to the launcher window (tray click, nexi:// link).
fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(WINDOW_LABEL) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "Open Nexi Launcher", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &quit])?;
    let icon = Image::from_bytes(include_bytes!("../icons/icon.ico"))?;
    TrayIconBuilder::with_id("nexi-tray")
        .icon(icon)
        .tooltip("Nexi Launcher")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => show_main_window(app),
            "quit" => {
                let bridge = app.state::<Arc<Bridge>>().inner().clone();
                bridge::close_app(app, &bridge);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}

/// Forward ``window.pywebview.api.<method>(...)`` calls to the Python backend.
///
/// The command must be async: synchronous Tauri commands run on the main
/// thread, so one slow call (server ping, version list, …) would block every
/// other call and freeze the interface — including the plugin scripts that
/// load right after startup. `spawn_blocking` waits for the backend reply on a
/// worker thread while the rest of the IPC keeps flowing.
#[tauri::command]
async fn bridge_call(
    app: AppHandle,
    method: String,
    args: Vec<Value>,
) -> Result<Value, String> {
    let bridge = app.state::<Arc<Bridge>>().inner().clone();
    tauri::async_runtime::spawn_blocking(move || bridge.call(&method, args, None))
        .await
        .map_err(|err| format!("The bridge task failed: {err}"))?
}

/// Window controls of the custom title bar, handled natively by Rust instead
/// of going through Python/pywebview.
#[tauri::command]
async fn window_command(
    app: AppHandle,
    window: WebviewWindow,
    method: String,
    args: Vec<Value>,
) -> Value {
    tauri::async_runtime::spawn_blocking(move || {
        window_command_sync(&app, &window, &method, &args)
    })
    .await
    .unwrap_or_else(|err| json!({ "ok": false, "error": err.to_string() }))
}

fn window_command_sync(
    app: &AppHandle,
    window: &WebviewWindow,
    method: &str,
    args: &[Value],
) -> Value {
    match method {
        "window_minimize" => {
            let _ = window.minimize();
            json!({ "ok": true })
        }
        "window_toggle_maximize" => {
            let maximized = window.is_maximized().unwrap_or(false);
            if maximized {
                let _ = window.unmaximize();
            } else {
                let _ = window.maximize();
            }
            json!({ "ok": true, "maximized": !maximized })
        }
        "window_state" => {
            json!({ "ok": true, "maximized": window.is_maximized().unwrap_or(false) })
        }
        "window_close" => {
            let bridge = app.state::<Arc<Bridge>>().inner().clone();
            bridge::close_app(app, &bridge);
            json!({ "ok": true })
        }
        "window_activate" => {
            show_main_window(app);
            json!({ "ok": true })
        }
        "window_resize" => {
            let edge = args.first().and_then(Value::as_str).unwrap_or("");
            json!({ "ok": start_resize(app, window, edge) })
        }
        _ => json!({ "ok": false }),
    }
}

/// Start moving the frameless window from one of its drag strips.
#[tauri::command]
fn window_drag(window: WebviewWindow) {
    let _ = window.start_dragging();
}

/// Start a native resize from one of the frameless window's edges.
fn start_resize(app: &AppHandle, window: &WebviewWindow, edge: &str) -> bool {
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};

    let Some(code) = win32::edge_code(edge) else {
        return false;
    };
    let Ok(handle) = window.window_handle() else {
        return false;
    };
    let RawWindowHandle::Win32(raw) = handle.as_raw() else {
        return false;
    };
    let hwnd = raw.hwnd.get() as usize;
    let (tx, rx) = std::sync::mpsc::channel();
    // Letting Windows run the resize loop blocks until the mouse is released,
    // so it must happen on the main thread.
    let started = app
        .run_on_main_thread(move || {
            let ok = unsafe { win32::start_resize(hwnd, code) };
            let _ = tx.send(ok);
        })
        .is_ok();
    if !started {
        return false;
    }
    rx.recv_timeout(Duration::from_secs(120)).unwrap_or(false)
}
