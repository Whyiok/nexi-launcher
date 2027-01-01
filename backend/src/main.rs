//! Nexi Launcher backend in Rust.
//!
//! This binary is the sidecar the Tauri shell starts (``bridge.rs``): it
//! speaks the same JSON-lines protocol as ``python -m nexi.tauri`` and serves
//! the launcher API from Rust instead of Python. Pure logic modules are
//! shared with the existing pyo3 accelerators in ``native/src`` through
//! ``#[path]`` includes, so both builds use the same implementations.

#![allow(dead_code)]
#![allow(non_snake_case)]
#![recursion_limit = "512"]

// ---- shared pure modules from native/src ---------------------------------
#[path = "../../native/src/blockassets.rs"]
mod blockassets;
#[path = "../../native/src/crashtool.rs"]
mod crashtool;
#[path = "../../native/src/extras.rs"]
mod extras;
#[path = "../../native/src/instances.rs"]
mod instances;
#[path = "../../native/src/java_runtime.rs"]
mod java_runtime;
#[path = "../../native/src/loaders.rs"]
mod loaders;
#[path = "../../native/src/mctex.rs"]
mod mctex;
#[path = "../../native/src/misc.rs"]
mod misc;
#[path = "../../native/src/modpacks.rs"]
mod modpacks;
#[path = "../../native/src/netops.rs"]
mod netops;
#[path = "../../native/src/plugins.rs"]
mod plugins;
#[path = "../../native/src/serverlist.rs"]
mod serverlist;
#[path = "../../native/src/snapshots.rs"]
mod snapshots;
#[path = "../../native/src/text_utils.rs"]
mod text_utils;
#[path = "../../native/src/vanilla.rs"]
mod vanilla;
#[path = "../../native/src/version_range.rs"]
mod version_range;
#[path = "../../native/src/versions.rs"]
mod versions;
#[path = "../../native/src/websearch.rs"]
mod websearch;

// ---- backend modules -------------------------------------------------------
mod api;
mod config;
mod dialog;
mod links;
mod logging;
mod media;
mod net;
mod protocol;
mod plugin_host;
mod state;
mod system;
mod update;
mod util;
mod webserver;

use std::time::Duration;

fn main() {
    let raw_args: Vec<String> = std::env::args().collect();
    // A downloaded build started with --nexi-finish-update / --nexi-apply-dir
    // (or a relaunch with --nexi-restart) must not touch settings or open a
    // window.
    if update::finish_update(&raw_args[1..]) {
        return;
    }

    // Same one-time legacy moves as ``python -m nexi.tauri``.
    migrate_legacy_files();
    migrate_legacy_instances();

    logging::info(
        "backend",
        &format!("=== nexi-backend {} starting ===", config::VERSION),
    );

    if links::acquire_single_instance() == Some(false) {
        logging::warn("backend", "another launcher instance is already running");
        let link_uri = links::startup_link_from_args(&raw_args[1..]);
        if !link_uri.is_empty() && links::forward_link(&link_uri) {
            logging::info("backend", "nexi link forwarded to the running launcher");
        }
        return;
    }
    links::register_protocol();

    let app = state::AppState::new();
    app.bridge.serve(app.clone());

    let link_uri = links::startup_link_from_args(&raw_args[1..]);
    let app_for_links = app.clone();
    if !links::start_link_server(move |uri| links::open_link(&app_for_links, &uri, true)) {
        // Another launcher answers on the link port: hand it our link and leave.
        if !link_uri.is_empty() && links::forward_link(&link_uri) {
            logging::info("backend", "nexi link forwarded to the running launcher");
            return;
        }
        logging::warn("backend", "link port is busy but nobody answered");
    }
    if !link_uri.is_empty() {
        links::open_link(&app, &link_uri, false);
    }

    let url = match std::env::var("NEXI_WEBUI_URL") {
        Ok(value) if !value.trim().is_empty() => value.trim().to_string(),
        _ => match webserver::start(&config::webui_dir()) {
            Ok(value) => value,
            Err(error) => {
                logging::error("backend", &format!("could not start web interface server: {error}"));
                return;
            }
        },
    };
    app.bridge.send_ready(&url);
    logging::info("backend", &format!("backend ready at {url}"));

    // Wait until the shell closes our stdin (``closed`` is set by the reader).
    while !app.bridge.is_closed() {
        std::thread::sleep(Duration::from_millis(100));
    }
    api::on_closing(&app);
    plugin_host::stop();
    logging::info("backend", "shell went away, exiting");
}

fn migrate_legacy_files() {
    if !config::portable_mode() {
        if let Ok(base) = std::env::var("APPDATA") {
            let old_data = std::path::PathBuf::from(base).join(config::LEGACY_DATA_DIR_NAME);
            let new_data = config::data_dir();
            if old_data.is_dir() && !new_data.exists() {
                let _ = std::fs::rename(&old_data, &new_data);
            }
        }
    }
    let legacy = config::app_dir();
    let data = config::data_dir();
    if legacy == data {
        return;
    }
    if std::fs::create_dir_all(&data).is_err() {
        return;
    }
    for name in ["settings.json", "skins"] {
        let source = legacy.join(name);
        let target = data.join(name);
        if !source.exists() || target.exists() {
            continue;
        }
        if std::fs::rename(&source, &target).is_err() {
            let _ = copy_recursive(&source, &target);
        }
    }
}

fn copy_recursive(source: &std::path::Path, target: &std::path::Path) -> std::io::Result<()> {
    if source.is_dir() {
        std::fs::create_dir_all(target)?;
        for entry in std::fs::read_dir(source)? {
            let entry = entry?;
            copy_recursive(&entry.path(), &target.join(entry.file_name()))?;
        }
    } else {
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::copy(source, target)?;
    }
    Ok(())
}

fn migrate_legacy_instances() {
    let legacy = config::minecraft_dir().join("instances");
    let target = config::instances_dir();
    if !legacy.is_dir() || target.exists() {
        return;
    }
    if let Some(parent) = target.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if std::fs::rename(&legacy, &target).is_ok() {
        return;
    }
    let tmp = target.with_file_name("instances.tmp");
    let _ = std::fs::remove_dir_all(&tmp);
    if copy_recursive(&legacy, &tmp).is_ok() && std::fs::rename(&tmp, &target).is_err() {
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
