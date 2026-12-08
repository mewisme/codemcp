pub(crate) mod lifecycle;
pub(crate) mod navigation;
mod notification;
pub(crate) mod notification_preferences;
mod openai;
mod operator;
mod probe;
pub(crate) mod protected_secrets;
mod runtime;
mod state;
pub(crate) mod telegram_setup;
mod websurface;

use std::{env, error::Error, fs, io, sync::Arc};

use serde_json::Value;
use tauri::{
    webview::WebviewBuilder, window::WindowBuilder, App, LogicalPosition, LogicalSize, Manager,
    State, WebviewUrl, WindowEvent,
};

use crate::protocol::ConnectionSnapshot;

use self::runtime::{
    LauncherOnboardingState, RuntimeSwitchResult, RuntimeTargetsSnapshot, SetupExecutionResponse,
    SetupInventoryResponse, SetupVerificationResponse,
};
use self::{
    state::NativeState,
    websurface::{SurfaceBounds, SurfaceGeometrySnapshot, TauriChildWebviewAdapter},
};

const MAIN_WINDOW_LABEL: &str = "main";
const SHELL_WEBVIEW_LABEL: &str = "shell";

#[tauri::command]
pub fn desktop_host_platform() -> &'static str {
    match state::PlatformKind::current() {
        state::PlatformKind::Windows => "windows",
        state::PlatformKind::MacOS => "macos",
        state::PlatformKind::Linux => "linux",
        state::PlatformKind::Other => "other",
    }
}

