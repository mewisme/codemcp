mod native;
pub mod protocol;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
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
