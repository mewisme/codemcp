use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    App, AppHandle, Manager, Runtime, WindowEvent,
};
use tauri_plugin_autostart::ManagerExt as AutostartExt;

use crate::protocol::ConnectionPhase;

use super::{state::NativeState, MAIN_WINDOW_LABEL};

const TRAY_ID: &str = "codemcp-desktop";
// WSL dev discovery can invoke the Go compiler; avoid constant background scans.
const TRAY_REFRESH_SECS: u64 = 60;

pub struct TrayMenuState {
    runtime: MenuItem<tauri::Wry>,
    running: MenuItem<tauri::Wry>,
    agents: MenuItem<tauri::Wry>,
    approvals: MenuItem<tauri::Wry>,
}

#[derive(Debug, Default, PartialEq, Eq)]
struct TrayOverview {
    selected: String,
    running_targets: Vec<String>,
    other_running_count: usize,
    agents: Option<usize>,
    pending_approvals: Option<usize>,
}

fn bounded_label(label: &str) -> String {
    label
        .chars()
        .take(44)
        .collect::<String>()
        .replace('&', "&&")
}

fn count_agents(value: &serde_json::Value) -> Option<usize> {
    let rows = value.as_array()?;
    (rows.len() <= 500).then(|| {
        rows.iter()
            .filter(|row| {
                matches!(
                    row.get("state").and_then(serde_json::Value::as_str),
                    Some("starting" | "working" | "idle" | "completion_pending")
                )
            })
            .count()
    })
}

fn count_approvals(value: &serde_json::Value) -> Option<usize> {
    let rows = value.as_array()?;
    (rows.len() <= 500).then(|| {
        rows.iter()
            .filter(|row| row.get("status").and_then(serde_json::Value::as_str) == Some("pending"))
            .count()
    })
}

async fn overview(app: &AppHandle) -> TrayOverview {
    let manager = app.state::<NativeState>().runtime_targets().clone();
    let mut result = TrayOverview::default();
    let Ok(snapshot) = manager.discover_targets().await else {
        result.selected = "Runtime discovery unavailable".to_owned();
        return result;
    };
    let selected_id = snapshot.active_target_id.as_deref().or_else(|| {
        snapshot
            .selected
            .as_ref()
            .and_then(|item| item.target_id.as_deref())
    });
    let all_running = snapshot
        .targets
        .iter()
        .filter(|target| target.running)
        .map(|target| target.name.clone())
        .collect();
    let all_running: Vec<String> = all_running;
    result.running_targets = all_running.iter().take(5).cloned().collect();
    result.other_running_count = all_running
        .len()
        .saturating_sub(result.running_targets.len());
    let selected = selected_id.and_then(|id| {
        snapshot
            .targets
            .iter()
            .find(|target| target.target_id == id)
    });
    result.selected = selected.map_or_else(
        || "No runtime selected".to_owned(),
        |target| {
            let label = bounded_label(&target.name);
            if snapshot.connection.phase == ConnectionPhase::Connected
                && snapshot.active_target_id.as_deref() == Some(target.target_id.as_str())
            {
                format!("{label} · connected")
            } else {
                format!("{label} · not connected")
            }
        },
    );
    if snapshot.connection.phase != ConnectionPhase::Connected {
        return result;
    }
    let (Some(target), Some(run_id)) = (
        snapshot.active_target_id.as_deref(),
        snapshot.connection.run_id.as_deref(),
    ) else {
        return result;
    };
    let generation = Some(snapshot.switch_generation);
    if let Ok(agents) = manager
        .invoke_operation(
            "managed-agent.list",
            Some(serde_json::json!({})),
            false,
            Some(target),
            generation,
            Some(run_id),
        )
        .await
    {
        result.agents = count_agents(&agents);
    }
    if let Ok(requests) = manager
        .invoke_operation(
            "request.list",
            Some(serde_json::json!({})),
            false,
            Some(target),
            generation,
            Some(run_id),
        )
        .await
    {
        result.pending_approvals = count_approvals(&requests);
    }
    result
}

