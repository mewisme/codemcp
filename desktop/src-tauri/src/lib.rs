mod native;
pub mod protocol;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // Register before other plugins so Windows/Linux URL launches are
        // forwarded to the already running Desktop rather than creating a
        // second native host/session.
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if let Some(intent) = native::navigation::intent_from_args(&args) {
                native::navigation::deliver(app, intent);
            } else {
                native::lifecycle::show_main(app);
            }
        }))
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_deep_link::init())
        .invoke_handler(tauri::generate_handler![
            native::desktop_host_platform,
            native::lifecycle::desktop_quit,
            native::lifecycle::desktop_show,
            native::lifecycle::desktop_hide,
            native::lifecycle::desktop_tray_available,
            native::lifecycle::desktop_startup_enabled,
            native::lifecycle::desktop_set_startup,
            native::navigation::desktop_take_navigation,
            native::desktop_openai_state,
            native::desktop_connection_state,
            native::desktop_runtime_targets,
            native::desktop_runtime_switch,
            native::desktop_runtime_start,
            native::desktop_runtime_lifecycle,
            native::desktop_runtime_retry,
            native::desktop_runtime_invoke,
            native::desktop_operator_state,
            native::desktop_operation_catalog,
            native::desktop_surface_set_bounds,
            native::desktop_surface_set_visible,
            native::desktop_surface_focus,
            native::desktop_setup_inspect,
            native::desktop_setup_execute,
            native::desktop_setup_verify,
            native::desktop_onboarding_state,
            native::desktop_onboarding_save
        ])
        .setup(native::setup)
        .run(tauri::generate_context!())
        .expect("failed to run CodeMCP Desktop");
}
