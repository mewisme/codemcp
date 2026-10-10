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
    fn WindowFromPoint(point: WinPoint) -> *mut std::ffi::c_void;
    fn GetAncestor(hwnd: *mut std::ffi::c_void, flags: u32) -> *mut std::ffi::c_void;
    fn GetForegroundWindow() -> *mut std::ffi::c_void;
    fn SetForegroundWindow(hwnd: *mut std::ffi::c_void) -> i32;
    fn SetWindowPos(
        hwnd: *mut std::ffi::c_void,
        insert_after: *mut std::ffi::c_void,
        x: i32,
        y: i32,
        width: i32,
        height: i32,
        flags: u32,
    ) -> i32;
}

#[cfg(windows)]
#[repr(C)]
#[derive(Clone, Copy)]
struct WinPoint {
    x: i32,
    y: i32,
}

#[cfg(windows)]
fn devtools(
    app: &tauri::AppHandle,
    label: &str,
    method: &str,
    arguments: serde_json::Value,
) -> Result<serde_json::Value, String> {
    use std::sync::mpsc;
    use std::time::Duration;
    use tauri::Manager;
    use webview2_com::{CallDevToolsProtocolMethodCompletedHandler, CoTaskMemPWSTR};

    let webview = app.get_webview(label).ok_or("missing smoke WebView")?;
    let method = method.to_owned();
    let parameters = arguments.to_string();
    let (sender, receiver) = mpsc::sync_channel(1);
    webview
        .with_webview(move |platform| {
            let fail_sender = sender.clone();
            let result = (|| -> Result<(), String> {
                let core = unsafe { platform.controller().CoreWebView2() }
                    .map_err(|error| error.to_string())?;
                let method = CoTaskMemPWSTR::from(method.as_str());
                let parameters = CoTaskMemPWSTR::from(parameters.as_str());
                let callback_sender = sender.clone();
                let callback = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(
                    move |status, payload| {
                        let _ = callback_sender
                            .send(status.map(|_| payload).map_err(|e| e.to_string()));
                        Ok(())
                    },
                ));
                unsafe {
                    core.CallDevToolsProtocolMethod(
                        *method.as_ref().as_pcwstr(),
                        *parameters.as_ref().as_pcwstr(),
                        &callback,
                    )
                    .map_err(|error| error.to_string())
                }
            })();
            if let Err(error) = result {
                let _ = fail_sender.send(Err(error));
            }
        })
        .map_err(|error| error.to_string())?;
    let reply = receiver
        .recv_timeout(Duration::from_secs(5))
        .map_err(|error| error.to_string())??;
    serde_json::from_str(&reply).map_err(|error| error.to_string())
}

