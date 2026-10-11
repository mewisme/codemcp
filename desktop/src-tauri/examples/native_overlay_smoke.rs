//! Isolated, Windows-native WRY overlay lifecycle verification.
//! Run: cargo run --example native_overlay_smoke --features custom-protocol
//! Writes a machine-readable result without starting CodeMCP's runtime or agents.

#[cfg(windows)]
#[path = "../src/native/overlay.rs"]
mod overlay;

#[cfg(windows)]
#[allow(dead_code, unused_imports)]
#[path = "../src/protocol/mod.rs"]
mod protocol;

#[cfg(windows)]
#[allow(dead_code, unused_imports)]
#[path = "../src/native/websurface.rs"]
mod websurface;

#[cfg(windows)]
fn verify_surface_bounds(app: &tauri::AppHandle) -> Result<serde_json::Value, String> {
    use tauri::{Manager, Position, Rect, Size};
    use websurface::{NativeWebSurfaceAdapter, SurfaceBounds, TauriChildWebviewAdapter};

    let owner = app.get_window("main").ok_or("smoke owner is unavailable")?;
    let root = app
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?
        .join("webviews")
        .join("native-surface-geometry-smoke");
    let adapter = std::sync::Arc::new(TauriChildWebviewAdapter::new(
        app.clone(),
        owner.clone(),
        root,
    ));
    let label = "surface_9999999999999999";
    adapter.create(label, true).map_err(|e| e.to_string())?;
    let verified = (|| -> Result<serde_json::Value, String> {
        let expected = SurfaceBounds {
            x: 24.0,
            y: 36.0,
            width: 300.0,
            height: 180.0,
        };
        adapter
            .set_bounds(label, expected)
            .map_err(|e| e.to_string())?;
        // A parked controller must not be moved onscreen by a watchdog.
        if adapter
            .reconcile_bounds(label, expected)
            .map_err(|e| e.to_string())?
        {
            return Err("reconcile unparked an inactive native surface".into());
        }
        // A late show received while Connections (or any other route) owns
        // the shell must not expose an offscreen managed browser.
        adapter
            .set_visible(label, true)
            .map_err(|e| e.to_string())?;
        let inactive = app.get_webview(label).ok_or("smoke native child missing")?;
        let scale = owner.scale_factor().map_err(|e| e.to_string())?;
        if inactive
            .bounds()
            .map_err(|e| e.to_string())?
            .position
            .to_physical::<i32>(scale)
            .x
            >= 0
        {
            return Err("inactive Desktop route exposed a native WebView2".into());
        }
        adapter.set_route_active(true).map_err(|e| e.to_string())?;
        adapter
            .set_visible(label, true)
            .map_err(|e| e.to_string())?;
        let child = app
            .get_webview(label)
            .ok_or("smoke WebView2 child missing")?;
        let scale = owner.scale_factor().map_err(|e| e.to_string())?;
        let matches = |a: Rect| -> bool {
            let p = a.position.to_physical::<i32>(scale);
            let s = a.size.to_physical::<u32>(scale);
            (p.x - 24).abs() <= 2
                && (p.y - 36).abs() <= 2
                && (i64::from(s.width) - 300).abs() <= 2
                && (i64::from(s.height) - 180).abs() <= 2
        };
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while !matches(child.bounds().map_err(|e| e.to_string())?) {
            if std::time::Instant::now() >= deadline {
                return Err("surface initial native bounds did not converge".into());
            }
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
        let stale = Rect {
            position: Position::Logical(tauri::LogicalPosition::new(24.0, 36.0)),
            size: Size::Logical(tauri::LogicalSize::new(95.0, 75.0)),
        };
        child.set_bounds(stale).map_err(|e| e.to_string())?;
        if !adapter
            .reconcile_bounds(label, expected)
            .map_err(|e| e.to_string())?
        {
            return Err("native bounds mismatch was not repaired".into());
        }
        if !matches(child.bounds().map_err(|e| e.to_string())?) {
            return Err("native bounds still differ after reconciliation".into());
        }
        if adapter
            .reconcile_bounds(label, expected)
            .map_err(|e| e.to_string())?
        {
            return Err("matching native bounds caused redundant resize".into());
        }
        adapter
            .set_visible(label, false)
            .map_err(|e| e.to_string())?;
        if adapter
            .reconcile_bounds(label, expected)
            .map_err(|e| e.to_string())?
        {
            return Err("background native surface was accidentally unparked".into());
        }
        let parked = child.bounds().map_err(|e| e.to_string())?;
        if parked.position.to_physical::<i32>(scale).x >= 0 {
            return Err("parked native WebView2 left the offscreen region".into());
        }
        adapter
            .set_visible(label, true)
            .map_err(|e| e.to_string())?;
        adapter.set_route_active(false).map_err(|e| e.to_string())?;
        if child
            .bounds()
            .map_err(|e| e.to_string())?
            .position
            .to_physical::<i32>(scale)
            .x
            >= 0
        {
            return Err("route changed away from OpenAI but WebView2 remained in view".into());
        }
        // A delayed stale show must still be rejected by native route state.
        adapter
            .set_visible(label, true)
            .map_err(|e| e.to_string())?;
        if child
            .bounds()
            .map_err(|e| e.to_string())?
            .position
            .to_physical::<i32>(scale)
            .x
            >= 0
        {
            return Err("late WebView2 show crossed native route boundary".into());
        }
        // Concurrent route and size requests previously held the presentation
        // mutex while waiting on Tauri's UI thread. Exercise both directions
        // and verify the final owner route still parks the child.
        let (sender, receiver) = std::sync::mpsc::channel::<Result<(), String>>();
        for worker in 0..2 {
            let adapter = adapter.clone();
            let sender = sender.clone();
            std::thread::spawn(move || {
                let result = (|| -> Result<(), String> {
                    for index in 0..40 {
                        if worker == 0 {
                            adapter
                                .set_route_active(index % 2 == 0)
                                .map_err(|e| e.to_string())?;
                        } else {
                            adapter
                                .set_bounds(
                                    label,
                                    SurfaceBounds {
                                        x: 24.0,
                                        y: 36.0,
                                        width: 300.0 + f64::from(index),
                                        height: 180.0,
                                    },
                                )
                                .map_err(|e| e.to_string())?;
                            adapter
                                .set_visible(label, true)
                                .map_err(|e| e.to_string())?;
                        }
                    }
                    Ok(())
                })();
                let _ = sender.send(result);
            });
        }
        drop(sender);
        for _ in 0..2 {
            receiver
                .recv_timeout(std::time::Duration::from_secs(10))
                .map_err(|_| "native WebView route/size workers stalled")??;
        }
        adapter.set_route_active(false).map_err(|e| e.to_string())?;
        let park_deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while child
            .bounds()
            .map_err(|e| e.to_string())?
            .position
            .to_physical::<i32>(scale)
            .x
            >= 0
        {
            if std::time::Instant::now() > park_deadline {
                return Err(
                    "concurrent native WebView updates defeated the final route gate".into(),
                );
            }
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
        Ok(serde_json::json!({
            "native_readback": true,
            "mismatch_repaired": true,
            "unchanged_skipped": true,
            "background_stays_parked": true
            ,"route_fenced": true, "concurrent_route_bounds":true
        }))
    })();
    let _ = adapter.close(label);
    verified
}

/// Reproduce the previous cross-thread wait graph under load: geometry reads
/// were protected by bounds_lock and input region updates by apply_lock, both
/// of which could block while Tauri dispatched a synchronous UI-thread call.
#[cfg(windows)]
fn verify_deadlock_stress(app: &tauri::AppHandle) -> Result<serde_json::Value, String> {
    use std::{sync::mpsc, time::Duration};
    use tauri::Manager;

    let (sender, receiver) = mpsc::channel::<Result<(), String>>();
    for worker in 0..4 {
        let handle = app.clone();
        let sender = sender.clone();
        std::thread::spawn(move || {
            let result = (|| -> Result<(), String> {
                for index in 0..32 {
                    match worker {
                        0 => overlay::geometry::request(&handle),
                        1 => {
                            overlay::input::set_mode(
                                &handle,
                                if index % 2 == 0 {
                                    overlay::input::InputMode::Regions(vec![
                                        overlay::input::InputRect {
                                            x: 15,
                                            y: 18,
                                            width: 120,
                                            height: 40,
                                        },
                                    ])
                                } else {
                                    overlay::input::InputMode::Passthrough
                                },
                            )?;
                        }
                        2 => {
                            overlay::input::refresh(&handle)?;
                        }
                        _ => {
                            // Deliberately exercise a background Tauri
                            // geometry call concurrently with native masks.
                            let _ = overlay::geometry::synchronize(&handle)?;
                        }
                    }
                    if index % 4 == 0 {
                        std::thread::yield_now();
                    }
                }
                Ok(())
            })();
            let _ = sender.send(result);
        });
    }
    drop(sender);
    for _ in 0..4 {
        receiver
            .recv_timeout(Duration::from_secs(10))
            .map_err(|_| {
                "native overlay geometry/input workers stalled (possible UI deadlock)"
            })??;
    }
    let (heart, heartbeat) = mpsc::sync_channel(1);
    app.run_on_main_thread(move || {
        let _ = heart.send(());
    })
    .map_err(|error| error.to_string())?;
    heartbeat
        .recv_timeout(Duration::from_secs(5))
        .map_err(|_| "Tauri UI thread failed heartbeat after overlay stress")?;
    overlay::input::set_mode(app, overlay::input::InputMode::Passthrough)?;
    Ok(serde_json::json!({ "workers": 4, "iterations_each": 32, "ui_heartbeat": true }))
}

#[cfg(windows)]
#[link(name = "user32")]
unsafe extern "system" {
    fn GetWindow(hwnd: *mut std::ffi::c_void, command: u32) -> *mut std::ffi::c_void;
    fn WindowFromPoint(point: WinPoint) -> *mut std::ffi::c_void;
    fn GetAncestor(hwnd: *mut std::ffi::c_void, flags: u32) -> *mut std::ffi::c_void;
    fn GetForegroundWindow() -> *mut std::ffi::c_void;
    fn IsWindowVisible(hwnd: *mut std::ffi::c_void) -> i32;
    fn ShowWindow(hwnd: *mut std::ffi::c_void, command: i32) -> i32;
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
    // This smoke test intentionally replaces the overlay document's body
    // to probe native hit regions. Wait for the real bundled React entrypoint
    // to install its receiver first; otherwise an early body rewrite removes
    // the React root before its module has even finished loading.
    let bootstrap_deadline = std::time::Instant::now() + std::time::Duration::from_secs(8);
    while eval_browser(
        app,
        overlay::OVERLAY_WEBVIEW,
        "typeof window.__codemcpOverlayReceive === 'function'",
    )? != serde_json::Value::Bool(true)
    {
        if std::time::Instant::now() > bootstrap_deadline {
            return Err("native overlay React bootstrap did not finish before hit testing".into());
        }
        std::thread::sleep(std::time::Duration::from_millis(40));
    }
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
    if let Some(child) = app.get_webview("shell") {
        child.set_focus().map_err(|e| e.to_string())?;
    }
    std::thread::sleep(std::time::Duration::from_millis(200));
    let _ = eval_browser(
        app,
        "shell",
        "document.body.innerHTML = '<input id=\"native-focus-target\" aria-label=\"Shell focus test\" autofocus>';document.getElementById('native-focus-target').focus();true",
    )?;
    // WebView2's child focus transition is asynchronous and a competing
    // foreground notification may arrive after the first owner check.
    let focus_deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
    let (can_test_foreground, shell_focus_before) = loop {
        let active = unsafe { GetForegroundWindow() } == owner_hwnd;
        let shell_focus =
            eval_browser(app, "shell", "document.hasFocus()")? == serde_json::Value::Bool(true);
        if active && shell_focus || std::time::Instant::now() > focus_deadline {
            break (active, shell_focus);
        }
        owner.set_focus().map_err(|e| e.to_string())?;
        unsafe {
            SetForegroundWindow(owner_hwnd);
        }
        if let Some(child) = app.get_webview("shell") {
            child.set_focus().map_err(|e| e.to_string())?;
        }
        std::thread::sleep(std::time::Duration::from_millis(45));
    };
    let invalid_source_rejected =
        overlay::input::capture_with_target(app, Some(overlay::OVERLAY_WEBVIEW)).is_err()
            && overlay::input::capture_with_target(app, Some("unknown-webview")).is_err();
    overlay::input::capture_with_target(app, Some("shell"))?;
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
            let browser_focus =
                eval_browser(app, "shell", "document.hasFocus()")? == serde_json::Value::Bool(true);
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
fn verify_react_bridge(app: &tauri::AppHandle) -> Result<serde_json::Value, String> {
    use std::sync::mpsc;
    use std::time::{Duration, Instant};
    use tauri::{Listener, Manager};
    use websurface::NativeWebSurfaceAdapter;
    let shell = app
        .get_webview("shell")
        .ok_or("trusted smoke shell missing")?;
    let owner = app.get_window("main").ok_or("smoke owner window missing")?;
    let owner_hwnd = owner.hwnd().map_err(|e| e.to_string())?.0;
    // The preceding focus test intentionally restores a different app.
    // Native hit-testing requires the isolated smoke window to be uncovered.
    let foreground_deadline = Instant::now() + Duration::from_secs(3);
    while unsafe { GetForegroundWindow() } != owner_hwnd {
        owner.set_focus().map_err(|e| e.to_string())?;
        unsafe {
            SetForegroundWindow(owner_hwnd);
        }
        if Instant::now() > foreground_deadline {
            return Err("could not bring isolated smoke window to foreground".into());
        }
        std::thread::sleep(Duration::from_millis(55));
    }
    let overlay_webview = app
        .get_webview(overlay::OVERLAY_WEBVIEW)
        .ok_or("native overlay WebView missing")?;

    // The separate Vite entry must actually load and initialize its React
    // renderer from packaged assets, not merely exist in the dist directory.
    let deadline = Instant::now() + Duration::from_secs(8);
    while eval_browser(
        app,
        overlay::OVERLAY_WEBVIEW,
        "typeof window.__codemcpOverlayReceive === 'function'",
    )? != serde_json::Value::Bool(true)
    {
        if Instant::now() > deadline {
            return Err(format!(
                "React overlay never initialized: {}",
                eval_browser(app, overlay::OVERLAY_WEBVIEW,
                    "({url:location.href,html:document.body.innerHTML.slice(0,500),tauri:typeof window.__TAURI_INTERNALS__})")?
            ));
        }
        std::thread::sleep(Duration::from_millis(40));
    }
    let (ready_sender, ready_receiver) = mpsc::sync_channel::<String>(1);
    let ready_listener = app.listen_any("codemcp:native-overlay:ready", move |event| {
        let _ = ready_sender.try_send(event.payload().to_owned());
    });
    let _ = eval_browser(
        app,
        overlay::OVERLAY_WEBVIEW,
        "(()=>{window.__overlayReadySmoke='pending';window.__TAURI_INTERNALS__?.invoke('desktop_overlay_host_ready').then(()=>{window.__overlayReadySmoke='ok'}).catch(error=>{window.__overlayReadySmoke=String(error)});return true})()",
    )?;
    ready_receiver
        .recv_timeout(Duration::from_secs(3))
        .map_err(|_| "React overlay did not emit ready through trusted Tauri IPC")?;
    app.unlisten(ready_listener);
    if eval_browser(app, overlay::OVERLAY_WEBVIEW, "window.__overlayReadySmoke")?
        != serde_json::Value::String("ok".into())
    {
        return Err("React overlay ready command was rejected".into());
    }
    let (sender, receiver) = mpsc::sync_channel::<String>(2);
    let listener = app.listen_any("codemcp:native-overlay:action", move |event| {
        let _ = sender.try_send(event.payload().to_owned());
    });
    let (rendered_sender, rendered_receiver) = mpsc::sync_channel::<String>(2);
    let rendered_listener = app.listen_any("codemcp:native-overlay:rendered", move |event| {
        let _ = rendered_sender.try_send(event.payload().to_owned());
    });
    let frame: overlay::bridge::Frame = serde_json::from_value(serde_json::json!({
        "session": "smoke-react",
        "revision": 14,
        "theme": {
            "scheme": "dark", "mode": "canvas",
            "surfaceTransparency": 24, "surfaceBlur": 50, "reducedMotion": true
        },
        "surfaces": [{
            "id": "confirmation", "kind": "dialog",
            "title": "Native React bridge smoke",
            "description": "A local presentation test",
            "dismissible": true,
            "review": {
                "requestId": "req-smoke",
                "tool": "config_set",
                "workspace": "ws-smoke",
                "source": "tunnel",
                "expiresAt": "0001-01-01T00:00:00Z"
            },
            "options": [{"id":"accept", "label":"Accept test"}]
        }]
    }))
    .map_err(|e| e.to_string())?;
    let wrong_source_denied = overlay::bridge::desktop_overlay_host_present_sync(
        app.clone(),
        overlay_webview.clone(),
        frame.clone(),
    )
    .is_err();
    if !wrong_source_denied {
        return Err("overlay WebView invoked shell-only present command".into());
    }
    overlay::bridge::desktop_overlay_host_present_sync(app.clone(), shell.clone(), frame)?;
    let ack = rendered_receiver
        .recv_timeout(Duration::from_secs(4))
        .map_err(|_| "React portal never confirmed its visible native presentation")?;
    let ack: serde_json::Value = serde_json::from_str(&ack).map_err(|e| e.to_string())?;
    if ack["session"] != "smoke-react"
        || ack["revision"] != 14
        || ack["surfaceIds"][0] != "confirmation"
    {
        return Err(format!(
            "incorrect React native render acknowledgment: {ack}"
        ));
    }
    app.unlisten(rendered_listener);
    let deadline = Instant::now() + Duration::from_secs(8);
    let (rendered, theme) = loop {
        let visible = eval_browser(
            app,
            overlay::OVERLAY_WEBVIEW,
            "Boolean(document.querySelector('[data-slot=dialog-content]')?.textContent?.includes('Native React bridge smoke'))",
        )? == serde_json::Value::Bool(true);
        if visible {
            let theme = eval_browser(app, overlay::OVERLAY_WEBVIEW,
                "({dark:document.documentElement.classList.contains('dark'),canvas:document.body.hasAttribute('data-desktop-canvas-shell'),reduced:document.documentElement.classList.contains('native-overlay-reduced-motion')})")?;
            break (true, theme);
        }
        if Instant::now() > deadline {
            return Err(format!(
                "React dialog failed to render: {}",
                eval_browser(
                    app,
                    overlay::OVERLAY_WEBVIEW,
                    "({body:document.body.innerHTML.slice(0,600),url:location.href})"
                )?
            ));
        }
        std::thread::sleep(Duration::from_millis(60));
    };
    if theme["dark"] != true || theme["canvas"] != true || theme["reduced"] != true {
        return Err(format!("React overlay theme mismatch: {theme}"));
    }
    let approval_review = eval_browser(
        app,
        overlay::OVERLAY_WEBVIEW,
        "Boolean(document.querySelector('[role=timer]')?.textContent?.includes('No deadline') && (document.body.textContent.includes('Arguments are hidden here for security') || document.body.textContent.includes('Tool arguments can contain credentials')))",
    )? == serde_json::Value::Bool(true);
    if !approval_review {
        return Err("Native approval review did not expose its safe context and expiry".into());
    }
    let bounds = eval_browser(
        app,
        overlay::OVERLAY_WEBVIEW,
        "(()=>{const r=document.querySelector('[data-slot=dialog-footer] button').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()",
    )?;
    let (x, y) = (
        bounds["x"].as_f64().ok_or("missing button x")?,
        bounds["y"].as_f64().ok_or("missing button y")?,
    );
    for event in ["mousePressed", "mouseReleased"] {
        devtools(
            app,
            overlay::OVERLAY_WEBVIEW,
            "Input.dispatchMouseEvent",
            serde_json::json!({
                "type": event, "x":x, "y":y, "button":"left", "buttons":if event=="mousePressed" {1} else {0},
                "clickCount":1
            }),
        )?;
    }
    let action = receiver
        .recv_timeout(Duration::from_secs(5))
        .map_err(|_| "React overlay button did not dispatch action to Desktop shell")?;
    let action_json: serde_json::Value =
        serde_json::from_str(&action).map_err(|e| e.to_string())?;
    let rejected_action: overlay::bridge::Action =
        serde_json::from_value(action_json.clone()).map_err(|e| e.to_string())?;
    if overlay::bridge::desktop_overlay_host_action_sync(
        app.clone(),
        shell.clone(),
        rejected_action,
    )
    .is_ok()
    {
        return Err("shell illegally invoked overlay-origin action command".into());
    }
    if action_json["session"] != "smoke-react"
        || action_json["revision"] != 14
        || action_json["surfaceId"] != "confirmation"
        || action_json["actionId"] != "accept"
    {
        return Err(format!("incorrect React overlay action: {action_json}"));
    }
    app.unlisten(listener);
    overlay::bridge::desktop_overlay_host_dismiss_sync(app.clone(), shell.clone())?;
    let deadline = Instant::now() + Duration::from_secs(3);
    let hidden = loop {
        let hidden = !app
            .get_window(overlay::OVERLAY_WINDOW)
            .ok_or("native overlay window disappeared")?
            .is_visible()
            .map_err(|e| e.to_string())?;
        if hidden || Instant::now() > deadline {
            break hidden;
        }
        std::thread::sleep(Duration::from_millis(30));
    };
    if !hidden {
        let overlay = app
            .get_window(overlay::OVERLAY_WINDOW)
            .ok_or("native overlay window disappeared")?;
        overlay.hide().map_err(|e| e.to_string())?;
        std::thread::sleep(Duration::from_millis(150));
        let manual_hidden = !overlay.is_visible().map_err(|e| e.to_string())?;
        let hwnd = overlay.hwnd().map_err(|e| e.to_string())?.0;
        let visible_before = unsafe { IsWindowVisible(hwnd) } != 0;
        unsafe {
            ShowWindow(hwnd, 0);
        }
        std::thread::sleep(Duration::from_millis(150));
        let visible_after = unsafe { IsWindowVisible(hwnd) } != 0;
        return Err(format!("Native overlay did not hide after bridge dismiss; manual_hidden={manual_hidden}, native_before={visible_before}, native_after={visible_after}"));
    }
    let mut verified = Vec::new();
    for (revision, kind, selector) in [
        (15, "command", "[data-slot=command-input]"),
        (16, "popover", "[data-slot=popover-content]"),
        (17, "menu", "[data-slot=dropdown-menu-content]"),
    ] {
        let frame: overlay::bridge::Frame = serde_json::from_value(serde_json::json!({
            "session":"smoke-react",
            "revision": revision,
            "theme": {
                "scheme":"light", "mode":"standard",
                "surfaceTransparency": 0, "surfaceBlur": 0,
                "reducedMotion": false
            },
            "surfaces": [{
                "id":kind, "kind":kind, "title":"React surface smoke",
                "anchor": if kind == "command" { serde_json::Value::Null } else {
                    serde_json::json!({"x":150,"y":130,"width":40,"height":32})
                },
                "options":[{"id":"test", "label":"Native test item"}]
            }]
        }))
        .map_err(|e| e.to_string())?;
        overlay::bridge::desktop_overlay_host_present_sync(app.clone(), shell.clone(), frame)?;
        let deadline = Instant::now() + Duration::from_secs(3);
        let rendered = loop {
            let present = eval_browser(
                app,
                overlay::OVERLAY_WEBVIEW,
                &format!("Boolean(document.querySelector('{}'))", selector),
            )? == serde_json::Value::Bool(true);
            if present || Instant::now() > deadline {
                break present;
            }
            std::thread::sleep(Duration::from_millis(35));
        };
        if !rendered {
            return Err(format!("React {kind} surface failed to render"));
        }
        let standard = eval_browser(app, overlay::OVERLAY_WEBVIEW,
            "(!document.documentElement.classList.contains('dark') && !document.body.hasAttribute('data-desktop-canvas-shell') && !document.documentElement.classList.contains('native-overlay-reduced-motion'))")?
            == serde_json::Value::Bool(true);
        if !standard {
            return Err(format!(
                "React {kind} failed to switch back to Standard/light"
            ));
        }
        if kind != "command" {
            let native = app
                .get_window(overlay::OVERLAY_WINDOW)
                .ok_or("native overlay unavailable during anchored rendering")?;
            let origin = native.outer_position().map_err(|e| e.to_string())?;
            let rect = eval_browser(app, overlay::OVERLAY_WEBVIEW, &format!(
                "(()=>{{const r=document.querySelector('{}').getBoundingClientRect();return {{x:r.x+r.width/2,y:r.y+r.height/2}}}})()",
                selector
            ))?;
            let point = WinPoint {
                x: origin.x + rect["x"].as_f64().ok_or("missing overlay popup x")? as i32,
                y: origin.y + rect["y"].as_f64().ok_or("missing overlay popup y")? as i32,
            };
            let deadline = Instant::now() + Duration::from_secs(3);
            let interactive = loop {
                let top = unsafe { GetAncestor(WindowFromPoint(point), 2) };
                if top == native.hwnd().map_err(|e| e.to_string())?.0 {
                    break true;
                }
                if Instant::now() > deadline {
                    break false;
                }
                std::thread::sleep(Duration::from_millis(45));
            };
            if !interactive {
                let debug = eval_browser(app, overlay::OVERLAY_WEBVIEW,
                    &format!("(()=>{{const r=document.querySelector('{}').getBoundingClientRect();const d=window.devicePixelRatio;window.__probeRegionResult='pending';window.__TAURI_INTERNALS__?.invoke('desktop_overlay_host_regions',{{session:'smoke-react',revision:{},regions:[{{x:Math.floor(r.left*d),y:Math.floor(r.top*d),width:Math.ceil(r.width*d),height:Math.ceil(r.height*d)}}]}}).then(()=>window.__probeRegionResult='ok').catch(e=>window.__probeRegionResult=String(e));return {{rect:[r.x,r.y,r.width,r.height],dpr:d,ready:typeof window.__codemcpOverlayReceive}}}})()", selector, revision)
                )?;
                std::thread::sleep(Duration::from_millis(180));
                let region_result =
                    eval_browser(app, overlay::OVERLAY_WEBVIEW, "window.__probeRegionResult")?;
                let now = unsafe { GetAncestor(WindowFromPoint(point), 2) };
                return Err(format!("React {kind} was visible but native hit region did not cover it; debug={debug}, region={region_result}, hit={now:p}"));
            }
        }
        verified.push(kind);
        overlay::bridge::desktop_overlay_host_dismiss_sync(app.clone(), shell.clone())?;
    }
    // Sonner notifications must be genuinely native, unlike a high z-index
    // HTML toast in the owner's shell WebView. A passive native toast has
    // interactive hit regions but must not steal the active ChatGPT focus.
    let root = app
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?
        .join("webviews")
        .join("toast-behind-child-smoke");
    let adapter = websurface::TauriChildWebviewAdapter::new(app.clone(), owner.clone(), root);
    let label = "surface_8888888888888888";
    adapter.create(label, true).map_err(|e| e.to_string())?;
    let toast_result = (|| -> Result<(), String> {
        use websurface::{NativeWebSurfaceAdapter, SurfaceBounds};
        adapter.set_route_active(true).map_err(|e| e.to_string())?;
        adapter
            .set_bounds(
                label,
                SurfaceBounds {
                    x: 0.0,
                    y: 0.0,
                    width: 400.0,
                    height: 260.0,
                },
            )
            .map_err(|e| e.to_string())?;
        adapter
            .set_visible(label, true)
            .map_err(|e| e.to_string())?;
        // The owner is the foreground window; showing a passive notification
        // over its child must not activate the separate native overlay.
        owner.set_focus().map_err(|e| e.to_string())?;
        std::thread::sleep(Duration::from_millis(100));
        let before = unsafe { GetForegroundWindow() };
        let toast_frame: overlay::bridge::Frame = serde_json::from_value(serde_json::json!({
            "session":"smoke-react", "revision":18,
            "theme":{"scheme":"dark","mode":"canvas","surfaceTransparency":24,"surfaceBlur":50,"reducedMotion":false},
            "surfaces":[{
                "id":"smoke-toast", "kind":"toast",
                "title":"Native toast above ChatGPT WebView2",
                "description":"Compositor notification test",
                "toastLevel":"info",
                "dismissible":true,
                "options":[{"id":"action","label":"Inspect"}]
            }]
        })).map_err(|e| e.to_string())?;
        let (sender, receiver) = mpsc::sync_channel::<String>(2);
        let listener = app.listen_any("codemcp:native-overlay:action", move |event| {
            let _ = sender.try_send(event.payload().to_owned());
        });
        overlay::bridge::desktop_overlay_host_present_sync(
            app.clone(),
            shell.clone(),
            toast_frame.clone(),
        )?;
        let deadline = Instant::now() + Duration::from_secs(5);
        let rect = loop {
            let result = eval_browser(app, overlay::OVERLAY_WEBVIEW,
                "(()=>{const e=document.querySelector('[data-native-toast]');if(!e)return null;const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2,w:r.width,h:r.height}})()")?;
            if result.is_object() && result["w"].as_f64().unwrap_or_default() > 0.0 {
                break result;
            }
            if Instant::now() > deadline {
                let debug = eval_browser(app, overlay::OVERLAY_WEBVIEW,
                    "({url:location.href,html:document.body.innerHTML.slice(0,1100),root:typeof window.__codemcpOverlayReceive,error:window.__codemcpToastError || null})")?;
                return Err(format!(
                    "passive native toast did not render above managed WebView: {debug}"
                ));
            }
            std::thread::sleep(Duration::from_millis(35));
        };
        if unsafe { GetForegroundWindow() } != before {
            return Err("passive native toast stole focus from its owner".into());
        }
        let native = app
            .get_window(overlay::OVERLAY_WINDOW)
            .ok_or("native toast missing")?;
        let origin = native.outer_position().map_err(|e| e.to_string())?;
        let point = WinPoint {
            x: origin.x + rect["x"].as_f64().ok_or("toast x missing")? as i32,
            y: origin.y + rect["y"].as_f64().ok_or("toast y missing")? as i32,
        };
        let hit_deadline = Instant::now() + Duration::from_secs(4);
        loop {
            if unsafe { GetAncestor(WindowFromPoint(point), 2) }
                == native.hwnd().map_err(|e| e.to_string())?.0
            {
                break;
            }
            if Instant::now() > hit_deadline {
                return Err("ChatGPT child remained above the native toast's hit region".into());
            }
            std::thread::sleep(Duration::from_millis(40));
        }
        let button = eval_browser(app, overlay::OVERLAY_WEBVIEW,
            "(()=>{const r=document.querySelector('[data-native-toast] button').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()")?;
        for kind in ["mousePressed", "mouseReleased"] {
            devtools(
                app,
                overlay::OVERLAY_WEBVIEW,
                "Input.dispatchMouseEvent",
                serde_json::json!({
                    "type":kind, "x":button["x"], "y":button["y"], "button":"left",
                    "buttons":if kind=="mousePressed" {1} else {0}, "clickCount":1
                }),
            )?;
        }
        let action = receiver
            .recv_timeout(Duration::from_secs(4))
            .map_err(|_| "native toast action did not reach Desktop shell")?;
        let action: serde_json::Value = serde_json::from_str(&action).map_err(|e| e.to_string())?;
        if action["actionId"] != "action" || action["surfaceId"] != "smoke-toast" {
            return Err(format!("wrong passive toast action: {action}"));
        }
        app.unlisten(listener);
        let mut with_tooltip: serde_json::Value =
            serde_json::to_value(&toast_frame).map_err(|e| e.to_string())?;
        with_tooltip["revision"] = serde_json::json!(19);
        with_tooltip["surfaces"]
            .as_array_mut()
            .ok_or("invalid tooltip frame")?
            .push(serde_json::json!({
                "id":"native-tooltip-sidebar", "kind":"tooltip",
                "title":"OpenAI Workspace", "dismissible":false,
                "anchor":{"x":65,"y":110,"width":150,"height":30}
            }));
        let tooltip_frame: overlay::bridge::Frame =
            serde_json::from_value(with_tooltip.clone()).map_err(|e| e.to_string())?;
        overlay::bridge::desktop_overlay_host_present_sync(
            app.clone(),
            shell.clone(),
            tooltip_frame,
        )?;
        let tooltip_deadline = Instant::now() + Duration::from_secs(5);
        let tooltip_rect = loop {
            let result = eval_browser(app, overlay::OVERLAY_WEBVIEW,
                "(()=>{const e=document.querySelector('[data-native-tooltip]');if(!e)return null;const r=e.getBoundingClientRect();return {text:e.textContent,x:r.x+r.width/2,y:r.y+r.height/2,w:r.width,h:r.height}})()")?;
            if result["text"] == "OpenAI Workspace"
                && result["w"].as_f64().unwrap_or_default() >= 149.0
            {
                break result;
            }
            if Instant::now() > tooltip_deadline {
                return Err("collapsed sidebar tooltip failed to render in native WebView2".into());
            }
            std::thread::sleep(Duration::from_millis(35));
        };
        let tooltip_point = WinPoint {
            x: origin.x + tooltip_rect["x"].as_f64().ok_or("tooltip x")? as i32,
            y: origin.y + tooltip_rect["y"].as_f64().ok_or("tooltip y")? as i32,
        };
        let hit_deadline = Instant::now() + Duration::from_secs(4);
        loop {
            if unsafe { GetAncestor(WindowFromPoint(tooltip_point), 2) }
                == native.hwnd().map_err(|e| e.to_string())?.0
            {
                break;
            }
            if Instant::now() > hit_deadline {
                return Err("managed child WebView2 remained above native sidebar tooltip".into());
            }
            std::thread::sleep(Duration::from_millis(40));
        }
        if unsafe { GetForegroundWindow() } != before {
            return Err("native sidebar tooltip stole focus from its owner".into());
        }
        let mut stacked: serde_json::Value =
            serde_json::to_value(&toast_frame).map_err(|e| e.to_string())?;
        stacked["revision"] = serde_json::json!(20);
        stacked["surfaces"]
            .as_array_mut()
            .ok_or("invalid toast stack")?
            .push(serde_json::json!({
                "id": "stacked-dialog", "kind":"dialog", "title":"Approval above native toast",
                "options":[{"id":"deny","label":"Deny"}],
                "dismissible":true
            }));
        let modal: overlay::bridge::Frame =
            serde_json::from_value(stacked).map_err(|e| e.to_string())?;
        overlay::bridge::desktop_overlay_host_present_sync(app.clone(), shell.clone(), modal)?;
        let deadline = Instant::now() + Duration::from_secs(4);
        loop {
            let both = eval_browser(app, overlay::OVERLAY_WEBVIEW,
                "Boolean(document.querySelector('[data-native-toast]') && document.querySelector('[data-slot=dialog-content]'))")?
                == serde_json::Value::Bool(true);
            if both {
                break;
            }
            if Instant::now() > deadline {
                return Err("native approval did not stack above passive toast".into());
            }
            std::thread::sleep(Duration::from_millis(30));
        }
        let mut plain: serde_json::Value =
            serde_json::to_value(&toast_frame).map_err(|e| e.to_string())?;
        plain["revision"] = serde_json::json!(21);
        let passive: overlay::bridge::Frame =
            serde_json::from_value(plain).map_err(|e| e.to_string())?;
        overlay::bridge::desktop_overlay_host_present_sync(app.clone(), shell.clone(), passive)?;
        if !overlay::input::native_visible(app)? {
            return Err("removing approval unexpectedly hid remaining native toast".into());
        }
        overlay::bridge::desktop_overlay_host_dismiss_sync(app.clone(), shell.clone())?;
        Ok(())
    })();
    let _ = adapter.close(label);
    toast_result?;
    verified.push("toast");
    let _ = overlay_webview;
    Ok(serde_json::json!({
        "rendered":rendered, "theme_synced":true, "action_roundtrip":true,
        "approval_review": approval_review,
        "dismissed":hidden,
        "surface_types":verified, "toast_over_child":true, "toast_dialog_stacking":true,
        "tooltip_over_child":true, "tooltip_passive_focus":true,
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
    let deadlock = verify_deadlock_stress(app)?;
    if std::env::var_os("CODEMCP_NATIVE_OVERLAY_STRESS_ONLY").is_some() {
        // A separate, deterministic concurrency gate avoids conflating UI
        // redesign/selectors and foreground-window permissions with the
        // native mutex/UI-thread deadlock contract.
        let surface = verify_surface_bounds(app)?;
        overlay::dispose(app)?;
        wait_for_disposal(app)?;
        return Ok(serde_json::json!({
            "ok": true,
            "geometry_test": geometry,
            "deadlock_stress": deadlock,
            "surface_geometry": surface,
            "stress_only": true
        }));
    }
    let input = verify_input(app)?;
    let react = verify_react_bridge(app)?;
    let surface = verify_surface_bounds(app)?;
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
        "owned": owned, "geometry_test": geometry, "deadlock_stress": deadlock, "input_test": input,
        "react_bridge": react, "surface_geometry": surface,
    }))
}

#[cfg(windows)]
fn main() {
    use std::time::Duration;
    use tauri::{
        window::WindowBuilder, LogicalPosition, LogicalSize, Manager, WebviewBuilder, WebviewUrl,
    };

    let _ = std::fs::remove_file(result_path());
    // The native smoke executable must never share WebView2 user-data
    // directories with the live signed-in Desktop. Isolate per process so a
    // still-closing WebView2 subprocess from a previous run cannot collide
    // with either the production overlay or a subsequent smoke run.
    let mut context = tauri::generate_context!();
    context.config_mut().identifier = format!(
        "com.mewisme.codemcp.native-overlay-smoke-{}",
        std::process::id()
    );
    let run = tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            overlay::bridge::desktop_overlay_host_ready,
            overlay::bridge::desktop_overlay_host_rendered,
            overlay::bridge::desktop_overlay_host_present,
            overlay::bridge::desktop_overlay_host_action,
            overlay::bridge::desktop_overlay_host_regions,
            overlay::bridge::desktop_overlay_host_dismiss,
        ])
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
                WebviewBuilder::new("shell", WebviewUrl::App("overlay.html".into()))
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
        .run(context);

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
