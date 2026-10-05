mod native;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(native::setup)
        .run(tauri::generate_context!())
        .expect("failed to run CodeMCP Desktop");
}
