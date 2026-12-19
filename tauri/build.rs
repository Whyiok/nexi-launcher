fn main() {
    // Generate `allow-<command>` permissions for the app commands so the
    // capability can grant them to the loopback page (remote URL).
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new().commands(&[
                "bridge_call",
                "window_command",
                "window_drag",
            ]),
        ),
    )
    .expect("failed to run tauri-build");
}
