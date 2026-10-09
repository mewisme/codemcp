//! Isolated, Windows-native WRY overlay lifecycle verification.
//! Run: cargo run --example native_overlay_smoke --features custom-protocol
//! Writes a machine-readable result without starting CodeMCP's runtime or agents.

#[cfg(windows)]
#[path = "../src/native/overlay.rs"]
mod overlay;

#[cfg(windows)]
#[link(name = "user32")]
unsafe extern "system" {
    fn GetWindow(hwnd: *mut std::ffi::c_void, command: u32) -> *mut std::ffi::c_void;
}

#[cfg(windows)]
fn result_path() -> std::path::PathBuf {
    std::env::temp_dir().join("codemcp-overlay-host-smoke.json")
}

#[cfg(windows)]
fn wait_for_disposal(app: &tauri::AppHandle) -> Result<(), String> {
    use tauri::Manager;
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(6);
    while app.get_window(overlay::OVERLAY_WINDOW).is_some() {
        if std::time::Instant::now() >= deadline {
            return Err("Tauri did not unregister the destroyed overlay window".into());
        }
        std::thread::sleep(std::time::Duration::from_millis(30));
    }
    Ok(())
}

#[cfg(windows)]
fn verify(app: &tauri::AppHandle) -> Result<serde_json::Value, String> {
    use tauri::Manager;

    let initial = overlay::prepare(app)?;
    if !initial.prepared {
        return Err("prepare failed to register overlay".into());
    }
    if app.get_webview(overlay::OVERLAY_WEBVIEW).is_none() {
        return Err("overlay WebView is not registered".into());
    }
    let window = app
        .get_window(overlay::OVERLAY_WINDOW)
        .ok_or("overlay window missing")?;
    let main = app.get_window("main").ok_or("main window missing")?;
    let actual_owner = unsafe { GetWindow(window.hwnd().map_err(|e| e.to_string())?.0, 4) };
    let owned = actual_owner == main.hwnd().map_err(|e| e.to_string())?.0;
    if !owned {
        return Err("overlay is not owned by the main Desktop window".into());
    }
    if window.is_visible().map_err(|e| e.to_string())? {
        return Err("prepared overlay must remain hidden".into());
    }
    let id_before = window.hwnd().map_err(|e| e.to_string())?;
    drop(window);

    let second = overlay::prepare(app)?;
    if !second.prepared {
        return Err("second prepare failed".into());
    }
    let reused = app
        .get_window(overlay::OVERLAY_WINDOW)
        .ok_or("reused window vanished")?
        .hwnd()
        .map_err(|e| e.to_string())?
        == id_before;
    if !reused {
        return Err("second prepare created a different overlay".into());
    }
    overlay::dispose(app)?;
    if overlay::status(app).prepared {
        return Err("disposing overlay is still reported as prepared".into());
    }
    if app.get_window(overlay::OVERLAY_WINDOW).is_some() && overlay::prepare(app).is_ok() {
        return Err("prepare reused an overlay that is being destroyed".into());
    }
    wait_for_disposal(app)?;
    let disposed = !overlay::status(app).prepared;
    if !disposed {
        return Err("overlay remained prepared after destruction".into());
    }
    let recreated =
        overlay::prepare(app)?.prepared && app.get_webview(overlay::OVERLAY_WEBVIEW).is_some();
    if !recreated {
        return Err("overlay recreation failed".into());
    }
    overlay::dispose(app)?;
    wait_for_disposal(app)?;
    if overlay::status(app).prepared {
        return Err("final overlay disposal failed".into());
    }
    Ok(serde_json::json!({
        "ok": true, "prepared": true, "reused": reused,
        "hidden": true, "disposed": disposed, "recreated": recreated,
        "owned": owned
    }))
}

#[cfg(windows)]
fn main() {
    use std::time::Duration;
    use tauri::window::WindowBuilder;

    let _ = std::fs::remove_file(result_path());
    let run = tauri::Builder::default()
        .setup(|app| {
            WindowBuilder::new(app, "main")
                .title("CodeMCP native overlay smoke")
                .inner_size(400.0, 260.0)
                .build()?;
            let handle = app.handle().clone();
            // Allow Tauri's native Windows event loop to begin before creating
            // WebView2, and to process Destroyed before attempting recreation.
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(150));
                let result = verify(&handle)
                    .unwrap_or_else(|error| serde_json::json!({ "ok": false, "error": error }));
                let passed = result.get("ok").and_then(|v| v.as_bool()) == Some(true);
                let _ = std::fs::write(result_path(), result.to_string());
                handle.exit(if passed { 0 } else { 1 });
            });
            Ok(())
        })
        .run(tauri::generate_context!());

    if let Err(error) = run {
        let _ = std::fs::write(
            result_path(),
            serde_json::json!({ "ok": false, "error": error.to_string() }).to_string(),
        );
        std::process::exit(1);
    }
}

#[cfg(not(windows))]
fn main() {
    eprintln!("Native overlay lifecycle smoke test requires Windows");
    std::process::exit(2);
}