fn update_tray(app: &AppHandle, info: &TrayOverview) {
    let menu = app.state::<TrayMenuState>();
    let _ = menu
        .runtime
        .set_text(format!("Selected: {}", info.selected));
    let _ = menu.running.set_text(if info.running_targets.is_empty() {
        "Running targets: none".to_owned()
    } else {
        let names = info
            .running_targets
            .iter()
            .map(|name| bounded_label(name))
            .collect::<Vec<_>>()
            .join(", ");
        if info.other_running_count == 0 {
            format!("Running targets: {names}")
        } else {
            format!(
                "Running targets: {names}, +{} more",
                info.other_running_count
            )
        }
    });
    let _ = menu.agents.set_text(match info.agents {
        Some(count) => format!("Agents active: {count}"),
        None => "Agents: unavailable".to_owned(),
    });
    let _ = menu.approvals.set_text(match info.pending_approvals {
        Some(count) => format!("Approvals pending: {count}"),
        None => "Approvals: unavailable".to_owned(),
    });
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let _ = tray.set_tooltip(Some(format!("CodeMCP Desktop · {}", info.selected)));
    }
}

pub fn start_tray_observer(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut ticks = tokio::time::interval(Duration::from_secs(TRAY_REFRESH_SECS));
        loop {
            ticks.tick().await;
            if app
                .state::<LauncherLifecycle>()
                .quitting
                .load(Ordering::SeqCst)
            {
                break;
            }
            let info = overview(&app).await;
            update_tray(&app, &info);
        }
    });
}

pub struct LauncherLifecycle {
    quitting: AtomicBool,
    tray_available: AtomicBool,
}

impl Default for LauncherLifecycle {
    fn default() -> Self {
        Self {
            quitting: AtomicBool::new(false),
            tray_available: AtomicBool::new(false),
        }
    }
}

impl LauncherLifecycle {
    fn tray_available(&self) -> bool {
        self.tray_available.load(Ordering::SeqCst)
    }

    pub fn enable_tray(&self) {
        self.tray_available.store(true, Ordering::SeqCst);
    }
}

fn should_hide_on_close(quitting: bool, tray_available: bool) -> bool {
    !quitting && tray_available
}

pub fn show_main<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_window(MAIN_WINDOW_LABEL) {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        super::overlay::geometry::request(app);
    }
}

pub fn quit_desktop(app: &AppHandle) {
    let lifecycle = app.state::<LauncherLifecycle>();
    if lifecycle.quitting.swap(true, Ordering::SeqCst) {
        return;
    }
    // Native WebSurfaces are launcher-owned; Go runtime services survive exit.
    let _ = super::overlay::dispose(app);
    app.state::<NativeState>().surface_host().release_all();
    app.exit(0);
}

pub fn handle_window_event(event: &WindowEvent, app: &AppHandle) {
    if let WindowEvent::CloseRequested { api, .. } = event {
        let state = app.state::<LauncherLifecycle>();
        if should_hide_on_close(
            state.quitting.load(Ordering::SeqCst),
            state.tray_available(),
        ) {
            api.prevent_close();
            if let Some(window) = app.get_window(MAIN_WINDOW_LABEL) {
                let _ = window.hide();
                super::overlay::geometry::request(app);
            }
        }
    }
}

