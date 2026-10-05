mod native;
pub mod protocol;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![native::desktop_connection_state])
        .setup(native::setup)
        .run(tauri::generate_context!())
        .expect("failed to run CodeMCP Desktop");
}
