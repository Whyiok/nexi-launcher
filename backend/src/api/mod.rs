//! Launcher API: method dispatch and the ported mixins.
//!
//! Each Python ``LauncherApi`` mixin (``nexi/api/*.py``) becomes a module in
//! this package. Methods that are not ported yet return a clear error so the
//! interface can point at the missing piece instead of silently doing nothing.

pub mod accounts;
pub mod background;
pub mod content;
pub mod create;
pub mod files;
pub mod launch;
pub mod loaders;
pub mod manage;
pub mod mods;
pub mod nexi;
pub mod optimize;
pub mod plugins;
pub mod profiles_extra;
pub mod shared;
pub mod skins;
pub mod update;
pub mod diagnostics;
pub mod home;
pub mod base;
pub mod profiles;
pub mod setup;
pub mod vcs;
pub mod window;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use serde_json::{json, Map, Value};

use crate::state::AppState;

pub fn arg(args: &[Value], index: usize) -> Option<&Value> {
    args.get(index)
}

pub fn arg_str(args: &[Value], index: usize) -> String {
    crate::util::str_of(args.get(index))
}

pub fn arg_bool(args: &[Value], index: usize) -> bool {
    crate::util::truthy(args.get(index))
}

/// Queue a ``{"t": kind, ...}`` event for the page (``LauncherApi._event``).
pub fn emit(state: &Arc<AppState>, kind: &str, mut payload: Map<String, Value>) {
    payload.insert("t".into(), json!(kind));
    let mut core = state.core.lock().unwrap();
    core.push_event(Value::Object(payload));
}

/// ``_status``: transient progress text for a screen.
pub fn status(state: &Arc<AppState>, screen: &str, text: &str, error: bool) {
    let mut payload = Map::new();
    payload.insert("screen".into(), json!(screen));
    payload.insert("text".into(), json!(text));
    payload.insert("error".into(), json!(error));
    emit(state, "status", payload);
}

/// ``_progress``: bytes done / total.
pub fn progress(state: &Arc<AppState>, done: u64, total: u64) {
    let mut payload = Map::new();
    payload.insert("value".into(), json!(done));
    payload.insert("total".into(), json!(total));
    emit(state, "progress", payload);
}

/// ``_log``: one line of a task's log panel.
pub fn log_line(state: &Arc<AppState>, channel: &str, line: &str) {
    let mut payload = Map::new();
    payload.insert("channel".into(), json!(channel));
    payload.insert("line".into(), json!(line));
    emit(state, "log", payload);
}

/// ``_event("busy", task=..., on=...)`` for one task.
pub fn busy_event(state: &Arc<AppState>, task: &str, on: bool) {
    let mut payload = Map::new();
    payload.insert("task".into(), json!(task));
    payload.insert("on".into(), json!(on));
    emit(state, "busy", payload);
}

/// Start a cancellable task: store its flag and mark the backend busy.
pub fn cancel_begin(state: &Arc<AppState>, task: &str) -> Arc<AtomicBool> {
    let flag = Arc::new(AtomicBool::new(false));
    *state.cancel.lock().unwrap() = Some(flag.clone());
    state.core.lock().unwrap().busy = task.to_string();
    flag
}

pub fn cancel_finish(state: &Arc<AppState>) {
    *state.cancel.lock().unwrap() = None;
    state.core.lock().unwrap().busy.clear();
}

pub fn cancel_request(state: &Arc<AppState>) -> bool {
    if let Some(flag) = state.cancel.lock().unwrap().as_ref() {
        flag.store(true, Ordering::SeqCst);
        return true;
    }
    false
}

pub fn cancel_requested(state: &Arc<AppState>) -> bool {
    state
        .cancel
        .lock()
        .unwrap()
        .as_ref()
        .map(|flag| flag.load(Ordering::SeqCst))
        .unwrap_or(false)
}

pub fn on_closing(state: &Arc<AppState>) {
    let core = state.core.lock().unwrap();
    core.save();
    crate::logging::info("backend", "closing hook: settings saved");
}

pub fn dispatch(state: &Arc<AppState>, method: &str, args: &[Value]) -> Result<Value, String> {
    if method.is_empty() || method.starts_with('_') {
        return Err(format!("AttributeError: Unknown bridge method: {method}"));
    }
    vcs::clear_backup_id();
    vcs::auto_backup_for_method(state, method, args);
    let result = dispatch_inner(state, method, args);
    let Some(backup_id) = vcs::take_backup_id() else {
        return result;
    };
    match result {
        Ok(Value::Object(mut map)) => {
            let failed = matches!(map.get("ok"), Some(Value::Bool(false)))
                || map
                    .get("error")
                    .map(|value| match value {
                        Value::Null => false,
                        Value::String(text) => !text.is_empty(),
                        _ => true,
                    })
                    .unwrap_or(false);
            if !failed {
                map.entry("backup_id".to_string())
                    .or_insert_with(|| json!(backup_id));
            }
            Ok(Value::Object(map))
        }
        other => other,
    }
}

