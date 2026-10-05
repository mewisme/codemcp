mod native;
pub mod protocol;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            native::desktop_connection_state,
            native::desktop_runtime_targets,
            native::desktop_runtime_switch,
            native::desktop_runtime_start,
            native::desktop_runtime_retry,
            native::desktop_runtime_invoke
        ])
        .setup(native::setup)
        .run(tauri::generate_context!())
        .expect("failed to run CodeMCP Desktop");
}
