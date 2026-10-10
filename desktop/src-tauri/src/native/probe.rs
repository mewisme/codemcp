use std::{
    env, fs,
    path::PathBuf,
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, LogicalPosition, LogicalSize};

use super::websurface::{
    NativeWebSurfaceAdapter, SurfaceBounds, SurfaceResult, TauriChildWebviewAdapter,
    CHILD_SURFACE_ONE, CHILD_SURFACE_TWO, PRIMARY_SURFACE,
};

const SPIKE_FLAG: &str = "CODEMCP_DESKTOP_WEBVIEW_SPIKE";
const AUTOCLOSE_FLAG: &str = "CODEMCP_DESKTOP_WEBVIEW_SPIKE_AUTOCLOSE";
const RESULT_PATH: &str = "CODEMCP_DESKTOP_WEBVIEW_SPIKE_RESULT";
const INPUT_WAIT_MS: &str = "CODEMCP_DESKTOP_WEBVIEW_SPIKE_INPUT_WAIT_MS";
const EXTERNAL_INPUT_FLAG: &str = "CODEMCP_DESKTOP_WEBVIEW_SPIKE_EXTERNAL_INPUT";
// Requires a real file dragged from the OS into the visible probe drop zone.
// DevTools Input.dispatchDragEvent cannot validate the native OLE drop target.
const DRAG_DROP_INPUT_FLAG: &str = "CODEMCP_DESKTOP_WEBVIEW_SPIKE_DRAG_DROP_INPUT";

#[derive(Debug, Serialize)]
struct ProbeReport {
    platform: &'static str,
    child_webviews: usize,
    bounds_round_trip: bool,
    resize_round_trip: bool,
    visibility_round_trip: bool,
    focus_round_trip: bool,
    keyboard_round_trip: bool,
    ime_composition_round_trip: bool,
    clipboard_round_trip: bool,
    drag_drop_round_trip: bool,
    shared_persistent_storage: bool,
    profile_persisted_from_prior_run: bool,
    shared_session_cookie: bool,
    shared_persistent_cookie: bool,
    persistent_cookie_persisted_from_prior_run: bool,
    navigation_round_trip: bool,
    evaluation_round_trip: bool,
    react_shell_coexists: bool,
    native_webview2_fallback_required: bool,
    diagnostics: ProbeDiagnostics,
}

#[derive(Debug, Serialize)]
struct ProbeDiagnostics {
    primary_url: String,
    child_one_url: String,
    child_two_url: String,
    evaluation: String,
    previous_marker: String,
    shared_marker: String,
    navigation: String,
    input_snapshot: String,
    ime_protocol_result: String,
}

pub fn enabled() -> bool {
    cfg!(target_os = "windows") && env::var_os(SPIKE_FLAG).is_some()
}

