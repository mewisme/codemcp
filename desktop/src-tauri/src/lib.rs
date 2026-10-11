mod native;
pub mod protocol;

use tauri_plugin_notification::NotificationExt;

#[tauri::command]
fn desktop_notify_approval(
    app: tauri::AppHandle,
    tool: String,
    workspace: String,
) -> Result<(), String> {
    // This is a native-toast fallback for an approval dialog, not the dialog
    // itself. Disabling OS notifications must not disable approval review.
    if !native::notification_preferences::allows(&app, "approval.pending")? {
        return Ok(());
    }
    // Do not expose commands or arguments in OS notifications.
    let tool = tool.chars().take(120).collect::<String>();
    let workspace = workspace.chars().take(100).collect::<String>();
    app.notification()
        .builder()
        .title("CodeMCP · Approval required")
        .body(format!("{} · {}", tool, workspace))
        .show()
        .map_err(|error| error.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // Register before other plugins so Windows/Linux URL launches are
        // forwarded to the already running Desktop rather than creating a
        // second native host/session.
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if let Some(intent) = native::navigation::intent_from_args(&args) {
                native::navigation::deliver(app, intent);
            } else {
                native::lifecycle::show_main(app);
            }
        }))
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_deep_link::init())
        .invoke_handler(tauri::generate_handler![
            desktop_notify_approval,
            native::notification_preferences::desktop_notification_preferences_get,
            native::notification_preferences::desktop_notification_preferences_set,
            native::desktop_host_platform,
            native::overlay::desktop_overlay_host_status,
            native::overlay::desktop_overlay_host_prepare,
            native::overlay::desktop_overlay_host_dispose,
            native::overlay::bridge::desktop_overlay_host_ready,
            native::overlay::bridge::desktop_overlay_host_rendered,
            native::overlay::bridge::desktop_overlay_host_present,
            native::overlay::bridge::desktop_overlay_host_regions,
            native::overlay::bridge::desktop_overlay_host_action,
            native::overlay::bridge::desktop_overlay_host_dismiss,
            native::overlay::bridge::desktop_overlay_host_focus,
            native::lifecycle::desktop_quit,
            native::lifecycle::desktop_show,
            native::lifecycle::desktop_hide,
            native::lifecycle::desktop_tray_available,
            native::lifecycle::desktop_startup_enabled,
            native::lifecycle::desktop_set_startup,
            native::navigation::desktop_take_navigation,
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
            native::desktop_surface_reconcile_bounds,
            native::desktop_surface_set_visible,
            native::desktop_surface_set_route_active,
            native::desktop_surface_set_appearance,
            native::desktop_surface_set_canvas_effect,
            native::desktop_surface_set_slash_prompts,
            native::desktop_surface_take_slash_prompt,
            native::desktop_surface_apply_slash_prompt,
            native::desktop_surface_set_color_scheme,
            native::desktop_surface_set_canvas_wallpaper,
            native::desktop_surface_focus,
            native::desktop_setup_inspect,
            native::desktop_setup_execute,
            native::desktop_setup_verify,
            native::desktop_onboarding_state,
            native::desktop_onboarding_save
        ])
        .setup(native::setup)
        .build(tauri::generate_context!())
        .expect("failed to build CodeMCP Desktop")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::Ready) {
                // Bring the launcher forward once; do not keep it always on top.
                native::lifecycle::show_main(app);
            }
        });
}