fn dispatch_inner(state: &Arc<AppState>, method: &str, args: &[Value]) -> Result<Value, String> {
    match method {
        // ---- base ---------------------------------------------------------
        "log_js" => base::log_js(state, args),
        "set_default_ram" => base::set_default_ram(state, args),
        "set_theme" => base::set_theme(state, args),
        "set_custom_color" => base::set_custom_color(state, args),
        "set_design" => base::set_design(state, args),
        "set_color_mode" => base::set_color_mode(state, args),
        "set_snow" => base::set_snow(state, args),
        "set_hide_brand" => base::set_hide_brand(state, args),
        "set_mojang_skins" => base::set_mojang_skins(state, args),
        "set_side_expanded" => base::set_side_expanded(state, args),
        "set_side_width" => base::set_side_width(state, args),
        "set_builds_position" => base::set_builds_position(state, args),
        "set_nav_position" => base::set_nav_position(state, args),
        "set_header_position" => base::set_header_position(state, args),
        "set_language" => base::set_language(state, args),
        "set_pet" => base::set_pet(state, args),
        "set_pet_spot" => base::set_pet_spot(state, args),
        "set_home_pick" => base::set_home_pick(state, args),
        "set_home_favorite" => base::set_home_favorite(state, args),
        "set_home_hidden" => base::set_home_hidden(state, args),
        "complete_onboarding" => base::complete_onboarding(state),
        "accept_legal" => base::accept_legal(state),
        "set_java" => base::set_java(state, args),
        "pick_java" => base::pick_java(state),
        "open_shared" => base::open_shared(),
        "poll" => base::poll(state),
        "save_ui_cache" => base::save_ui_cache(args),
        "load_ui_cache" => base::load_ui_cache(),

        // ---- profile selection/state -------------------------------------
        "active_instance" => profiles::active_instance(state),
        "state" => Ok(profiles::state(state)),
        "refresh_instances" => profiles::refresh_instances(state, args),
        "reorder_instances" => profiles::reorder_instances(state, args),
        "select" => profiles::select(state, args),
        "set_player" => profiles::set_player(state, args),
        "set_ram" => profiles::set_ram(state, args),
        "set_game_defaults" => profiles::set_game_defaults(state, args),
        "apply_game_defaults" => profiles::apply_game_defaults(state, args),
        "instance_set_java_args" => profiles::instance_set_java_args(state, args),
        "instance_set_pre_commands" => profiles::instance_set_pre_commands(state, args),
        "instance_apply_jvm" => profiles::instance_apply_jvm(state, args),
        "instance_set_auto_backup" => profiles::instance_set_auto_backup(state, args),
        "instance_set_account" => profiles::instance_set_account(state, args),
        "open" => profiles::open(state, args),
        "open_instance" => profiles::open_instance(state, args),
        "profile_contents" => profiles::profile_contents(state, args),
        "screenshot_list" => profiles::screenshot_list(state),

        // ---- background ---------------------------------------------------
        "background_pick" => background::background_pick(state),
        "background_use" => background::background_use(state, args),
        "background_remove" => background::background_remove(state, args),
        "background_open_defaults" => background::background_open_defaults(),
        "background_clear" => background::background_clear(state),

        // ---- home ---------------------------------------------------------
        "home_state" => home::home_state(state),
        "home_world_delete" => home::home_world_delete(state, args),
        "home_server_delete" => home::home_server_delete(state, args),
        "world_map" => home::world_map(state, args),
        "world_info" => home::world_info(state, args),
        "world_tile" => home::world_tile(state, args),

        // ---- vcs ----------------------------------------------------------
        "vcs_state" => vcs::vcs_state(state, args),
        "vcs_diff" => vcs::vcs_diff(state, args),
        "vcs_snapshot" => vcs::vcs_snapshot(state, args),
        "vcs_restore" => vcs::vcs_restore(state, args),
        "vcs_delete" => vcs::vcs_delete(state, args),
        "vcs_connect" => vcs::vcs_connect(state),
        "vcs_disconnect" => vcs::vcs_disconnect(state),
        "vcs_sync" => vcs::vcs_sync(state, args),
        "vcs_pull" => vcs::vcs_pull(state, args),

        // ---- diagnostics --------------------------------------------------
        "game_logs_open" => diagnostics::game_logs_open(state),
        "game_logs_read" => diagnostics::game_logs_read(state),
        "logs_open" => diagnostics::logs_open(state),
        "logs_read" => diagnostics::logs_read(state),
        "share_game_log" => diagnostics::share_game_log(state, args),
        "share_launcher_log" => diagnostics::share_launcher_log(),
        "network_log" => diagnostics::network_log(),
        "network_clear" => diagnostics::network_clear(),
        "network_check" => diagnostics::network_check(),
        "set_proxy" => diagnostics::set_proxy(state, args),
        "set_modrinth_mirror" => diagnostics::set_modrinth_mirror(state, args),
        "set_dns" => diagnostics::set_dns(state, args),

        // ---- setup --------------------------------------------------------
        "setup_defaults" => setup::setup_defaults(state),
        "apply_setup" => setup::apply_setup(state, args),

        // ---- window -------------------------------------------------------
        "window_minimize" => window::window_minimize(state),
        "window_state" => window::window_state(state),
        "window_toggle_maximize" => window::window_toggle_maximize(state),
        "window_activate" => window::window_activate(state),
        "window_close" => window::window_close(state),
        "window_resize" => window::window_resize(state, args),

        other => {
            for module_result in [
                accounts::dispatch(state, other, args),
                content::dispatch(state, other, args),
                create::dispatch(state, other, args),
                files::dispatch(state, other, args),
                launch::dispatch(state, other, args),
                loaders::dispatch(state, other, args),
                manage::dispatch(state, other, args),
                mods::dispatch(state, other, args),
                nexi::dispatch(state, other, args),
                optimize::dispatch(state, other, args),
                plugins::dispatch(state, other, args),
                profiles_extra::dispatch(state, other, args),
                shared::dispatch(state, other, args),
                skins::dispatch(state, other, args),
                update::dispatch(state, other, args),
            ] {
                if let Some(result) = module_result {
                    return result;
                }
            }
            Err(format!(
                "NotImplementedError: {other} is not ported to the Rust backend yet"
            ))
        }
    }
}
