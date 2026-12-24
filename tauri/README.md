# Nexi Launcher — Tauri shell

This folder replaces the **pywebview shell** with a [Tauri 2](https://tauri.app)
window. The web interface (`webui/`) and the Python backend (`nexi/`) are kept:
the page is still the same HTML/CSS/JS, and the backend is still the same
`LauncherApi` — it just runs as a sidecar child process instead of inside
pywebview's process.

The old entry points keep working: `python launcher.py` (pywebview) and
`python launcher_native.py` (Qt) are untouched.

## How it works

```
Tauri window (WebView2)             Rust shell (nexi-launcher.exe)            Python backend (python -m nexi.tauri)
  webui/index.html          invoke   ┌──────────────────────────┐   stdin   ┌─────────────────────────────────────┐
  webui/js/tauri-bridge.js ────────► │ bridge_call              │ ────────► │ SidecarBridge → LauncherApi.<method>│
  (window.pywebview.api)             │ window_command (native)  │ ◄──────── │ reply / error                       │
  ◄────────────────────────────────  │ window_drag              │           │ TauriWindow → window.minimize() ... │
         HTTP (127.0.0.1, random port)│ tray, closing, restart   │ ◄──────── │ request: window.* / @closing        │
  webui static files ◄───────────────┤                          │ ────────► │ response                            │
                                     └──────────────────────────┘           └─────────────────────────────────────┘
```

* **`webui/js/tauri-bridge.js`** — loaded before `core.js`. When the page runs
  in Tauri (`window.__TAURI__` exists) it recreates `window.pywebview.api` as a
  proxy: ordinary methods become `invoke("bridge_call", …)`, window methods
  (`window_minimize`, `window_toggle_maximize`, `window_state`,
  `window_close`, `window_resize`, `window_activate`) become
  `invoke("window_command", …)` and drag strips call `invoke("window_drag")`.
  In a pywebview window the file does nothing.
* **`python launcher.py`** — entry point: starts the built Tauri shell when one
  is found (`_dist/tauri/NexiLauncher/`, `tauri/target/release/`,
  `tauri/target/debug/`, or `NEXI_TAURI_SHELL`), otherwise falls back to
  pywebview. `--pywebview` / `NEXI_SHELL=pywebview` forces the old window.
* **`tauri/src/main.rs`** — frameless window (1180×780, min 1000×690), tray
  icon (Open / Quit), close interception (lets Python save state), WebView2 GPU
  flags (same set as `nexi/app.py`, `MC_LAUNCHER_NO_GPU=1` disables them),
  `--nexi-restart <pid>` helper.
* **`tauri/src/bridge.rs`** — spawns the backend and exchanges JSON lines over
  its stdin/stdout. Rust → Python: `call` / `response`; Python → Rust:
  `reply` / `error` / `request` / `ready`.
* **`nexi/tauri/`** — the Python end:
  * `protocol.py` — the JSON-lines bridge. It duplicates fd 1 for the protocol
    and redirects the real stdout to the log, so nothing else can corrupt it.
  * `server.py` — loopback static server for `webui/` (random port).
  * `window.py` — `TauriWindow`: the pywebview-like window object that sends
    `window.*` requests to Rust.
  * `main.py` — entry point (`python -m nexi.tauri`): single instance, `nexi://`
    link server, closing hook — same as `nexi/app.py`.
* **`nexi/api/window.py`** — gained `set_window_provider()`; the Tauri backend
  installs `TauriWindow`, pywebview still uses the original code path.
* **`nexi/update.py`** — `_launch_command()` restarts `NEXI_TAURI_EXE` (the
  Tauri shell) when it is set, otherwise the old launcher exe.

## What moved from Python/pywebview to Rust

| Concern | Before | Now |
|---|---|---|
| Window creation, frame, background | pywebview + WinForms | Tauri (`main.rs`) |
| Minimize / maximize / maximize state / restore | Python + WinForms | `window_command` |
| Edge resizing from the frameless border | Python + `SendMessageW` on the WinForms handle | `window_command` → `win32::start_resize` |
| Dragging the window by title bar strips | pywebview drag regions | `window_drag` (`start_dragging`) |
| Close request (Alt+F4, taskbar, button) | WinForms closing event | `CloseRequested` → `@closing` → Python `on_close` |
| Tray icon with Open / Quit | — (new) | Tauri tray |
| Restart helper (`--nexi-restart <pid>`) | Python subprocess helper | Rust `handle_restart_flag` |
| Page hosting (`webui/`) | pywebview HTTP server | Python loopback static server (same origin model) |
| File dialogs | already `ctypes` common dialogs in Python | unchanged (still Python) |

`launcher_restart` still calls `schedule_restart()` in Python, which now
launches the Tauri exe with `--nexi-restart <python pid>`; the new shell waits
for the old backend to exit before opening the window.

## Run from source

Requirements: Python with `requirements.txt`, Rust toolchain (`cargo`), the
WebView2 runtime (the installer already checks it), and — on the GNU toolchain
used by `native/build.ps1` — the WinLibs `mingw64\bin` on `PATH`.

```powershell
cd C:\Users\matve\Desktop\nexi-launcher\tauri
cargo run
```

`cargo run` starts the backend with `python -m nexi.tauri` from the repository
root (override with `NEXI_PYTHON`, `NEXI_ROOT`, or point `NEXI_BACKEND` at an
exe). For remote-debugging the page set `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS`
— note the shell sets its own `additional_browser_args`, so use `MC_LAUNCHER_DEBUG`
for console output or the DOM inspector of WebView2 (`--remote-debugging-port`
is not forwarded by the shell).

> The GNU toolchain prints `ld.exe: .rsrc merge failure: multiple
> non-default manifests` while linking; it is a warning and the binary works.

## Build a distributable

```powershell
.\tauri\build.ps1              # shell + frozen backend → ..\_dist\tauri\NexiLauncher\
.\tauri\build.ps1 -ShellOnly   # shell only (expects python -m nexi.tauri in a checkout)
```

The release shell looks for the backend in this order:
`%NEXI_BACKEND%`, `nexi-backend.exe` next to `nexi-launcher.exe`,
`backend\nexi-backend.exe`, `resources\backend\nexi-backend.exe`, and only then
falls back to `python -m nexi.tauri` in the repository.

Besides the two executables, the build stages everything the release needs into
`..\_dist\tauri\NexiLauncher\`: `backend\plugin_host.py`, an embeddable Python
runtime in `backend\python\`, `webui\`, `nexi\`, `assets\` and `LICENSE`.
Built-in plugins are embedded inside `nexi-backend.exe` (from
`nexi/builtin_plugins.zip`) and unpacked into the launcher data folder, so
there is no loose `builtin_plugins\` folder in the install. It also writes `..\_dist\tauri\NexiLauncher.zip` and
`..\_dist\tauri\SHA256SUMS.txt`. The backend runs plugins with the bundled
`backend\python\python.exe` first, so Python does not need to be installed on
the PC; a system Python (or `NEXI_PYTHON`) is only a fallback if the bundled
runtime is missing.

## Configuration notes

* `tauri/tauri.conf.json` — `withGlobalTauri: true` (no JS bundler needed),
  empty `windows` list (the window is created in Rust after the backend URL is
  known), `frontendDist: ./ui` is just the dark placeholder shown while the
  backend starts.
* `tauri/capabilities/default.json` — the page comes from
  `http://127.0.0.1:<random port>`, so the capability has
  `"remote": { "urls": ["http://127.0.0.1:*"] }` and explicitly allows the
  three app commands (`allow-bridge-call`, `allow-window-command`,
  `allow-window-drag`). Those permissions are autogenerated by
  `tauri_build::AppManifest::new().commands([...])` in `build.rs`; without them
  Tauri answers `bridge_call not allowed. Plugin not found`.
* Icons in `tauri/icons/` are generated from `assets/nexi.ico`.

## Known limitations / next steps

* **Auto-update.** `nexi/update.py` still replaces `sys.executable`, which
  under Tauri is the *backend* (`python.exe` or `nexi-backend.exe`), not the
  Tauri app. The update check and restart flow work, but `update_install`
  needs a Tauri-side updater (signed bundle / NSIS) before it can replace
  `nexi-launcher.exe`. Keep the current update UI until that is implemented.
* **Bundling/signing/installer** (`tauri bundle`, NSIS, code signing) is not
  configured yet: `tauri.conf.json` has `bundle.active: false` and
  `build.ps1` only produces the folder with the shell + `backend\`.
* The `nexi://` protocol handler still points at the pywebview build's exe
  (`register_protocol()` in Python). A Tauri install needs its own protocol
  registration pointing at `nexi-launcher.exe`.
