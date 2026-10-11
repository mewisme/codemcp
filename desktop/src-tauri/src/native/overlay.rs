//! Launcher-owned native overlay host. Geometry and interactive routing stay
//! disabled until their native contracts are independently validated.
//! No remote WebView is allowed to address this host through Tauri capabilities.

use serde::Serialize;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Mutex, OnceLock,
};
use tauri::{AppHandle, Manager};

#[cfg(target_os = "windows")]
use tauri::{WebviewUrl, WebviewWindowBuilder};

#[path = "overlay_bridge.rs"]
pub mod bridge;
#[path = "overlay_geometry.rs"]
pub mod geometry;
#[path = "overlay_input.rs"]
pub mod input;

pub const OVERLAY_WINDOW: &str = "native-overlay";
#[cfg(any(test, target_os = "windows"))]
pub const OVERLAY_WEBVIEW: &str = OVERLAY_WINDOW;

fn host_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

static DISPOSAL_PENDING: AtomicBool = AtomicBool::new(false);

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum OverlayHostAvailability {
    Unsupported,
    Available,
}

#[derive(Debug, Serialize)]
pub struct OverlayHostStatus {
    pub availability: OverlayHostAvailability,
    pub prepared: bool,
}

pub fn status<R: tauri::Runtime>(app: &AppHandle<R>) -> OverlayHostStatus {
    OverlayHostStatus {
        availability: availability(),
        prepared: app.get_window(OVERLAY_WINDOW).is_some()
            && !DISPOSAL_PENDING.load(Ordering::Acquire),
    }
}

pub fn availability() -> OverlayHostAvailability {
    // Emergency escape hatch for a machine whose WebView2/window-manager
    // integration is misbehaving. The Desktop retains its trusted React
    // approval dialogs when the native host is disabled at process startup.
    if cfg!(target_os = "windows") && !native_overlay_disabled() {
        OverlayHostAvailability::Available
    } else {
        OverlayHostAvailability::Unsupported
    }
}

