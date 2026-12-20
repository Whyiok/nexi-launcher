//! Crash card generator ported from ``nexi/crash.py::diagnose_crash``.

use crate::extras;
use serde_json::{json, Value};
use std::path::Path;

const LOG_LIMIT: usize = 262144;
const REPORT_LIMIT: usize = 65536;

fn has(text: &str, patterns: &[&str]) -> bool {
    patterns.iter().any(|p| text.contains(p))
}

pub fn diagnose(
    game_dir: &str,
    exit_code: i64,
    ram: i64,
    ram_max: i64,
    java_override: bool,
    mods_present: bool,
    options_present: bool,
    stderr_text_in: &str,
) -> String {
    let game = Path::new(game_dir);
    let report = extras::latest_crash_report(game_dir);
    let report_path = if report.is_empty() { None } else { Some(report.clone()) };
    let report_text = match &report_path {
        Some(path) => extras::read_tail(path, REPORT_LIMIT),
        None => String::new(),
    };
    let log_path = game.join("logs").join("latest.log");
    let log_text = extras::read_tail(&log_path.to_string_lossy(), LOG_LIMIT);
    let stderr_text = {
        let chars: Vec<char> = stderr_text_in.chars().collect();
        if chars.len() > REPORT_LIMIT { chars[chars.len() - REPORT_LIMIT..].iter().collect() } else { stderr_text_in.to_string() }
    };
    let text = format!("{}\n{}\n{}", report_text, log_text, stderr_text).to_lowercase();
    let description = extras::crash_description(&report_text);
    let report_name = report_path.as_ref().and_then(|p| Path::new(p).file_name()).map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let mut crash = serde_json::Map::new();
    crash.insert("exit_code".into(), json!(exit_code));
    crash.insert("log".into(), json!(extras::crash_excerpt(&report_text, &log_text, &stderr_text)));
    crash.insert("report".into(), json!(report_path.clone().unwrap_or_default()));
    crash.insert("report_name".into(), json!(report_name));
    crash.insert("description".into(), json!(description));
    crash.insert("world".into(), json!(extras::crash_level_name(&report_text, &log_text)));

    if has(&text, &["outofmemoryerror", "java heap space", "insufficient memory for the java runtime",
        "there is insufficient memory", "could not reserve enough space for object heap",
        "invalid maximum heap size"]) {
        let target = ram_max.min(4.max(ram + 2));
        let fix: Option<Value> = if target > ram {
            Some(json!({"action": "raise_ram", "label": format!("Raise memory to {} GB", target)}))
        } else { None };
        let mut steps: Vec<Value> = vec![json!("Close browsers, other games and heavy programs, then start the game again.")];
        if fix.is_some() {
            steps.push(json!("Use Auto-fix to give this profile more memory."));
        } else {
            steps.push(json!("The profile already uses the maximum memory the launcher allows."));
        }
        steps.push(json!("If it keeps happening, lower the render distance or remove some heavy mods and shaderpacks."));
        crash.insert("kind".into(), json!("memory"));
        crash.insert("title".into(), json!("Minecraft ran out of memory"));
        crash.insert("summary".into(), json!("Java reached the profile's memory limit and the game was stopped."));
        crash.insert("why".into(), json!("The game needed more memory than the profile was allowed to use. Large modpacks, high render distance and shaderpacks increase that need."));
        crash.insert("steps".into(), Value::Array(steps));
        crash.insert("fix".into(), fix.unwrap_or(Value::Null));
        return Value::Object(crash).to_string();
    }

    if has(&text, &["unsupportedclassversionerror", "class file version", "has been compiled by a more recent version",
        "requires java", "error occurred during initialization of vm", "could not create the java virtual machine",
        "unrecognized vm option", "java: not found"]) {
        let fix: Option<Value> = if java_override {
            Some(json!({"action": "reset_java", "label": "Use the launcher's Java"}))
        } else { None };
        let mut steps: Vec<Value> = Vec::new();
        if fix.is_some() {
            steps.push(json!("Use Auto-fix to stop forcing a custom Java — the launcher will pick the runtime this version expects."));
        } else {
            steps.push(json!("Open Settings → Java and make sure no custom Java path is set."));
        }
        steps.push(json!("If a mod requires a newer Java, update the mod or use a Minecraft version that supports it."));
        steps.push(json!("Use Profile → Verify files if Java's runtime files look damaged."));
        crash.insert("kind".into(), json!("java"));
        crash.insert("title".into(), json!("The game is running on the wrong Java version"));
        crash.insert("summary".into(), json!("A class in the game or in a mod was built for a different Java version, or Java could not start at all."));
        crash.insert("why".into(), json!("Newer Minecraft versions and many mods need a newer Java. A manually selected Java can also be too old, too new or incomplete."));
        crash.insert("steps".into(), Value::Array(steps));
        crash.insert("fix".into(), fix.unwrap_or(Value::Null));
        return Value::Object(crash).to_string();
    }

    if has(&text, &["incompatible mod set", "mod resolution encountered an error",
        "missing or unsupported mandatory dependencies", "duplicate mods", "incompatible mods found",
        "mod resolution failed", "mods.toml", "mixin apply failed", "mixin transformation",
        "invalidinjectionexception", "mixin config", "mixinextras", "mixin.injection", "mixin apply",
        "nosuchmethoderror", "nosuchfielderror", "abstractmethoderror", "mod loading issue", "modlauncher error"]) {
        let fix: Option<Value> = if mods_present {
            Some(json!({"action": "disable_mods", "label": "Disable mods"}))
        } else { None };
        let mixin = text.contains("mixin");
        let mut steps: Vec<Value> = Vec::new();
        if fix.is_some() {
            steps.push(json!("Use Auto-fix to move the mods folder aside — the game will start without mods."));
        } else {
            steps.push(json!("Remove the mods one by one from the mods folder and start the game after each removal."));
        }
        steps.push(json!("Read the crash report to find the named mod, then reinstall it with its required dependencies for this game version."));
        steps.push(json!("Add mods back in small groups to find the one that breaks the game."));
        crash.insert("kind".into(), json!(if mixin { "mixin" } else { "mods" }));
        crash.insert("title".into(), json!("A mod stopped the game from starting"));
        crash.insert("summary".into(), json!(if mixin {
            "A mod could not be patched into the game (a mixin failed), so Minecraft stopped."
        } else {
            "The loader found conflicting, missing or incompatible mods and refused to launch."
        }));
        crash.insert("why".into(), json!(if mixin {
            "Mixin patches are version-specific: a mod built for another Minecraft or loader version, or a second copy of the same mod, breaks the patch and stops the game."
        } else {
            "Mods must match the game version and the loader, and every dependency has to be installed at a compatible version."
        }));
        crash.insert("steps".into(), Value::Array(steps));
        crash.insert("fix".into(), fix.unwrap_or(Value::Null));
        return Value::Object(crash).to_string();
    }

    if has(&text, &["failed to locate library", "missing library", "invalid or corrupt jarfile",
        "error opening zip file", "could not find or load main class", "unable to access jarfile",
        "noclassdeffounderror", "classnotfoundexception", "jvm.cfg", "0xc0000135", "0xc000007b",
        "vcruntime", "msvcp140"]) {
        crash.insert("kind".into(), json!("files"));
        crash.insert("title".into(), json!("Game files are missing or damaged"));
        crash.insert("summary".into(), json!("Minecraft could not find a library or one of its core files, so it exited."));
        crash.insert("why".into(), json!("A download was interrupted, a file was deleted, or an antivirus removed a library. Loader installs can also leave a version without all of its libraries."));
        crash.insert("steps".into(), json!([
            "Use Auto-fix to re-download any missing or damaged files.",
            "If the error names vcruntime or msvcp, install the Microsoft Visual C++ Redistributable (x64) and start the game again.",
            "If an antivirus lists a game file as a threat, add the launcher folder to its exclusions.",
            "Start the game again after the check finishes."
        ]));
        crash.insert("fix".into(), json!({"action": "verify_files", "label": "Verify game files"}));
        return Value::Object(crash).to_string();
    }

    if has(&text, &["shaderpack", "shader compilation", "glsl", "createprogram", "program link",
        "iris shaders", "iris-shaders"]) {
        let steps = json!([
            "Use Auto-fix to switch the shaderpacks folder off — the game will start without shaders.",
            "Reinstall the shaderpack, or pick one built for this Minecraft version.",
            "Update the graphics driver if the game also crashes without shaders."
        ]);
        crash.insert("kind".into(), json!("shaders"));
        crash.insert("title".into(), json!("A shader pack could not be loaded"));
        crash.insert("summary".into(), json!("Minecraft or the shader mod failed while compiling the active shader pack, so the game stopped."));
        crash.insert("why".into(), json!("Shader packs target specific versions of Iris/OptiFine and Minecraft, and a partially copied pack or a driver that cannot compile it will stop the game."));
        crash.insert("steps".into(), steps);
        crash.insert("fix".into(), json!({"action": "disable_shaderpacks", "label": "Switch shaders off"}));
        return Value::Object(crash).to_string();
    }

    if has(&text, &["pixel format not accelerated", "glfw error", "failed to create window",
        "opengl error", "unsupported opengl", "wglcreatecontext failed", "exception_access_violation",
        "0xc0000005", "-1073741819", "ig4icd", "ig9icd", "nvoglv"]) {
        let fix: Option<Value> = if options_present {
            Some(json!({"action": "reset_graphics", "label": "Reset graphics settings"}))
        } else { None };
        let mut steps: Vec<Value> = vec![json!("Update the graphics driver from the GPU manufacturer's site (NVIDIA, AMD or Intel), not through Windows Update.")];
        if fix.is_some() {
            steps.push(json!("Use Auto-fix to reset options.txt if a wrong graphics mode was saved."));
        } else {
            steps.push(json!("Delete options.txt in the game folder to return Minecraft to its default graphics settings."));
        }
        steps.push(json!("Disable overlays and try starting the game without mods."));
        crash.insert("kind".into(), json!("graphics"));
        crash.insert("title".into(), json!("The graphics driver stopped the game"));
        crash.insert("summary".into(), json!("Minecraft could not create a graphics context or the driver crashed while the game was running."));
        crash.insert("why".into(), json!("Outdated or broken GPU drivers, forced graphics settings and overlay programs (Discord, GeForce Experience, MSI Afterburner) can all interrupt the game this way."));
        crash.insert("steps".into(), Value::Array(steps));
        crash.insert("fix".into(), fix.unwrap_or(Value::Null));
        return Value::Object(crash).to_string();
    }

    if has(&text, &["level.dat", "chunk file at", "corrupted chunk", "region file", "failed to load level", "corrupted save"]) {
        let world = crash.get("world").and_then(Value::as_str).filter(|s| !s.is_empty()).unwrap_or("this world").to_string();
        crash.insert("kind".into(), json!("world"));
        crash.insert("title".into(), json!("The world could not be loaded"));
        crash.insert("summary".into(), json!(format!("Minecraft failed while reading the save \"{}\".", world)));
        crash.insert("why".into(), json!("The save was interrupted while writing, the disk ran out of space, or an old world was opened by a much newer version."));
        crash.insert("steps".into(), json!([
            "Use Auto-fix to restore the newest world backup if one exists (the damaged save is left untouched).",
            "Open the world with the Minecraft version it was created in.",
            "Check that the disk has free space before playing again."
        ]));
        crash.insert("fix".into(), Value::Null);
        return Value::Object(crash).to_string();
    }

    if has(&text, &["invalid session", "failed to authenticate", "authentication servers are down", "invalid credentials"]) {
        crash.insert("kind".into(), json!("auth"));
        crash.insert("title".into(), json!("The account could not sign in"));
        crash.insert("summary".into(), json!("Minecraft closed because the session or the account credentials were rejected."));
        crash.insert("why".into(), json!("The login token expired, the account was signed in elsewhere, or the authentication service was unavailable."));
        crash.insert("steps".into(), json!([
            "Remove the account in Settings → Accounts and add it again.",
            "Make sure the system clock and time zone are correct.",
            "Wait a few minutes if the authentication servers are down, then try again."
        ]));
        crash.insert("fix".into(), Value::Null);
        return Value::Object(crash).to_string();
    }

    let summary = if !description.is_empty() {
        format!("The game reported: {}.", description)
    } else {
        format!("Minecraft closed with exit code {} before it could show a clear error.", exit_code)
    };
    crash.insert("kind".into(), json!("unknown"));
    crash.insert("title".into(), json!("Minecraft closed unexpectedly"));
    crash.insert("summary".into(), json!(summary));
    crash.insert("why".into(), json!("The launcher did not find a known cause in the log. The crash report usually names the failing mod or driver."));
    crash.insert("steps".into(), json!([
        "Use Auto-fix to check the game files — it is safe and fixes damaged downloads.",
        "Open the crash report (Technical details below) and look for 'Caused by' or the last 'at ...' lines.",
        "If the crash started after adding mods or changing settings, undo that change and try again."
    ]));
    crash.insert("fix".into(), json!({"action": "verify_files", "label": "Verify game files"}));
    Value::Object(crash).to_string()
}
