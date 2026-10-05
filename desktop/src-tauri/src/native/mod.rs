mod probe;
mod runtime;
mod state;
mod websurface;

use std::{env, error::Error, fs, io};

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
use self::{state::NativeState, websurface::TauriChildWebviewAdapter};

const MAIN_WINDOW_LABEL: &str = "main";
const SHELL_WEBVIEW_LABEL: &str = "shell";

#[tauri::command]
pub fn desktop_connection_state(state: State<'_, NativeState>) -> ConnectionSnapshot {
    state.connection_snapshot()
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
pub async fn desktop_runtime_invoke(
    state: State<'_, NativeState>,
    operation: String,
    input: Option<Value>,
    confirmed: bool,
) -> Result<Value, String> {
    state
        .runtime_targets()
        .invoke_operation(&operation, input, confirmed)
        .await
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
        .inner_size(1400.0, 900.0)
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

    let native_state = NativeState::new(
        profile_root,
        probe_enabled,
        app_data_root.join("launcher-state.json"),
    )
    .map_err(io::Error::other)?;
    let _platform = native_state.platform();
    let probe_enabled = native_state.windows_multiwebview_probe_enabled();
    let profile_root = native_state.openai_profile_root().to_path_buf();
    let runtime_targets = native_state.runtime_targets().clone();
    app.manage(native_state);
    tauri::async_runtime::spawn(async move {
        runtime_targets.attach_selected().await;
    });

    if probe_enabled {
        let adapter =
            TauriChildWebviewAdapter::new(app.handle().clone(), window.clone(), profile_root);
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

    Ok(())
}