fn native_overlay_disabled() -> bool {
    std::env::var("CODEMCP_DESKTOP_DISABLE_NATIVE_OVERLAY")
        .is_ok_and(|value| matches!(value.to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
}

#[cfg(any(test, target_os = "windows"))]
fn is_trusted_overlay_url(url: &tauri::Url, dev_origin: Option<&tauri::Url>) -> bool {
    url.path() == "/overlay.html"
        && ((url.scheme() == "tauri" && url.host_str() == Some("localhost"))
            || (url.scheme() == "http" && url.host_str() == Some("tauri.localhost"))
            || (cfg!(debug_assertions)
                && dev_origin.is_some_and(|dev| url.origin() == dev.origin())))
}

/// Prepare one initially-hidden, parent-owned native surface. The UI is only
/// bundled local HTML, with no remote navigation or Tauri command capability.
/// The host stays hidden until geometry and input routing can safely expose it.
#[cfg(target_os = "windows")]
pub fn prepare(app: &AppHandle) -> Result<OverlayHostStatus, String> {
    if availability() != OverlayHostAvailability::Available {
        return Err("native overlays are disabled for this Desktop process".into());
    }
    // Creating a WebviewWindow may synchronously wait for the UI thread.
    // Never block that thread waiting for a worker's host mutex: return a
    // recoverable busy error and let the shell retry its latest state.
    let _guard = host_lock()
        .try_lock()
        .map_err(|_| "native overlay host is busy")?;
    // Window::destroy dispatches to the Tauri event loop; it may remain
    // registered until the loop processes Destroyed. Never return a doomed
    // window as prepared or create a replacement with the same label yet.
    if DISPOSAL_PENDING.load(Ordering::Acquire) && app.get_window(OVERLAY_WINDOW).is_some() {
        return Err("native overlay disposal is still in progress".into());
    }
    DISPOSAL_PENDING.store(false, Ordering::Release);
    if app.get_window(OVERLAY_WINDOW).is_some() {
        // The trusted shell may have reloaded after the overlay WebView was
        // created. Re-emit readiness rather than waiting for a one-shot event
        // that already occurred before the shell installed its listener.
        if let Some(overlay) = app.get_webview(OVERLAY_WINDOW) {
            overlay
                .eval("window.__codemcpOverlaySignalReady?.()")
                .map_err(|error| error.to_string())?;
        }
        return Ok(status(app));
    }
    let main = app.get_window("main").ok_or("main window unavailable")?;
    let dev_origin = app.config().build.dev_url.clone();
    let data_dir = app
        .path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())?
        .join("webviews")
        .join("native-overlay");
    let builder =
        WebviewWindowBuilder::new(app, OVERLAY_WINDOW, WebviewUrl::App("overlay.html".into()))
            .data_directory(data_dir)
            .title("CodeMCP overlay")
            .decorations(false)
            .shadow(false)
            .transparent(true)
            .skip_taskbar(true)
            .resizable(false)
            .focused(false)
            .visible(false)
            .inner_size(1.0, 1.0)
            .owner_raw(main.hwnd().map_err(|error| error.to_string())?)
            .on_navigation(move |url| is_trusted_overlay_url(url, dev_origin.as_ref()));
    builder.build().map_err(|error| error.to_string())?;
    if let Err(error) = input::refresh(app) {
        if let Some(window) = app.get_window(OVERLAY_WINDOW) {
            let _ = window.destroy();
        }
        return Err(error);
    }
    geometry::request(app);
    Ok(status(app))
}

#[cfg(not(target_os = "windows"))]
pub fn prepare(_app: &AppHandle) -> Result<OverlayHostStatus, String> {
    Err("native overlay host is not supported on this platform".into())
}

pub fn dispose(app: &AppHandle) -> Result<(), String> {
    let _guard = host_lock()
        .try_lock()
        .map_err(|_| "native overlay host is busy")?;
    if let Some(window) = app.get_window(OVERLAY_WINDOW) {
        bridge::reset();
        #[cfg(windows)]
        let _ = input::deactivate(app);
        input::reset(app);
        DISPOSAL_PENDING.store(true, Ordering::Release);
        if let Err(error) = window.destroy() {
            DISPOSAL_PENDING.store(false, Ordering::Release);
            return Err(error.to_string());
        }
    } else {
        input::reset(app);
        DISPOSAL_PENDING.store(false, Ordering::Release);
    }
    Ok(())
}

#[tauri::command]
pub fn desktop_overlay_host_status(app: AppHandle) -> OverlayHostStatus {
    status(&app)
}

#[tauri::command]
pub async fn desktop_overlay_host_prepare(app: AppHandle) -> Result<OverlayHostStatus, String> {
    // Creating a WebviewWindow can synchronously dispatch to the Win32 UI
    // thread. A sync Tauri command runs on that same thread and can deadlock
    // with a background geometry worker holding a native mutex.
    prepare(&app)
}

#[tauri::command]
pub async fn desktop_overlay_host_dispose(app: AppHandle) -> Result<(), String> {
    dispose(&app)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_names_are_distinct_from_authentication_webviews() {
        assert_ne!(OVERLAY_WINDOW, "main");
        assert_ne!(OVERLAY_WEBVIEW, "shell");
        assert_ne!(OVERLAY_WEBVIEW, "primary");
    }

    #[test]
    fn platform_availability_is_explicit() {
        assert_eq!(
            availability() == OverlayHostAvailability::Available,
            cfg!(windows) && !native_overlay_disabled()
        );
    }

    #[test]
    fn overlay_webview_refuses_remote_and_unrelated_navigation() {
        for accepted in [
            "tauri://localhost/overlay.html",
            "http://tauri.localhost/overlay.html",
        ] {
            assert!(
                is_trusted_overlay_url(&tauri::Url::parse(accepted).unwrap(), None),
                "{accepted}"
            );
        }
        for rejected in [
            "https://example.com/overlay.html",
            "http://example.com/overlay.html",
            "http://localhost:1420/admin",
            "tauri://localhost/index.html",
            "javascript:alert(1)",
        ] {
            assert!(
                !is_trusted_overlay_url(&tauri::Url::parse(rejected).unwrap(), None),
                "{rejected}"
            );
        }
        let dev = tauri::Url::parse("http://localhost:1420").unwrap();
        assert_eq!(
            is_trusted_overlay_url(
                &tauri::Url::parse("http://localhost:1420/overlay.html").unwrap(),
                Some(&dev),
            ),
            cfg!(debug_assertions)
        );
        assert!(!is_trusted_overlay_url(
            &tauri::Url::parse("http://localhost:1421/overlay.html").unwrap(),
            Some(&dev),
        ));
    }
}