#[cfg(windows)]
fn eval_browser(
    app: &tauri::AppHandle,
    label: &str,
    expression: &str,
) -> Result<serde_json::Value, String> {
    let payload = devtools(
        app,
        label,
        "Runtime.evaluate",
        serde_json::json!({"expression": expression, "returnByValue": true}),
    )?;
    if payload.get("exceptionDetails").is_some() {
        return Err(format!("JavaScript evaluation exception: {payload}"));
    }
    payload
        .pointer("/result/value")
        .cloned()
        .ok_or_else(|| format!("JavaScript result missing: {payload}"))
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
fn verify_geometry(app: &tauri::AppHandle) -> Result<serde_json::Value, String> {
    use tauri::{Manager, PhysicalPosition, PhysicalSize};

    fn wait_for_bounds(app: &tauri::AppHandle) -> Result<(), String> {
        use tauri::Manager;
        let owner = app.get_window("main").ok_or("main window missing")?;
        let overlay = app
            .get_window(overlay::OVERLAY_WINDOW)
            .ok_or("overlay window missing")?;
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while std::time::Instant::now() < deadline {
            // Do not call synchronize here: only the real Windows move/resize
            // events and the coalescing worker are allowed to fix the bounds.
            if owner.inner_position().map_err(|e| e.to_string())?
                == overlay.outer_position().map_err(|e| e.to_string())?
                && owner.inner_size().map_err(|e| e.to_string())?
                    == overlay.inner_size().map_err(|e| e.to_string())?
                && !overlay.is_visible().map_err(|e| e.to_string())?
            {
                return Ok(());
            }
            std::thread::sleep(std::time::Duration::from_millis(30));
        }
        Err(format!(
            "overlay bounds differ from owner: owner {:?}/{:?}, overlay {:?}/{:?}",
            owner.inner_position(),
            owner.inner_size(),
            overlay.outer_position(),
            overlay.inner_size()
        ))
    }

    let main = app.get_window("main").ok_or("main window missing")?;
    wait_for_bounds(app)?;

    main.set_position(PhysicalPosition::new(160, 105))
        .map_err(|e| e.to_string())?;
    main.set_size(PhysicalSize::new(690, 440))
        .map_err(|e| e.to_string())?;
    if main.outer_position().map_err(|e| e.to_string())? != PhysicalPosition::new(160, 105) {
        return Err("owner did not apply requested physical move".into());
    }
    wait_for_bounds(app)?;

    // Rapid successive move/resize notifications must settle on the latest
    // client rectangle. A previous queued frame may not overwrite it.
    for step in 0..24u32 {
        main.set_position(PhysicalPosition::new(
            160 + step as i32 * 3,
            105 + step as i32 * 2,
        ))
        .map_err(|e| e.to_string())?;
        main.set_size(PhysicalSize::new(690 + step * 3, 440 + step * 2))
            .map_err(|e| e.to_string())?;
    }
    wait_for_bounds(app)?;
    if main.outer_position().map_err(|e| e.to_string())? != PhysicalPosition::new(229, 151)
        || main.inner_size().map_err(|e| e.to_string())? != PhysicalSize::new(759, 486)
    {
        return Err("burst of move/resize updates did not settle on latest bounds".into());
    }

    main.maximize().map_err(|e| e.to_string())?;
    if !main.is_maximized().map_err(|e| e.to_string())? {
        return Err("owner did not maximize".into());
    }
    wait_for_bounds(app)?;
    main.unmaximize().map_err(|e| e.to_string())?;
    if main.is_maximized().map_err(|e| e.to_string())? {
        return Err("owner did not restore from maximized".into());
    }
    wait_for_bounds(app)?;

    main.set_fullscreen(true).map_err(|e| e.to_string())?;
    if !main.is_fullscreen().map_err(|e| e.to_string())? {
        return Err("owner did not enter fullscreen".into());
    }
    wait_for_bounds(app)?;
    main.set_fullscreen(false).map_err(|e| e.to_string())?;
    if main.is_fullscreen().map_err(|e| e.to_string())? {
        return Err("owner did not exit fullscreen".into());
    }
    wait_for_bounds(app)?;

    main.minimize().map_err(|e| e.to_string())?;
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    while !main.is_minimized().map_err(|e| e.to_string())? {
        if std::time::Instant::now() >= deadline {
            return Err("owner never entered minimized state".into());
        }
        std::thread::sleep(std::time::Duration::from_millis(30));
    }
    if overlay::geometry::synchronize(app)?.is_some() {
        return Err("geometry should suspend when owner is minimized".into());
    }
    main.unminimize().map_err(|e| e.to_string())?;
    wait_for_bounds(app)?;

    main.hide().map_err(|e| e.to_string())?;
    overlay::geometry::request(app);
    if overlay::geometry::synchronize(app)?.is_some() {
        return Err("geometry should suspend while owner is hidden in tray".into());
    }
    main.show().map_err(|e| e.to_string())?;
    overlay::geometry::request(app);
    wait_for_bounds(app)?;

    let monitors = main.available_monitors().map_err(|e| e.to_string())?;
    let mut visited = 0usize;
    let mut dpi = Vec::new();
    for monitor in &monitors {
        main.set_position(PhysicalPosition::new(
            monitor.position().x.saturating_add(100),
            monitor.position().y.saturating_add(100),
        ))
        .map_err(|e| e.to_string())?;
        wait_for_bounds(app)?;
        visited += 1;
        dpi.push(main.scale_factor().map_err(|e| e.to_string())?);
    }
    if monitors.is_empty() {
        return Err("no Windows display monitors were enumerated".into());
    }
    Ok(serde_json::json!({
        "geometry": true, "move": true, "resize": true, "burst_coalesced": true,
        "maximize": true, "fullscreen": true,
        "minimize_restore": true, "tray_hide_restore": true,
        "monitors_visited": visited, "scale_factors": dpi
    }))
}

#[cfg(windows)]
fn verify_input(app: &tauri::AppHandle) -> Result<serde_json::Value, String> {
    use overlay::input::{InputMode, InputRect};
    use tauri::{window::WindowBuilder, Manager, PhysicalPosition, PhysicalSize};

    let owner = app.get_window("main").ok_or("main window missing")?;
    let overlay_window = app
        .get_window(overlay::OVERLAY_WINDOW)
        .ok_or("overlay window missing")?;
    owner
        .set_position(PhysicalPosition::new(250, 150))
        .map_err(|e| e.to_string())?;
    owner
        .set_size(PhysicalSize::new(620, 480))
        .map_err(|e| e.to_string())?;
    overlay::geometry::synchronize(app)?;

    let owner_hwnd = owner.hwnd().map_err(|e| e.to_string())?.0;
    let overlay_hwnd = overlay_window.hwnd().map_err(|e| e.to_string())?.0;
    let origin = overlay_window.outer_position().map_err(|e| e.to_string())?;

    fn hit(point: WinPoint) -> *mut std::ffi::c_void {
        unsafe { GetAncestor(WindowFromPoint(point), 2) }
    }
    let inside = WinPoint {
        x: origin.x + 100,
        y: origin.y + 100,
    };
    let outside = WinPoint {
        x: origin.x + 380,
        y: origin.y + 320,
    };
    let previous_foreground = unsafe { GetForegroundWindow() };
    // Another native window with foreground keyboard focus models a user
    // working elsewhere while a background approval arrives. Keep it outside
    // the overlay rectangle so WindowFromPoint remains deterministic.
    let witness = WindowBuilder::new(app, "overlay-focus-witness")
        .title("Overlay focus witness")
        .position(20.0, 20.0)
        .inner_size(120.0, 90.0)
        .build()
        .map_err(|e| e.to_string())?;
    // Keep the isolated Desktop owner above unrelated applications while the
    // witness alone has keyboard focus; otherwise another app may occlude
    // WindowFromPoint and invalidate the overlay-region geometry probe.
    if unsafe { SetWindowPos(owner_hwnd, std::ptr::null_mut(), 0, 0, 0, 0, 0x0013) } == 0 {
        return Err("failed to bring smoke owner in front without focus".into());
    }
    owner.set_focus().map_err(|e| e.to_string())?;
    std::thread::sleep(std::time::Duration::from_millis(60));
    witness.set_focus().map_err(|e| e.to_string())?;
    std::thread::sleep(std::time::Duration::from_millis(100));
    let witness_hwnd = witness.hwnd().map_err(|e| e.to_string())?.0;
    if unsafe { GetForegroundWindow() } != witness_hwnd {
        return Err("witness window failed to become foreground".into());
    }
    overlay::input::set_mode(
        app,
        InputMode::Regions(vec![InputRect {
            x: 60,
            y: 60,
            width: 180,
            height: 150,
        }]),
    )?;
    // Paint a test-only accessible native WebView panel so that Windows
    // per-pixel transparency does not turn the entire overlay hit-transparent.
    if let Some(webview) = app.get_webview(overlay::OVERLAY_WEBVIEW) {
        let _ = webview.eval(
            "document.body.innerHTML = '<button aria-label=\"Overlay test action\" style=\"position:absolute;left:65px;top:65px;width:160px;height:125px;background:#f50\">Overlay test</button>';"
        );
    }
    let before_activation = unsafe { GetForegroundWindow() };
    let keyboard_activated = overlay::input::activate(app)?;
    std::thread::sleep(std::time::Duration::from_millis(250));
    let after_activation = unsafe { GetForegroundWindow() };
    let window_hit = hit(inside) == overlay_hwnd;
    let pass_hit = hit(outside) == owner_hwnd;
    let underlying = unsafe { WindowFromPoint(outside) };
    let underlying_is_child =
        underlying != owner_hwnd && unsafe { GetAncestor(underlying, 2) } == owner_hwnd;
    let _focus_active = overlay::input::focused_window_belongs_to_overlay(app);
    let background_focus_preserved = !keyboard_activated
        && before_activation == witness_hwnd
        && after_activation == witness_hwnd;

    let combined = overlay::input::combine_layers(&[
        InputMode::Regions(vec![InputRect {
            x: 60,
            y: 60,
            width: 180,
            height: 150,
        }]),
        InputMode::Regions(vec![InputRect {
            x: 330,
            y: 275,
            width: 110,
            height: 90,
        }]),
    ])?;
    overlay::input::set_mode(app, combined)?;
    std::thread::sleep(std::time::Duration::from_millis(60));
    let gap = WinPoint {
        x: origin.x + 290,
        y: origin.y + 230,
    };
    let nested_regions =
        hit(inside) == overlay_hwnd && hit(outside) == overlay_hwnd && hit(gap) == owner_hwnd;

    overlay::input::set_mode(app, InputMode::Modal)?;
    std::thread::sleep(std::time::Duration::from_millis(60));
    let modal_blocks = hit(inside) == overlay_hwnd && hit(outside) == overlay_hwnd;

    overlay::input::set_mode(app, InputMode::Passthrough)?;
    std::thread::sleep(std::time::Duration::from_millis(60));
    let all_pass = hit(inside) == owner_hwnd && hit(outside) == owner_hwnd;

    overlay::input::deactivate(app)?;
    std::thread::sleep(std::time::Duration::from_millis(60));
    let after_deactivation = unsafe { GetForegroundWindow() };
    let background_exit_preserved = after_deactivation == witness_hwnd;

    // Explicitly activate the isolated smoke window to model a real user
    // opening a dialog from the foreground Desktop. This is test-only.
    let foreground_deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    while unsafe { GetForegroundWindow() } != owner_hwnd {
        owner.set_focus().map_err(|e| e.to_string())?;
        unsafe {
            SetForegroundWindow(owner_hwnd);
        }
        if std::time::Instant::now() > foreground_deadline {
            return Err(
                "isolated native window did not acquire foreground before keyboard test".into(),
            );
        }
        std::thread::sleep(std::time::Duration::from_millis(60));
    }
    std::thread::sleep(std::time::Duration::from_millis(80));
    if let Some(child) = app.get_webview("smoke-shell") {
        child.set_focus().map_err(|e| e.to_string())?;
    }
    std::thread::sleep(std::time::Duration::from_millis(200));
    let _ = eval_browser(
        app,
        "smoke-shell",
        "document.body.innerHTML = '<input id=\"native-focus-target\" aria-label=\"Shell focus test\" autofocus>';document.getElementById('native-focus-target').focus();true",
    )?;
    let can_test_foreground = unsafe { GetForegroundWindow() } == owner_hwnd;
    let shell_focus_before =
        eval_browser(app, "smoke-shell", "document.hasFocus()")? == serde_json::Value::Bool(true);
    let invalid_source_rejected =
        overlay::input::capture_with_target(app, Some(overlay::OVERLAY_WEBVIEW)).is_err()
            && overlay::input::capture_with_target(app, Some("unknown-webview")).is_err();
    overlay::input::capture_with_target(app, Some("smoke-shell"))?;
    overlay::input::set_mode(app, InputMode::Modal)?;
    let (focus_taken, focus_restored, native_child_restored, browser_keys, accessible) =
        if can_test_foreground {
            let captured = overlay::input::activate(app)?;
            std::thread::sleep(std::time::Duration::from_millis(80));
            let taken = captured && overlay::input::focused_window_belongs_to_overlay(app);
            let _ = eval_browser(
            app,
            overlay::OVERLAY_WEBVIEW,
            "document.body.innerHTML = '<button id=\"overlay-action\" aria-label=\"Overlay test action\">Review</button><input id=\"overlay-ime\" aria-label=\"Overlay text field\">'; window.__overlayLastKey=''; window.addEventListener('keydown', event => {window.__overlayLastKey=event.key;}); document.getElementById('overlay-action').focus(); true",
        )?;
            let ax = devtools(
                app,
                overlay::OVERLAY_WEBVIEW,
                "Accessibility.getFullAXTree",
                serde_json::json!({}),
            )?;
            let has_accessible_button = ax
                .get("nodes")
                .and_then(serde_json::Value::as_array)
                .is_some_and(|nodes| {
                    nodes.iter().any(|node| {
                        node.pointer("/role/value")
                            .and_then(serde_json::Value::as_str)
                            == Some("button")
                            && node
                                .pointer("/name/value")
                                .and_then(serde_json::Value::as_str)
                                == Some("Overlay test action")
                    })
                });
            devtools(
                app,
                overlay::OVERLAY_WEBVIEW,
                "Input.dispatchKeyEvent",
                serde_json::json!({
                    "type":"keyDown", "key":"Tab", "code":"Tab", "windowsVirtualKeyCode":9
                }),
            )?;
            devtools(
                app,
                overlay::OVERLAY_WEBVIEW,
                "Input.dispatchKeyEvent",
                serde_json::json!({
                    "type":"keyUp", "key":"Tab", "code":"Tab", "windowsVirtualKeyCode":9
                }),
            )?;
            let tab_moved = eval_browser(
                app,
                overlay::OVERLAY_WEBVIEW,
                "document.activeElement.id === 'overlay-ime'",
            )? == serde_json::Value::Bool(true);
            devtools(
                app,
                overlay::OVERLAY_WEBVIEW,
                "Input.dispatchKeyEvent",
                serde_json::json!({
                    "type":"keyDown", "key":"Escape", "code":"Escape", "windowsVirtualKeyCode":27
                }),
            )?;
            devtools(
                app,
                overlay::OVERLAY_WEBVIEW,
                "Input.dispatchKeyEvent",
                serde_json::json!({
                    "type":"keyUp", "key":"Escape", "code":"Escape", "windowsVirtualKeyCode":27
                }),
            )?;
            let key_received = eval_browser(
                app,
                overlay::OVERLAY_WEBVIEW,
                "window.__overlayLastKey === 'Escape'",
            )? == serde_json::Value::Bool(true);
            let _ = eval_browser(
                app,
                overlay::OVERLAY_WEBVIEW,
                "document.getElementById('overlay-ime').focus();true",
            )?;
            devtools(
                app,
                overlay::OVERLAY_WEBVIEW,
                "Input.insertText",
                serde_json::json!({"text":"Tiếng Việt"}),
            )?;
            let text_received = eval_browser(
                app,
                overlay::OVERLAY_WEBVIEW,
                "document.getElementById('overlay-ime').value === 'Tiếng Việt'",
            )? == serde_json::Value::Bool(true);
            overlay::input::deactivate(app)?;
            let browser_focus = eval_browser(app, "smoke-shell", "document.hasFocus()")?
                == serde_json::Value::Bool(true);
            (
                taken,
                unsafe { GetForegroundWindow() } == owner_hwnd,
                browser_focus && shell_focus_before,
                tab_moved && key_received && text_received,
                has_accessible_button,
            )
        } else {
            (false, false, false, false, false)
        };
    if !previous_foreground.is_null() && previous_foreground != owner_hwnd {
        unsafe {
            SetForegroundWindow(previous_foreground);
        }
    }
    let _ = witness.destroy();

    if !window_hit
        || !pass_hit
        || !modal_blocks
        || !all_pass
        || !nested_regions
        || !background_focus_preserved
        || !background_exit_preserved
        || !focus_taken
        || !focus_restored
        || !underlying_is_child
        || !native_child_restored
        || !browser_keys
        || !accessible
        || !invalid_source_rejected
    {
        return Err(format!(
            "native hit test/focus failure: interactive={window_hit}, passthrough={pass_hit}, nested_regions={nested_regions}, modal={modal_blocks}, all_pass={all_pass}, background_preserved={background_focus_preserved}, bg_exit={background_exit_preserved}, keyboard_taken={focus_taken}, focus_restored={focus_restored}, child_hit={underlying_is_child}, shell_before={shell_focus_before}, child_restored={native_child_restored}, keyboard_and_text={browser_keys}, accessible={accessible}, test_foreground={can_test_foreground}; previous={previous_foreground:p} before={before_activation:p} after={after_activation:p} after_deactivate={after_deactivation:p}; handles owner={owner_hwnd:p} overlay={overlay_hwnd:p} inside={:p} outside={:p}",
            hit(inside), hit(outside)
        ));
    }
    Ok(serde_json::json!({
        "interactive_region": true, "outside_clickthrough": true,
        "modal": true, "passthrough": true, "nested_regions": nested_regions,
        "background_focus_preserved": background_focus_preserved,
        "background_exit_preserved": background_exit_preserved,
        "focus_active": focus_taken, "focus_restored": focus_restored,
        "underlying_child": underlying_is_child,
        "child_focus_captured": shell_focus_before,
        "child_focus_restored": native_child_restored,
        "keyboard_and_text": browser_keys,
        "accessible_button": accessible,
        "invalid_source_rejected": invalid_source_rejected
    }))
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
    let geometry = verify_geometry(app)?;
    let input = verify_input(app)?;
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
        "owned": owned, "geometry_test": geometry, "input_test": input
    }))
}

#[cfg(windows)]
fn main() {
    use std::time::Duration;
    use tauri::{
        window::WindowBuilder, LogicalPosition, LogicalSize, Manager, WebviewBuilder, WebviewUrl,
    };

    let _ = std::fs::remove_file(result_path());
    let run = tauri::Builder::default()
        .setup(|app| {
            let main = WindowBuilder::new(app, "main")
                .title("CodeMCP native overlay smoke")
                .inner_size(400.0, 260.0)
                .build()?;
            let child_profile = app
                .path()
                .app_local_data_dir()?
                .join("webviews")
                .join("native-overlay-smoke-shell");
            main.add_child(
                WebviewBuilder::new("smoke-shell", WebviewUrl::App("overlay.html".into()))
                    .data_directory(child_profile)
                    .auto_resize()
                    .focused(true),
                LogicalPosition::new(0.0, 0.0),
                LogicalSize::new(400.0, 260.0),
            )?;
            let handle = app.handle().clone();
            let sync_app = handle.clone();
            main.on_window_event(move |event| {
                overlay::geometry::main_window_event(&sync_app, event)
            });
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