#[tauri::command]
pub async fn desktop_openai_state(state: State<'_, NativeState>) -> Result<Value, String> {
    state.runtime_targets().openai_state().await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn desktop_openai_resync(
    state: State<'_, NativeState>,
    webview: tauri::Webview,
    expected_target_id: String,
    expected_run_id: String,
    expected_generation: u64,
) -> Result<(), String> {
    if webview.label() != SHELL_WEBVIEW_LABEL {
        return Err("managed-agent state resync requires the trusted Desktop shell".into());
    }
    state
        .runtime_targets()
        .resync_openai_state(&expected_target_id, &expected_run_id, expected_generation)
        .await
}

#[tauri::command]
pub async fn desktop_operator_state(state: State<'_, NativeState>) -> Result<Value, String> {
    state.runtime_targets().operator_state().await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn desktop_operation_catalog(
    state: State<'_, NativeState>,
    expected_target_id: String,
    expected_generation: Option<u64>,
    expected_run_id: Option<String>,
    offset: usize,
) -> Result<Value, String> {
    state
        .runtime_targets()
        .operation_catalog(
            &expected_target_id,
            expected_generation,
            expected_run_id.as_deref(),
            offset,
        )
        .await
}

#[tauri::command]
pub fn desktop_connection_state(state: State<'_, NativeState>) -> ConnectionSnapshot {
    state.connection_snapshot()
}

#[tauri::command]
pub fn desktop_runtime_attachment_status(
    state: State<'_, NativeState>,
) -> runtime::RuntimeAttachmentStatus {
    state.runtime_targets().attachment_status()
}

#[tauri::command]
pub async fn desktop_runtime_targets(
    state: State<'_, NativeState>,
) -> Result<RuntimeTargetsSnapshot, String> {
    state.runtime_targets().discover_targets().await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn desktop_runtime_switch(
    state: State<'_, NativeState>,
    target_id: String,
) -> Result<RuntimeSwitchResult, String> {
    state.runtime_targets().switch(&target_id).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn desktop_runtime_start(
    state: State<'_, NativeState>,
    target_id: String,
) -> Result<RuntimeSwitchResult, String> {
    state.runtime_targets().start(&target_id).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn desktop_runtime_retry(
    state: State<'_, NativeState>,
    target_id: String,
) -> Result<RuntimeSwitchResult, String> {
    state.runtime_targets().retry(&target_id).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn desktop_runtime_cancel_login(
    state: State<'_, NativeState>,
    webview: tauri::Webview,
) -> Result<bool, String> {
    check_generic_invoke(webview.label(), "integration.chatgpt-web.login")?;
    state.runtime_targets().cancel_login().await
}

#[tauri::command(rename_all = "snake_case")]
#[allow(clippy::too_many_arguments)]
pub async fn desktop_runtime_lifecycle(
    state: State<'_, NativeState>,
    webview: tauri::Webview,
    expected_target_id: String,
    action: String,
    expected_generation: u64,
    expected_state: runtime::RuntimeTargetState,
    expected_run_id: Option<String>,
    confirmed: bool,
) -> Result<runtime::RuntimeTargetView, String> {
    if webview.label() != SHELL_WEBVIEW_LABEL {
        return Err("native runtime lifecycle requires the trusted Desktop shell".into());
    }
    state
        .runtime_targets()
        .lifecycle_target(
            &expected_target_id,
            &action,
            expected_generation,
            expected_state,
            expected_run_id.as_deref(),
            confirmed,
        )
        .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn desktop_runtime_dev_restart(
    state: State<'_, NativeState>,
    webview: tauri::Webview,
    expected_target_id: String,
) -> Result<runtime::DevRestartStatus, String> {
    if webview.label() != SHELL_WEBVIEW_LABEL {
        return Err("development restart requires the trusted Desktop shell".into());
    }
    state
        .runtime_targets()
        .dev_restart(&expected_target_id)
        .await
}

#[tauri::command]
pub async fn desktop_dev_profile_read(
    state: State<'_, NativeState>,
    webview: tauri::Webview,
) -> Result<runtime::DesktopDevProfile, String> {
    if webview.label() != SHELL_WEBVIEW_LABEL {
        return Err("developer preferences require the trusted Desktop shell".into());
    }
    Ok(state.runtime_targets().dev_profile_read().await)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn desktop_dev_profile_update(
    state: State<'_, NativeState>,
    webview: tauri::Webview,
    enabled: bool,
    mode: String,
    distribution: Option<String>,
    source_dir: Option<String>,
) -> Result<runtime::DesktopDevProfile, String> {
    if webview.label() != SHELL_WEBVIEW_LABEL {
        return Err("developer preferences require the trusted Desktop shell".into());
    }
    state
        .runtime_targets()
        .dev_profile_update(enabled, &mode, distribution, source_dir)
        .await
}

#[tauri::command]
pub fn desktop_runtime_dev_restart_status(
    state: State<'_, NativeState>,
    webview: tauri::Webview,
) -> Result<runtime::DevRestartStatus, String> {
    if webview.label() != SHELL_WEBVIEW_LABEL {
        return Err("development restart status requires the trusted Desktop shell".into());
    }
    Ok(state.runtime_targets().dev_restart_status())
}

#[tauri::command(rename_all = "snake_case")]
pub async fn desktop_runtime_dev_restart_available(
    state: State<'_, NativeState>,
    webview: tauri::Webview,
    expected_target_id: String,
) -> Result<bool, String> {
    if webview.label() != SHELL_WEBVIEW_LABEL {
        return Err("development restart requires the trusted Desktop shell".into());
    }
    Ok(state
        .runtime_targets()
        .dev_restart_available(&expected_target_id)
        .await)
}

/// Operations that only a dedicated native command may submit because they
/// carry secrets. The generic gateway never forwards them.
const PROTECTED_ONLY_OPERATIONS: &[&str] = &[
    "desktop.llm.credential.set",
    "desktop.auth.mcp.rotate",
    "desktop.config.mutate",
    "desktop.telegram.setup",
    "desktop.tunnel.credential.set",
];

fn check_generic_invoke(webview_label: &str, operation: &str) -> Result<(), String> {
    if webview_label != SHELL_WEBVIEW_LABEL {
        return Err("runtime operations require the trusted Desktop shell".into());
    }
    if PROTECTED_ONLY_OPERATIONS.contains(&operation) {
        return Err("this operation requires its protected native entry".into());
    }
    Ok(())
}

#[cfg(test)]
mod generic_invoke_tests {
    use super::*;

    #[test]
    fn generic_runtime_invocation_is_shell_only_and_never_carries_protected_operations() {
        assert!(check_generic_invoke("shell", "workspace.show").is_ok());
        for label in ["main", "agent-surface", "chatgpt", ""] {
            assert!(
                check_generic_invoke(label, "workspace.show").is_err(),
                "{label}"
            );
            assert!(
                check_generic_invoke(label, "runtime.status.sync").is_err(),
                "{label}"
            );
        }
        for operation in PROTECTED_ONLY_OPERATIONS {
            assert!(
                check_generic_invoke("shell", operation).is_err(),
                "{operation}"
            );
        }
    }
}

#[tauri::command(rename_all = "snake_case")]
#[allow(clippy::too_many_arguments)]
pub async fn desktop_runtime_invoke(
    state: State<'_, NativeState>,
    webview: tauri::Webview,
    operation: String,
    input: Option<Value>,
    confirmed: bool,
    expected_target_id: Option<String>,
    expected_generation: Option<u64>,
    expected_run_id: Option<String>,
) -> Result<Value, String> {
    check_generic_invoke(webview.label(), &operation)?;
    state
        .runtime_targets()
        .invoke_operation(
            &operation,
            input,
            confirmed,
            expected_target_id.as_deref(),
            expected_generation,
            expected_run_id.as_deref(),
        )
        .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn desktop_llm_credential_set(
    state: State<'_, NativeState>,
    webview: tauri::Webview,
    provider_id: String,
    credential: String,
    expected_target_id: String,
    expected_generation: u64,
    expected_run_id: String,
) -> Result<Value, String> {
    if webview.label() != SHELL_WEBVIEW_LABEL {
        return Err("LLM credential entry requires the trusted Desktop shell".into());
    }
    if credential.trim().is_empty() || credential.len() > 8192 {
        return Err("LLM credential is empty or exceeds the supported limit".into());
    }
    state
        .runtime_targets()
        .invoke_operation(
            "desktop.llm.credential.set",
            Some(serde_json::json!({"id":provider_id,"credential":credential})),
            true,
            Some(&expected_target_id),
            Some(expected_generation),
            Some(&expected_run_id),
        )
        .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn desktop_tunnel_credential_set(
    state: State<'_, NativeState>,
    webview: tauri::Webview,
    kind: String,
    credential: String,
    expected_target_id: String,
    expected_generation: u64,
    expected_run_id: String,
) -> Result<Value, String> {
    if webview.label() != SHELL_WEBVIEW_LABEL {
        return Err("Tunnel credential entry requires the trusted Desktop shell".into());
    }
    let input = tunnel_credential_input(&kind, &credential)?;
    state
        .runtime_targets()
        .invoke_operation(
            "desktop.tunnel.credential.set",
            Some(input),
            true,
            Some(&expected_target_id),
            Some(expected_generation),
            Some(&expected_run_id),
        )
        .await
}

/// Builds the protected Go request body. Only the exact admin/runtime kinds
/// are accepted and the credential is bounded before it leaves the shell.
fn tunnel_credential_input(kind: &str, credential: &str) -> Result<Value, String> {
    if credential.trim().is_empty() || credential.len() > 8192 {
        return Err("Tunnel credential is empty or exceeds the supported limit".into());
    }
    match kind {
        "admin" | "runtime" => Ok(serde_json::json!({"kind": kind, "credential": credential})),
        _ => Err("Unsupported tunnel credential kind".into()),
    }
}

#[cfg(test)]
mod tunnel_credential_tests {
    use super::*;

    #[test]
    fn tunnel_credentials_use_only_the_protected_request_shape_and_bounds() {
        let admin = tunnel_credential_input("admin", "k").unwrap();
        assert_eq!(admin["kind"], "admin");
        assert_eq!(admin["credential"], "k");
        assert_eq!(admin.as_object().unwrap().len(), 2);
        assert!(tunnel_credential_input("runtime", "k").is_ok());
        for kind in [
            "",
            "Admin",
            "admin ",
            "tunnel.configure",
            "desktop.tunnel.credential.set",
        ] {
            assert!(tunnel_credential_input(kind, "k").is_err(), "{kind}");
        }
        assert!(tunnel_credential_input("admin", "   ").is_err());
        assert!(tunnel_credential_input("admin", &"x".repeat(8193)).is_err());
        assert!(tunnel_credential_input("admin", &"x".repeat(8192)).is_ok());
    }
}

#[tauri::command(rename_all = "snake_case")]
pub async fn desktop_surface_set_bounds(
    state: State<'_, NativeState>,
    surface_id: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(), String> {
    let runtime_id = state.runtime_targets().active_runtime_id().await?;
    state
        .surface_host()
        .set_local_bounds(
            &runtime_id,
            &surface_id,
            SurfaceBounds {
                x,
                y,
                width,
                height,
            },
        )
        .map_err(|error| error.message)
}

/// Diagnostic read only. The shell may inspect numeric geometry for surfaces
/// belonging to its currently active runtime; native content is never exposed.
#[tauri::command(rename_all = "snake_case")]
pub async fn desktop_surface_geometry_snapshot(
    state: State<'_, NativeState>,
    webview: tauri::Webview,
    surface_id: String,
) -> Result<Option<SurfaceGeometrySnapshot>, String> {
    if webview.label() != SHELL_WEBVIEW_LABEL {
        return Err("native surface diagnostics require the Desktop shell".into());
    }
    let runtime_id = state.runtime_targets().active_runtime_id().await?;
    let host = Arc::clone(state.surface_host());
    tokio::task::spawn_blocking(move || {
        host.snapshot_local_geometry(&runtime_id, &surface_id)
            .map_err(|error| error.message)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command(rename_all = "snake_case")]
pub async fn desktop_surface_reconcile_bounds(
    state: State<'_, NativeState>,
    surface_id: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<bool, String> {
    let runtime_id = state.runtime_targets().active_runtime_id().await?;
    state
        .surface_host()
        .reconcile_local_bounds(
            &runtime_id,
            &surface_id,
            SurfaceBounds {
                x,
                y,
                width,
                height,
            },
        )
        .map_err(|error| error.message)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn desktop_surface_set_visible(
    app: tauri::AppHandle,
    state: State<'_, NativeState>,
    surface_id: String,
    visible: bool,
) -> Result<(), String> {
    let runtime_id = state.runtime_targets().active_runtime_id().await?;
    state
        .surface_host()
        .set_local_visibility(&runtime_id, &surface_id, visible)
        .map_err(|error| error.message)?;
    // The host normally only queues the placement on Tauri's UI thread.
    // Keep the native rectangle parked (or positioned) before acknowledging
    // visibility to React, otherwise a resized child can cover the new pane
    // even after the shell removes its resize placeholder.
    let (sender, receiver) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let _ = sender.send(());
    })
    .map_err(|error| error.to_string())?;
    tokio::time::timeout(std::time::Duration::from_secs(3), receiver)
        .await
        .map_err(|_| "native WebView visibility confirmation timed out".to_owned())?
        .map_err(|_| "native WebView visibility confirmation was cancelled".to_owned())?;
    // A completed UI-thread move does not prove every unselected WebView2
    // child is offscreen. Check both after show and hide: a stale controller
    // can otherwise cover the newly selected agent until the next route change.
    // On failed parking, the adapter hides only the affected controller.
    state
        .surface_host()
        .ensure_local_route_parked()
        .map_err(|error| error.message)?;
    Ok(())
}

/// Only the trusted Desktop shell may choose whether native managed browser
/// rectangles can appear above the current route. This gate survives stale
/// child visibility IPC calls and never navigates or closes a WebView.
#[tauri::command(rename_all = "snake_case")]
pub async fn desktop_surface_set_route_active(
    app: tauri::AppHandle,
    state: State<'_, NativeState>,
    webview: tauri::Webview,
    active: bool,
) -> Result<(), String> {
    if webview.label() != SHELL_WEBVIEW_LABEL {
        return Err("native surface routing requires the Desktop shell".into());
    }
    state
        .surface_host()
        .set_local_route_active(active)
        .map_err(|error| error.message)?;
    // Placement callbacks are posted to the Tauri UI thread. The old command
    // acknowledged only queuing them, allowing a React dialog to paint under
    // the still-visible native WebView2. Wait for a UI-thread barrier queued
    // after those callbacks before allowing the shell to present its portal.
    let (sender, receiver) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let _ = sender.send(());
    })
    .map_err(|error| error.to_string())?;
    tokio::time::timeout(std::time::Duration::from_secs(3), receiver)
        .await
        .map_err(|_| "native WebView placement confirmation timed out".to_owned())?
        .map_err(|_| "native WebView placement confirmation was cancelled".to_owned())?;
    if !active {
        // Do not show a React approval portal under a child WebView2 that
        // failed to park. The adapter hides only such unsafe children, while
        // successfully parked browsers stay live without throttling.
        state
            .surface_host()
            .ensure_local_route_parked()
            .map_err(|error| error.message)?;
        // An offscreen child can still own Win32 keyboard focus. Best-effort
        // restore to the shell; the dialog's focus trap takes over on mount.
        // Focus failure (e.g. inactive window) does not mean parking failed,
        // and must not block presentation of an already-safe overlay.
        if let Err(error) = webview.set_focus() {
            eprintln!("CodeMCP native overlay shell focus unavailable: {error}");
        }
    }
    Ok(())
}

#[tauri::command(rename_all = "snake_case")]
pub async fn desktop_surface_set_color_scheme(
    state: State<'_, NativeState>,
    surface_id: String,
    theme: String,
) -> Result<(), String> {
    let runtime_id = state.runtime_targets().active_runtime_id().await?;
    state
        .surface_host()
        .set_local_color_scheme(&runtime_id, &surface_id, &theme)
        .map_err(|error| error.message)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn desktop_surface_set_appearance(
    state: State<'_, NativeState>,
    surface_id: String,
    theme: String,
    canvas: bool,
    transparency: u8,
) -> Result<(), String> {
    let runtime_id = state.runtime_targets().active_runtime_id().await?;
    state
        .surface_host()
        .set_local_appearance(&runtime_id, &surface_id, &theme, canvas, transparency)
        .map_err(|error| error.message)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn desktop_surface_set_canvas_wallpaper(
    state: State<'_, NativeState>,
    surface_id: String,
    image: String,
    width: f64,
    height: f64,
    offset_x: f64,
    offset_y: f64,
) -> Result<(), String> {
    let runtime_id = state.runtime_targets().active_runtime_id().await?;
    state
        .surface_host()
        .set_local_canvas_wallpaper(
            &runtime_id,
            &surface_id,
            &image,
            width,
            height,
            offset_x,
            offset_y,
        )
        .map_err(|error| error.message)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn desktop_surface_set_canvas_effect(
    state: State<'_, NativeState>,
    surface_id: String,
    effect: String,
    animate: bool,
) -> Result<(), String> {
    let runtime_id = state.runtime_targets().active_runtime_id().await?;
    state
        .surface_host()
        .set_local_canvas_effect(&runtime_id, &surface_id, &effect, animate)
        .map_err(|error| error.message)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn desktop_surface_insert_prompt_text(
    state: State<'_, NativeState>,
    surface_id: String,
    text: String,
) -> Result<bool, String> {
    let runtime_id = state.runtime_targets().active_runtime_id().await?;
    state
        .surface_host()
        .insert_local_prompt_text(&runtime_id, &surface_id, &text)
        .map_err(|error| error.message)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn desktop_surface_set_slash_prompts(
    state: State<'_, NativeState>,
    surface_id: String,
    names: Vec<String>,
) -> Result<(), String> {
    let runtime_id = state.runtime_targets().active_runtime_id().await?;
    state
        .surface_host()
        .set_local_slash_prompt_names(&runtime_id, &surface_id, names)
        .map_err(|error| error.message)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn desktop_surface_take_slash_prompt(
    state: State<'_, NativeState>,
    surface_id: String,
) -> Result<Option<String>, String> {
    let runtime_id = state.runtime_targets().active_runtime_id().await?;
    state
        .surface_host()
        .take_local_slash_prompt(&runtime_id, &surface_id)
        .map_err(|error| error.message)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn desktop_surface_apply_slash_prompt(
    state: State<'_, NativeState>,
    surface_id: String,
    name: String,
    text: String,
) -> Result<bool, String> {
    let runtime_id = state.runtime_targets().active_runtime_id().await?;
    state
        .surface_host()
        .apply_local_slash_prompt(&runtime_id, &surface_id, &name, &text)
        .map_err(|error| error.message)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn desktop_surface_focus(
    state: State<'_, NativeState>,
    surface_id: String,
) -> Result<(), String> {
    let runtime_id = state.runtime_targets().active_runtime_id().await?;
    state
        .surface_host()
        .focus_local_surface(&runtime_id, &surface_id)
        .map_err(|error| error.message)
}

#[tauri::command(rename_all = "snake_case")]
pub async fn desktop_setup_inspect(
    state: State<'_, NativeState>,
    target_id: String,
) -> Result<SetupInventoryResponse, String> {
    state.runtime_targets().inspect_setup(&target_id).await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn desktop_setup_execute(
    state: State<'_, NativeState>,
    target_id: String,
    step_id: String,
) -> Result<SetupExecutionResponse, String> {
    state
        .runtime_targets()
        .execute_setup(&target_id, &step_id)
        .await
}

#[tauri::command(rename_all = "snake_case")]
pub async fn desktop_setup_verify(
    state: State<'_, NativeState>,
    target_id: String,
    step_id: String,
) -> Result<SetupVerificationResponse, String> {
    state
        .runtime_targets()
        .verify_setup(&target_id, &step_id)
        .await
}

#[tauri::command]
pub fn desktop_onboarding_state(state: State<'_, NativeState>) -> LauncherOnboardingState {
    state.runtime_targets().onboarding_state()
}

#[tauri::command(rename_all = "snake_case")]
pub fn desktop_onboarding_save(
    state: State<'_, NativeState>,
    onboarding: LauncherOnboardingState,
) -> Result<LauncherOnboardingState, String> {
    state.runtime_targets().save_onboarding_state(onboarding)
}

pub fn setup(app: &mut App) -> Result<(), Box<dyn Error>> {
    let window = WindowBuilder::new(app, MAIN_WINDOW_LABEL)
        .title("CodeMCP Desktop")
        .decorations(false)
        .inner_size(1400.0, 900.0)
        .center()
        .min_inner_size(960.0, 640.0)
        .resizable(true)
        .build()?;

    let shell = WebviewBuilder::new(SHELL_WEBVIEW_LABEL, WebviewUrl::App("index.html".into()))
        .auto_resize()
        .focused(true);

    window.add_child(
        shell,
        LogicalPosition::new(0.0, 0.0),
        LogicalSize::new(1400.0, 900.0),
    )?;

    let probe_enabled = probe::enabled();
    let app_data_root = app.path().app_local_data_dir()?;
    let profile_root = if probe_enabled {
        env::var_os("CODEMCP_DESKTOP_WEBVIEW_SPIKE_PROFILE_ROOT")
            .map(Into::into)
            .unwrap_or(app_data_root.join("webviews").join("openai"))
    } else {
        app_data_root.join("webviews").join("openai")
    };
    fs::create_dir_all(&profile_root)?;
    let surface_adapter = Arc::new(TauriChildWebviewAdapter::new(
        app.handle().clone(),
        window.clone(),
        profile_root.clone(),
    ));

    let native_state = NativeState::new(
        app.handle().clone(),
        surface_adapter.clone(),
        probe_enabled,
        app_data_root.join("launcher-state.json"),
    )
    .map_err(io::Error::other)?;
    let _platform = native_state.platform();
    let probe_enabled = native_state.windows_multiwebview_probe_enabled();
    let runtime_targets = native_state.runtime_targets().clone();
    let surface_host = native_state.surface_host().clone();
    app.manage(native_state);
    app.manage(lifecycle::LauncherLifecycle::default());
    app.manage(navigation::NavigationQueue::default());
    navigation::init(app);
    // Some Linux desktops/headless dev environments have no StatusNotifier.
    // Do not make a missing tray fatal or hide the only usable window.
    if lifecycle::install_tray(app).is_ok() {
        app.state::<lifecycle::LauncherLifecycle>().enable_tray();
        lifecycle::start_tray_observer(app.handle());
    }
    let close_app = app.handle().clone();
    window.on_window_event(move |event| lifecycle::handle_window_event(event, &close_app));
    tauri::async_runtime::spawn(async move {
        // The Go runtime may still be starting when the Desktop window opens.
        // Retry attachment to the selected target instead of permanently
        // losing WebSurface hosting after a single failed startup inspect.
        let mut retry = tokio::time::interval(std::time::Duration::from_secs(5));
        retry.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            retry.tick().await;
            runtime_targets.attach_selected().await;
        }
    });

    if probe_enabled {
        let adapter = (*surface_adapter).clone();
        adapter.create_windows_probe_surfaces()?;

        let scale = window.scale_factor().unwrap_or(1.0);
        let logical = window.inner_size()?.to_logical::<f64>(scale);
        adapter.apply_probe_layout(logical.width, logical.height)?;

        let resize_adapter = adapter.clone();
        let resize_window = window.clone();
        window.on_window_event(move |event| {
            if let WindowEvent::Resized(size) = event {
                let scale = resize_window.scale_factor().unwrap_or(1.0);
                let logical = size.to_logical::<f64>(scale);
                let _ = resize_adapter.apply_probe_layout(logical.width, logical.height);
            }
        });

        probe::start(app.handle().clone(), adapter);
    }

    let cleanup_host = surface_host.clone();
    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::CloseRequested { .. }) {
            // Capture the SPA path while the native WebView is still alive.
            cleanup_host.snapshot_primary_url();
        }
        if matches!(event, WindowEvent::Destroyed) {
            cleanup_host.release_all();
        }
    });

    Ok(())
}