pub fn start(app: AppHandle, adapter: TauriChildWebviewAdapter) {
    thread::spawn(move || {
        let report = run(&adapter);
        match report {
            Ok(report) => {
                let payload = serde_json::to_string(&report)
                    .unwrap_or_else(|error| format!(r#"{{"error":{error:?}}}"#));
                println!("CODEMCP_DESKTOP_WEBVIEW_SPIKE={payload}");
                if let Some(path) = env::var_os(RESULT_PATH).map(PathBuf::from) {
                    let _ = fs::write(path, format!("{payload}\n"));
                }
                if env::var_os(AUTOCLOSE_FLAG).is_some() {
                    app.exit(0);
                }
            }
            Err(error) => {
                eprintln!("CODEMCP_DESKTOP_WEBVIEW_SPIKE_ERROR={error}");
                if env::var_os(AUTOCLOSE_FLAG).is_some() {
                    app.exit(1);
                }
            }
        }
    });
}

fn run(adapter: &TauriChildWebviewAdapter) -> SurfaceResult<ProbeReport> {
    thread::sleep(Duration::from_millis(900));

    let primary = adapter.webview(PRIMARY_SURFACE)?;
    let child_one = adapter.webview(CHILD_SURFACE_ONE)?;
    let child_two = adapter.webview(CHILD_SURFACE_TWO)?;
    let shell = adapter.webview("shell")?;
    let primary_url = primary.url()?.to_string();
    let child_one_url = child_one.url()?.to_string();
    let child_two_url = child_two.url()?.to_string();

    let scale = primary.window().scale_factor().unwrap_or(1.0);
    let explicit_bounds = SurfaceBounds {
        x: 236.0,
        y: 92.0,
        width: 520.0,
        height: 420.0,
    };
    adapter.set_bounds(PRIMARY_SURFACE, explicit_bounds)?;
    thread::sleep(Duration::from_millis(120));
    let bounds_round_trip = matches_bounds(&primary, explicit_bounds, scale)?;

    let window = primary.window();
    let original_window_size = window.inner_size()?;
    let original_logical = original_window_size.to_logical::<f64>(scale);
    window.set_size(LogicalSize::new(
        original_logical.width + 80.0,
        original_logical.height + 60.0,
    ))?;
    thread::sleep(Duration::from_millis(240));
    let resized_logical = window.inner_size()?.to_logical::<f64>(scale);
    let resized_layout =
        TauriChildWebviewAdapter::probe_layout(resized_logical.width, resized_logical.height);
    let resize_round_trip = resized_layout
        .into_iter()
        .map(|(label, bounds)| {
            let webview = adapter.webview(label)?;
            matches_bounds(&webview, bounds, scale)
        })
        .collect::<SurfaceResult<Vec<_>>>()?
        .into_iter()
        .all(|matched| matched);

    window.set_size(LogicalSize::new(
        original_logical.width,
        original_logical.height,
    ))?;
    thread::sleep(Duration::from_millis(180));
    adapter.apply_probe_layout(original_logical.width, original_logical.height)?;

    adapter.set_visible(CHILD_SURFACE_TWO, false)?;
    thread::sleep(Duration::from_millis(100));
    let hidden = !adapter.native_visibility(CHILD_SURFACE_TWO)?;
    adapter.set_visible(CHILD_SURFACE_TWO, true)?;
    thread::sleep(Duration::from_millis(100));
    let visible = adapter.native_visibility(CHILD_SURFACE_TWO)?;
    let visibility_round_trip = hidden && visible;

    let mut focus_round_trip = true;
    for label in [PRIMARY_SURFACE, CHILD_SURFACE_ONE, CHILD_SURFACE_TWO] {
        adapter.focus(label)?;
        thread::sleep(Duration::from_millis(80));
        let document_focus = adapter.evaluate(label, "document.hasFocus()")?;
        focus_round_trip &= json_bool(&document_focus).unwrap_or(false);
    }

    let evaluation = adapter.evaluate(
        PRIMARY_SURFACE,
        "(() => ({ ready: Boolean(window.__CODEMCP_SURFACE_PROBE__), title: document.title }))()",
    )?;
    let evaluation_value = parse_eval(&evaluation)?;
    let evaluation_round_trip = evaluation_value
        .get("ready")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    let persistent_marker = "codemcp-persistent-profile-v1";
    let previous_marker = adapter.evaluate(
        PRIMARY_SURFACE,
        "localStorage.getItem('codemcp-persistent-restart-probe')",
    )?;
    let profile_persisted_from_prior_run = previous_marker.contains(persistent_marker);

    let prior_persistent_cookie = adapter.evaluate(
        PRIMARY_SURFACE,
        "document.cookie.includes('codemcp-profile-persistent=shared')",
    )?;
    let persistent_cookie_persisted_from_prior_run =
        json_bool(&prior_persistent_cookie).unwrap_or(false);

    let _ = adapter.evaluate(
        PRIMARY_SURFACE,
        "(() => { document.cookie = 'codemcp-profile-session=shared; Path=/; SameSite=Lax'; document.cookie = 'codemcp-profile-persistent=shared; Path=/; Max-Age=86400; SameSite=Lax'; return true; })()",
    )?;
    let child_session_cookie = adapter.evaluate(
        CHILD_SURFACE_ONE,
        "document.cookie.includes('codemcp-profile-session=shared')",
    )?;
    let child_persistent_cookie = adapter.evaluate(
        CHILD_SURFACE_ONE,
        "document.cookie.includes('codemcp-profile-persistent=shared')",
    )?;
    let shared_session_cookie = json_bool(&child_session_cookie).unwrap_or(false);
    let shared_persistent_cookie = json_bool(&child_persistent_cookie).unwrap_or(false);

    let marker = format!(
        "codemcp-profile-{}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    );
    let write_script = format!(
        "(() => {{ localStorage.setItem('codemcp-shared-profile-probe', {}); localStorage.setItem('codemcp-persistent-restart-probe', {}); return localStorage.getItem('codemcp-shared-profile-probe'); }})()",
        serde_json::to_string(&marker)?,
        serde_json::to_string(persistent_marker)?
    );
    let _ = adapter.evaluate(PRIMARY_SURFACE, &write_script)?;
    let read_back = adapter.evaluate(
        CHILD_SURFACE_ONE,
        "localStorage.getItem('codemcp-shared-profile-probe')",
    )?;
    let shared_persistent_storage = read_back.contains(&marker);

    let mut target = child_two.url()?;
    target.set_fragment(Some("navigation-round-trip"));
    adapter.navigate(CHILD_SURFACE_TWO, target)?;
    thread::sleep(Duration::from_millis(250));
    let navigation = adapter.evaluate(CHILD_SURFACE_TWO, "location.hash")?;
    let navigation_round_trip = navigation.contains("navigation-round-trip");

    adapter.focus(PRIMARY_SURFACE)?;
    let _ = adapter.evaluate(
        PRIMARY_SURFACE,
        "document.querySelector('[data-probe-input]')?.focus()",
    )?;
    thread::sleep(Duration::from_millis(80));

    let ime_protocol_result = adapter.call_devtools_method(
        PRIMARY_SURFACE,
        "Input.imeSetComposition",
        r#"{"text":"d","selectionStart":1,"selectionEnd":1}"#,
    )?;
    let _ = adapter.call_devtools_method(
        PRIMARY_SURFACE,
        "Input.imeSetComposition",
        r#"{"text":"đ","selectionStart":1,"selectionEnd":1}"#,
    )?;
    let _ = adapter.call_devtools_method(
        PRIMARY_SURFACE,
        "Input.imeSetComposition",
        r#"{"text":"","selectionStart":0,"selectionEnd":0}"#,
    )?;
    thread::sleep(Duration::from_millis(120));

    let external_input_expected = env::var_os(EXTERNAL_INPUT_FLAG).is_some();
    let drag_drop_input_expected = env::var_os(DRAG_DROP_INPUT_FLAG).is_some();
    if external_input_expected {
        exercise_keyboard_and_clipboard(adapter)?;
        thread::sleep(Duration::from_millis(120));
    }

    if let Some(wait_ms) = env::var(INPUT_WAIT_MS)
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .or_else(|| drag_drop_input_expected.then_some(15_000))
    {
        let iterations = (wait_ms.min(15_000) / 200).max(1);
        for _ in 0..iterations {
            if !drag_drop_input_expected {
                adapter.focus(PRIMARY_SURFACE)?;
                let _ = adapter.evaluate(
                    PRIMARY_SURFACE,
                    "document.querySelector('[data-probe-input]')?.focus()",
                )?;
            }
            thread::sleep(Duration::from_millis(200));
        }
    }

    let input_snapshot = adapter.evaluate(
        PRIMARY_SURFACE,
        "window.__CODEMCP_SURFACE_PROBE__?.snapshot() ?? null",
    )?;
    let input_value = parse_eval(&input_snapshot)?;
    let input_text = input_value
        .get("value")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let keyboard_round_trip = input_text.contains("codemcp-keyboard")
        && input_value
            .get("keyboardEvents")
            .and_then(Value::as_u64)
            .unwrap_or_default()
            > 0;
    let clipboard_round_trip = input_text.contains("codemcp-clipboard")
        && input_value
            .get("pasteEvents")
            .and_then(Value::as_u64)
            .unwrap_or_default()
            > 0;
    let drag_drop_round_trip = browser_file_drop_received(&input_value);
    let ime_composition_round_trip = input_value
        .get("compositionEvents")
        .and_then(Value::as_u64)
        .unwrap_or_default()
        >= 3;

    let shell_ready = adapter.evaluate(
        "shell",
        "Boolean(document.querySelector('[data-codemcp-desktop-root]'))",
    )?;
    let shell_ready = json_bool(&shell_ready).unwrap_or(false);
    let shell_size = shell.size()?;
    let final_layout =
        TauriChildWebviewAdapter::probe_layout(original_logical.width, original_logical.height);
    let surfaces_inside_reserved_content = final_layout.iter().all(|(_, bounds)| {
        bounds.x >= 208.0 && bounds.y >= 68.0 && bounds.width > 0.0 && bounds.height > 0.0
    });
    let react_shell_coexists = shell_ready
        && shell_size.width >= primary.size()?.width
        && shell_size.height >= primary.size()?.height
        && surfaces_inside_reserved_content;

    let native_webview2_fallback_required = ![
        bounds_round_trip,
        resize_round_trip,
        visibility_round_trip,
        focus_round_trip,
        ime_composition_round_trip,
        shared_persistent_storage,
        shared_session_cookie,
        shared_persistent_cookie,
        navigation_round_trip,
        evaluation_round_trip,
        react_shell_coexists,
        !external_input_expected || (keyboard_round_trip && clipboard_round_trip),
        !drag_drop_input_expected || drag_drop_round_trip,
    ]
    .into_iter()
    .all(|passed| passed);

    Ok(ProbeReport {
        platform: "windows-webview2",
        child_webviews: 3,
        bounds_round_trip,
        resize_round_trip,
        visibility_round_trip,
        focus_round_trip,
        keyboard_round_trip,
        ime_composition_round_trip,
        clipboard_round_trip,
        drag_drop_round_trip,
        shared_persistent_storage,
        profile_persisted_from_prior_run,
        shared_session_cookie,
        shared_persistent_cookie,
        persistent_cookie_persisted_from_prior_run,
        navigation_round_trip,
        evaluation_round_trip,
        react_shell_coexists,
        native_webview2_fallback_required,
        diagnostics: ProbeDiagnostics {
            primary_url,
            child_one_url,
            child_two_url,
            evaluation,
            previous_marker,
            shared_marker: read_back,
            navigation,
            input_snapshot,
            ime_protocol_result,
        },
    })
}

fn browser_file_drop_received(snapshot: &Value) -> bool {
    [
        "dragEnterEvents",
        "dragOverEvents",
        "dropEvents",
        "droppedFiles",
    ]
    .into_iter()
    .all(|key| {
        snapshot
            .get(key)
            .and_then(Value::as_u64)
            .unwrap_or_default()
            > 0
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_drop_requires_browser_drag_sequence_and_file_payload() {
        assert!(browser_file_drop_received(&serde_json::json!({
            "dragEnterEvents": 1,
            "dragOverEvents": 3,
            "dropEvents": 1,
            "droppedFiles": 2
        })));
        for missing in [
            "dragEnterEvents",
            "dragOverEvents",
            "dropEvents",
            "droppedFiles",
        ] {
            let mut snapshot = serde_json::json!({
                "dragEnterEvents": 1,
                "dragOverEvents": 1,
                "dropEvents": 1,
                "droppedFiles": 1
            });
            snapshot[missing] = serde_json::json!(0);
            assert!(!browser_file_drop_received(&snapshot), "missing {missing}");
        }
        assert!(!browser_file_drop_received(&serde_json::Value::Null));
    }
}

fn exercise_keyboard_and_clipboard(adapter: &TauriChildWebviewAdapter) -> SurfaceResult<()> {
    adapter.focus(PRIMARY_SURFACE)?;
    let _ = adapter.evaluate(
        PRIMARY_SURFACE,
        "document.querySelector('[data-probe-input]')?.focus()",
    )?;

    let _ = adapter.call_devtools_method(
        PRIMARY_SURFACE,
        "Input.dispatchKeyEvent",
        r#"{"type":"keyDown","key":"Shift","code":"ShiftLeft","windowsVirtualKeyCode":16,"nativeVirtualKeyCode":16,"modifiers":8}"#,
    )?;
    let _ = adapter.call_devtools_method(
        PRIMARY_SURFACE,
        "Input.dispatchKeyEvent",
        r#"{"type":"keyUp","key":"Shift","code":"ShiftLeft","windowsVirtualKeyCode":16,"nativeVirtualKeyCode":16}"#,
    )?;
    let _ = adapter.call_devtools_method(
        PRIMARY_SURFACE,
        "Input.insertText",
        r#"{"text":"codemcp-keyboard"}"#,
    )?;

    let _ = adapter.call_devtools_method(
        PRIMARY_SURFACE,
        "Input.dispatchKeyEvent",
        r#"{"type":"keyDown","key":"Control","code":"ControlLeft","windowsVirtualKeyCode":17,"nativeVirtualKeyCode":17,"modifiers":2}"#,
    )?;
    let _ = adapter.call_devtools_method(
        PRIMARY_SURFACE,
        "Input.dispatchKeyEvent",
        r#"{"type":"keyDown","key":"v","code":"KeyV","windowsVirtualKeyCode":86,"nativeVirtualKeyCode":86,"modifiers":2}"#,
    )?;
    let _ = adapter.call_devtools_method(
        PRIMARY_SURFACE,
        "Input.dispatchKeyEvent",
        r#"{"type":"keyUp","key":"v","code":"KeyV","windowsVirtualKeyCode":86,"nativeVirtualKeyCode":86,"modifiers":2}"#,
    )?;
    let _ = adapter.call_devtools_method(
        PRIMARY_SURFACE,
        "Input.dispatchKeyEvent",
        r#"{"type":"keyUp","key":"Control","code":"ControlLeft","windowsVirtualKeyCode":17,"nativeVirtualKeyCode":17}"#,
    )?;
    Ok(())
}

fn matches_bounds(
    webview: &tauri::webview::Webview,
    expected: SurfaceBounds,
    scale: f64,
) -> SurfaceResult<bool> {
    let actual_position = webview.position()?;
    let actual_size = webview.size()?;
    let expected_position = LogicalPosition::new(expected.x, expected.y).to_physical::<i32>(scale);
    let expected_size = LogicalSize::new(expected.width, expected.height).to_physical::<u32>(scale);

    const POSITION_TOLERANCE_PX: u32 = 2;
    const SIZE_TOLERANCE_PX: u32 = 2;

    Ok(
        actual_position.x.abs_diff(expected_position.x) <= POSITION_TOLERANCE_PX
            && actual_position.y.abs_diff(expected_position.y) <= POSITION_TOLERANCE_PX
            && actual_size.width.abs_diff(expected_size.width) <= SIZE_TOLERANCE_PX
            && actual_size.height.abs_diff(expected_size.height) <= SIZE_TOLERANCE_PX,
    )
}

fn parse_eval(raw: &str) -> SurfaceResult<Value> {
    Ok(serde_json::from_str(raw)?)
}

fn json_bool(raw: &str) -> Option<bool> {
    serde_json::from_str(raw).ok()
}
