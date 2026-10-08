use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    App, AppHandle, Manager, Runtime, WindowEvent,
};
use tauri_plugin_autostart::ManagerExt as AutostartExt;

use super::{state::NativeState, MAIN_WINDOW_LABEL};

pub struct LauncherLifecycle {
    quitting: AtomicBool,
}

impl Default for LauncherLifecycle {
    fn default() -> Self {
        Self {
            quitting: AtomicBool::new(false),
        }
    }
}

pub fn show_main<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_window(MAIN_WINDOW_LABEL) {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

pub fn quit_desktop(app: &AppHandle) {
    let lifecycle = app.state::<LauncherLifecycle>();
    if lifecycle.quitting.swap(true, Ordering::SeqCst) {
        return;
    }
    // Native WebSurfaces are launcher-owned; Go runtime services survive exit.
    app.state::<NativeState>().surface_host().release_all();
    app.exit(0);
}

pub fn handle_window_event(event: &WindowEvent, app: &AppHandle) {
    if let WindowEvent::CloseRequested { api, .. } = event {
        if !app.state::<LauncherLifecycle>().quitting.load(Ordering::SeqCst) {
            api.prevent_close();
            if let Some(window) = app.get_window(MAIN_WINDOW_LABEL) {
                let _ = window.hide();
            }
        }
    }
}

pub fn install_tray(app: &App) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "Open CodeMCP Desktop", true, None::<&str>)?;
    let runtime = MenuItem::with_id(app, "runtime", "Runtime details", true, None::<&str>)?;
    let latest = MenuItem::with_id(app, "latest", "Latest notification", true, None::<&str>)?;
    let stop = MenuItem::with_id(app, "stop", "Stop runtime…", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit Desktop", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &runtime, &latest, &stop, &quit])?;
    let mut builder = TrayIconBuilder::with_id("codemcp-desktop")
        .menu(&menu)
        .tooltip("CodeMCP Desktop · runtime not attached")
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => show_main(app),
            "runtime" => super::navigation::deliver_route(app, "/runtime"),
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
    Ok(())
}

#[tauri::command]
pub fn desktop_quit(app: AppHandle) {
    quit_desktop(&app);
}

#[tauri::command]
pub fn desktop_show(app: AppHandle) {
    show_main(&app);
}

#[tauri::command]
pub fn desktop_hide(app: AppHandle) {
    if let Some(window) = app.get_window(MAIN_WINDOW_LABEL) {
        let _ = window.hide();
    }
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

    #[test]
    fn default_lifecycle_does_not_quit_or_manage_runtime() {
        let lifecycle = LauncherLifecycle::default();
        assert!(!lifecycle.quitting.load(Ordering::SeqCst));
    }
}