pub fn install_tray(app: &App) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "Open CodeMCP Desktop", true, None::<&str>)?;
    let status = MenuItem::with_id(
        app,
        "status",
        "Selected: not connected",
        false,
        None::<&str>,
    )?;
    let running = MenuItem::with_id(
        app,
        "running",
        "Running targets: unavailable",
        false,
        None::<&str>,
    )?;
    let agents = MenuItem::with_id(app, "agents", "Agents: unavailable", true, None::<&str>)?;
    let approvals = MenuItem::with_id(
        app,
        "approvals",
        "Approvals: unavailable",
        true,
        None::<&str>,
    )?;
    let runtime = MenuItem::with_id(app, "runtime", "Runtime details", true, None::<&str>)?;
    let latest = MenuItem::with_id(app, "latest", "Latest notification", true, None::<&str>)?;
    let stop = MenuItem::with_id(app, "stop", "Stop runtime…", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit Desktop", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[
            &open, &status, &running, &agents, &approvals, &runtime, &latest, &stop, &quit,
        ],
    )?;
    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .tooltip("CodeMCP Desktop · runtime not attached")
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => show_main(app),
            "runtime" => super::navigation::deliver_route(app, "/runtime"),
            "agents" => super::navigation::deliver_route(app, "/agents"),
            "approvals" => super::navigation::deliver_route(app, "/approvals"),
            "latest" => super::navigation::open_last_notification(app),
            "stop" => super::navigation::deliver_route(app, "/runtime"),
            "quit" => quit_desktop(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
            ) {
                show_main(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    app.manage(TrayMenuState {
        runtime: status,
        running,
        agents,
        approvals,
    });
    Ok(())
}

#[tauri::command]
pub fn desktop_quit(app: AppHandle) {
    quit_desktop(&app);
}

#[tauri::command]
pub fn desktop_show(app: AppHandle) -> Result<(), String> {
    let window = app
        .get_window(MAIN_WINDOW_LABEL)
        .ok_or("Desktop main window is unavailable")?;
    window.show().map_err(|error| error.to_string())?;
    window.unminimize().map_err(|error| error.to_string())?;
    window.set_focus().map_err(|error| error.to_string())?;
    super::overlay::geometry::request(&app);
    Ok(())
}

#[tauri::command]
pub fn desktop_hide(app: AppHandle) -> Result<(), String> {
    if !app.state::<LauncherLifecycle>().tray_available() {
        return Err("System tray is unavailable; Desktop remains open".to_owned());
    }
    app.get_window(MAIN_WINDOW_LABEL)
        .ok_or_else(|| "Desktop main window is unavailable".to_owned())?
        .hide()
        .map_err(|err| err.to_string())
}

#[tauri::command]
pub fn desktop_tray_available(state: tauri::State<'_, LauncherLifecycle>) -> bool {
    state.tray_available()
}

#[tauri::command]
pub fn desktop_startup_enabled(app: AppHandle) -> Result<bool, String> {
    app.autolaunch().is_enabled().map_err(|err| err.to_string())
}

#[tauri::command(rename_all = "snake_case")]
pub fn desktop_set_startup(app: AppHandle, enabled: bool) -> Result<bool, String> {
    let autostart = app.autolaunch();
    if enabled {
        autostart.enable().map_err(|err| err.to_string())?;
    } else {
        autostart.disable().map_err(|err| err.to_string())?;
    }
    autostart.is_enabled().map_err(|err| err.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn default_lifecycle_does_not_quit_or_manage_runtime() {
        let lifecycle = LauncherLifecycle::default();
        assert!(!lifecycle.quitting.load(Ordering::SeqCst));
        assert!(!lifecycle.tray_available());
        assert!(!should_hide_on_close(false, false));
        assert!(!should_hide_on_close(true, true));
        assert!(should_hide_on_close(false, true));
        lifecycle.enable_tray();
        assert!(lifecycle.tray_available());
    }

    #[test]
    fn tray_summary_only_counts_nonterminal_go_agents_and_pending_approvals() {
        assert_eq!(
            count_agents(&json!([
                {"state":"starting"}, {"state":"working"}, {"state":"idle"},
                {"state":"completion_pending"}, {"state":"completed"}, {"state":"cancelled"}
            ])),
            Some(4)
        );
        assert_eq!(
            count_approvals(&json!([
                {"status":"pending"}, {"status":"approved"},
                {"status":"pending"}, {"status":"denied"}
            ])),
            Some(2)
        );
        assert_eq!(count_approvals(&json!({"foo":"bar"})), None);
        assert_eq!(count_agents(&json!([])), Some(0));
    }

    #[test]
    fn tray_strings_escape_mnemonics_and_are_bounded() {
        assert_eq!(bounded_label("CodeMCP & Ubuntu"), "CodeMCP && Ubuntu");
        assert_eq!(bounded_label(&"x".repeat(200)).len(), 44);
    }
}
