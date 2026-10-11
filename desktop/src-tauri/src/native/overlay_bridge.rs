//! Typed, local-only bridge from the trusted Desktop shell to its owned overlay.
//! Actions return to the shell as presentation IDs; no approval or Go domain
//! authority is present in the overlay WebView.
use serde::{Deserialize, Serialize};
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Emitter, Manager, Webview};

#[cfg(windows)]
use super::geometry;
use super::{input, OVERLAY_WINDOW};

const MAX_FRAME_BYTES: usize = 32_000;
const MAX_SURFACES: usize = 12;
const MAX_OPTIONS: usize = 32;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Anchor {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OptionItem {
    id: String,
    label: String,
    description: Option<String>,
    shortcut: Option<String>,
    disabled: Option<bool>,
    destructive: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Surface {
    id: String,
    kind: String,
    title: String,
    description: Option<String>,
    options: Option<Vec<OptionItem>>,
    anchor: Option<Anchor>,
    dismissible: Option<bool>,
    review: Option<ApprovalReview>,
    toast_level: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalReview {
    request_id: String,
    tool: String,
    workspace: String,
    source: Option<String>,
    expires_at: Option<String>,
    error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Theme {
    scheme: String,
    mode: String,
    surface_transparency: f64,
    surface_blur: f64,
    reduced_motion: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Frame {
    session: String,
    revision: u64,
    surfaces: Vec<Surface>,
    theme: Theme,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Action {
    session: String,
    revision: u64,
    surface_id: String,
    action_id: String,
}

fn current_frame() -> &'static Mutex<Option<Frame>> {
    static STATE: OnceLock<Mutex<Option<Frame>>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(None))
}

fn token(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 96
        && s.bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
}

fn validate(frame: &Frame) -> Result<(), String> {
    let bytes = serde_json::to_vec(frame).map_err(|e| e.to_string())?;
    if bytes.len() > MAX_FRAME_BYTES
        || frame.surfaces.len() > MAX_SURFACES
        || !token(&frame.session)
    {
        return Err("native overlay frame exceeds limits".into());
    }
    if !matches!(frame.theme.scheme.as_str(), "light" | "dark")
        || !matches!(frame.theme.mode.as_str(), "standard" | "canvas")
        || !frame.theme.surface_transparency.is_finite()
        || !(0.0..=100.0).contains(&frame.theme.surface_transparency)
        || !frame.theme.surface_blur.is_finite()
        || !(0.0..=100.0).contains(&frame.theme.surface_blur)
    {
        return Err("invalid native overlay theme".into());
    }
    let mut ids = std::collections::HashSet::new();
    for surface in &frame.surfaces {
        if !token(&surface.id)
            || !ids.insert(surface.id.as_str())
            || !matches!(
                surface.kind.as_str(),
                "dialog" | "command" | "popover" | "menu" | "toast" | "tooltip"
            )
            || surface.title.len() > 250
            || surface.description.as_ref().is_some_and(|s| s.len() > 2000)
            || (surface.review.is_some() && surface.kind != "dialog")
            || surface.toast_level.as_ref().is_some_and(|level| {
                surface.kind != "toast"
                    || !matches!(
                        level.as_str(),
                        "info" | "success" | "warning" | "error" | "loading"
                    )
            })
        {
            return Err("invalid native overlay surface".into());
        }
        if let Some(review) = &surface.review {
            if review.request_id.is_empty()
                || review.tool.is_empty()
                || review.workspace.is_empty()
                || review.request_id.len() > 128
                || review.tool.len() > 180
                || review.workspace.len() > 180
                || review.source.as_ref().is_some_and(|s| s.len() > 160)
                || review.expires_at.as_ref().is_some_and(|s| s.len() > 80)
                || review.error.as_ref().is_some_and(|s| s.len() > 500)
            {
                return Err("invalid native overlay review".into());
            }
        }
        if matches!(surface.kind.as_str(), "popover" | "menu" | "tooltip")
            && surface.anchor.is_none()
        {
            return Err("anchored native overlay requires an anchor".into());
        }
        if let Some(anchor) = &surface.anchor {
            if ![anchor.x, anchor.y, anchor.width, anchor.height]
                .into_iter()
                .all(|n| n.is_finite() && n.abs() <= 100_000.0)
                || anchor.width < 0.0
                || anchor.height < 0.0
            {
                return Err("invalid native overlay anchor".into());
            }
        }
        let options = surface.options.as_deref().unwrap_or_default();
        if surface.kind == "tooltip"
            && (!options.is_empty()
                || surface.dismissible != Some(false)
                || surface
                    .anchor
                    .as_ref()
                    .is_none_or(|anchor| anchor.width == 0.0 || anchor.height == 0.0))
        {
            return Err("native tooltip cannot contain interactive controls".into());
        }
        if options.len() > MAX_OPTIONS {
            return Err("too many native overlay options".into());
        }
        let mut option_ids = std::collections::HashSet::new();
        for option in options {
            if !token(&option.id)
                || !option_ids.insert(option.id.as_str())
                || option.label.len() > 250
                || option.description.as_ref().is_some_and(|s| s.len() > 1000)
                || option.shortcut.as_ref().is_some_and(|s| s.len() > 30)
            {
                return Err("invalid native overlay option".into());
            }
        }
    }
    Ok(())
}

fn shell_only(webview: &Webview) -> Result<(), String> {
    if webview.label() == "shell" && webview.window().label() == "main" {
        Ok(())
    } else {
        Err("native overlay commands require the trusted Desktop shell".into())
    }
}

fn overlay_only(webview: &Webview) -> Result<(), String> {
    if webview.label() == OVERLAY_WINDOW && webview.window().label() == OVERLAY_WINDOW {
        Ok(())
    } else {
        Err("native overlay action requires the isolated overlay WebView".into())
    }
}

pub fn reset() {
    if let Ok(mut frame) = current_frame().lock() {
        *frame = None;
    }
}

#[tauri::command]
pub async fn desktop_overlay_host_ready(app: AppHandle, webview: Webview) -> Result<(), String> {
    overlay_only(&webview)?;
    app.emit_to("shell", "codemcp:native-overlay:ready", ())
        .map_err(|e| e.to_string())
}

pub fn desktop_overlay_host_present_sync(
    app: AppHandle,
    webview: Webview,
    frame: Frame,
) -> Result<(), String> {
    shell_only(&webview)?;
    validate(&frame)?;
    if frame.surfaces.is_empty() {
        return Err("empty native overlay presentations must be dismissed".into());
    }
    if !super::status(&app).prepared {
        return Err("native overlay host is not prepared".into());
    }
    #[cfg(windows)]
    geometry::synchronize(&app)?;
    // A modal or command overlay blocks its entire owner. Anchored content
    // starts click-through until the renderer reports measured regions.
    let modal = frame
        .surfaces
        .iter()
        .any(|surface| matches!(surface.kind.as_str(), "dialog" | "command"));
    let was_modal = current_frame()
        .lock()
        .map_err(|_| "overlay frame lock poisoned")?
        .as_ref()
        .is_some_and(|previous| {
            previous
                .surfaces
                .iter()
                .any(|surface| matches!(surface.kind.as_str(), "dialog" | "command"))
        });
    #[cfg(windows)]
    let already_visible = input::native_visible(&app)?;
    #[cfg(not(windows))]
    let already_visible = false;
    // A passive-to-passive update (hovering the next sidebar item, scrolling,
    // refreshing toast text) must keep its existing native paint region until
    // the React renderer supplies the next measured regions. Clearing to an
    // empty Win32 region here would briefly make every tooltip/toast vanish.
    if modal || was_modal || !already_visible {
        input::set_mode(
            &app,
            if modal {
                input::InputMode::Modal
            } else {
                input::InputMode::Passthrough
            },
        )?;
    }
    let encoded = serde_json::to_string(&frame).map_err(|e| e.to_string())?;
    let overlay = app
        .get_webview(OVERLAY_WINDOW)
        .ok_or("native overlay unavailable")?;
    overlay
        .eval(format!("window.__codemcpOverlayReceive?.({encoded});"))
        .map_err(|e| e.to_string())?;

    {
        let mut guard = current_frame()
            .lock()
            .map_err(|_| "overlay frame lock poisoned")?;
        *guard = Some(frame);
    }
    #[cfg(windows)]
    {
        // Refreshing a countdown/error or switching stacked dialogs must not
        // reactivate and steal focus when the native overlay is already open.
        // Already inspected the real Win32 WS_VISIBLE state before changing
        // the native region; do not consult Tauri's cached visibility.
        if was_modal && !modal {
            // An approval may resolve while a passive toast is still active.
            // Restore the original ChatGPT focus without hiding the toast.
            let _ = input::restore(&app);
        }
        if modal && !was_modal {
            // A request may arrive while a passive notification already
            // occupies the owned window. Escalate to a focused modal even
            // though the native HWND is already visible.
            if let Err(error) = input::activate(&app) {
                reset();
                let _ = input::deactivate(&app);
                return Err(error);
            }
        } else if !already_visible {
            let result = if modal {
                input::activate(&app).map(|_| ())
            } else {
                input::show_passive(&app)
            };
            if let Err(error) = result {
                reset();
                let _ = input::deactivate(&app);
                return Err(error);
            }
        }
    }
    Ok(())
}

// Tauri executes synchronous commands on the Win32 UI thread. The
// presentation path waits on geometry/input mutexes also used by background
// workers that dispatch back to that thread. Run the command on an async
// executor instead, preserving the synchronous helper for smoke verification.
#[tauri::command]
pub async fn desktop_overlay_host_present(
    app: AppHandle,
    webview: Webview,
    frame: Frame,
) -> Result<(), String> {
    desktop_overlay_host_present_sync(app, webview, frame)
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Rendered {
    session: String,
    revision: u64,
    surface_ids: Vec<String>,
}

/// Called only by the bundled overlay React renderer once the actual Radix
/// portals exist and the owned native window is visible in the compositor.
/// Evaluating JavaScript alone does NOT mean the user can review a request.
#[tauri::command(rename_all = "camelCase")]
pub async fn desktop_overlay_host_rendered(
    app: AppHandle,
    webview: Webview,
    session: String,
    revision: u64,
    surface_ids: Vec<String>,
) -> Result<(), String> {
    overlay_only(&webview)?;
    if !input::native_visible(&app)? {
        return Err("native overlay is not visible".into());
    }
    {
        let guard = current_frame()
            .lock()
            .map_err(|_| "overlay frame lock poisoned")?;
        let frame = guard.as_ref().ok_or("no active native overlay")?;
        if frame.session != session
            || frame.revision != revision
            || frame.surfaces.len() != surface_ids.len()
            || !frame
                .surfaces
                .iter()
                .map(|surface| surface.id.as_str())
                .eq(surface_ids.iter().map(String::as_str))
        {
            return Err("stale native overlay presentation confirmation".into());
        }
    }
    app.emit_to(
        "shell",
        "codemcp:native-overlay:rendered",
        Rendered {
            session,
            revision,
            surface_ids,
        },
    )
    .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn desktop_overlay_host_regions(
    app: AppHandle,
    webview: Webview,
    session: String,
    revision: u64,
    regions: Vec<input::InputRect>,
) -> Result<(), String> {
    overlay_only(&webview)?;
    input::validate_regions(&regions)?;
    let modal = {
        let guard = current_frame()
            .lock()
            .map_err(|_| "overlay frame lock poisoned")?;
        let frame = guard.as_ref().ok_or("no active native overlay")?;
        if frame.session != session || frame.revision != revision {
            return Err("stale overlay hit-region update".into());
        }
        frame
            .surfaces
            .iter()
            .any(|s| matches!(s.kind.as_str(), "dialog" | "command"))
    };
    input::set_mode(
        &app,
        if modal {
            input::InputMode::Modal
        } else {
            input::InputMode::Regions(regions)
        },
    )
}

pub fn desktop_overlay_host_action_sync(
    app: AppHandle,
    webview: Webview,
    action: Action,
) -> Result<(), String> {
    overlay_only(&webview)?;
    {
        let guard = current_frame()
            .lock()
            .map_err(|_| "overlay frame lock poisoned")?;
        let frame = guard.as_ref().ok_or("no active native overlay")?;
        if frame.session != action.session || frame.revision != action.revision {
            return Err("stale native overlay action".into());
        }
        let surface = frame
            .surfaces
            .iter()
            .find(|s| s.id == action.surface_id)
            .ok_or("unknown native overlay surface")?;
        if action.action_id != "dismiss" {
            if !surface
                .options
                .as_deref()
                .unwrap_or_default()
                .iter()
                .any(|o| o.id == action.action_id && o.disabled != Some(true))
            {
                return Err("unknown native overlay action".into());
            }
        } else if surface.dismissible == Some(false) {
            return Err("native overlay cannot be dismissed".into());
        }
    }
    app.emit_to("shell", "codemcp:native-overlay:action", action)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn desktop_overlay_host_action(
    app: AppHandle,
    webview: Webview,
    action: Action,
) -> Result<(), String> {
    desktop_overlay_host_action_sync(app, webview, action)
}

pub fn desktop_overlay_host_dismiss_sync(app: AppHandle, webview: Webview) -> Result<(), String> {
    shell_only(&webview)?;
    reset();
    #[cfg(windows)]
    input::deactivate(&app)?;
    if app.get_window(OVERLAY_WINDOW).is_some() {
        input::set_mode(&app, input::InputMode::Passthrough)?;
    }
    Ok(())
}

#[tauri::command]
pub async fn desktop_overlay_host_dismiss(app: AppHandle, webview: Webview) -> Result<(), String> {
    desktop_overlay_host_dismiss_sync(app, webview)
}

#[tauri::command]
pub async fn desktop_overlay_host_focus(app: AppHandle, webview: Webview) -> Result<(), String> {
    shell_only(&webview)?;
    if current_frame()
        .lock()
        .map_err(|_| "overlay frame lock poisoned")?
        .is_none()
    {
        return Err("native overlay is not active".into());
    }
    #[cfg(windows)]
    input::activate(&app)?;
    #[cfg(not(windows))]
    let _ = app;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn empty_frame() -> Frame {
        Frame {
            session: "session-1".into(),
            revision: 3,
            surfaces: vec![],
            theme: Theme {
                scheme: "dark".into(),
                mode: "canvas".into(),
                surface_transparency: 24.0,
                surface_blur: 50.0,
                reduced_motion: false,
            },
        }
    }

    #[test]
    fn rejects_unknown_kind_duplicate_surface_and_large_payload() {
        let mut frame = empty_frame();
        assert!(validate(&frame).is_ok());
        frame.surfaces.push(Surface {
            id: "a".into(),
            kind: "dialog".into(),
            title: "Example".into(),
            description: None,
            options: None,
            anchor: None,
            dismissible: None,
            review: None,
            toast_level: None,
        });
        assert!(validate(&frame).is_ok());
        frame.surfaces.push(frame.surfaces[0].clone());
        assert!(validate(&frame).is_err());
        frame.surfaces.pop();
        frame.surfaces[0].kind = "javascript".into();
        assert!(validate(&frame).is_err());
        frame.surfaces[0].kind = "dialog".into();
        frame.surfaces[0].title = "x".repeat(MAX_FRAME_BYTES);
        assert!(validate(&frame).is_err());
    }

    #[test]
    fn rejects_invalid_anchor_and_untrusted_tokens() {
        let mut frame = empty_frame();
        frame.session = "../session".into();
        assert!(validate(&frame).is_err());
        frame.session = "safe".into();
        frame.surfaces.push(Surface {
            id: "menu".into(),
            kind: "menu".into(),
            title: "Menu".into(),
            description: None,
            options: None,
            anchor: None,
            dismissible: Some(true),
            review: None,
            toast_level: None,
        });
        assert!(validate(&frame).is_err());
        frame.surfaces[0].anchor = Some(Anchor {
            x: 0.0,
            y: 0.0,
            width: f64::NAN,
            height: 1.0,
        });
        assert!(validate(&frame).is_err());
    }

    #[test]
    fn approval_review_rejects_invalid_content_and_non_dialog_kinds() {
        let mut frame = empty_frame();
        let mut surface = Surface {
            id: "approval".into(),
            kind: "dialog".into(),
            title: "Request".into(),
            description: None,
            options: Some(vec![OptionItem {
                id: "approve".into(),
                label: "Approve".into(),
                description: None,
                shortcut: None,
                disabled: Some(false),
                destructive: None,
            }]),
            anchor: None,
            dismissible: Some(true),
            review: Some(ApprovalReview {
                request_id: "req-123".into(),
                tool: "config_set".into(),
                workspace: "ws-123".into(),
                source: Some("tunnel".into()),
                expires_at: Some("2030-01-01T00:00:00Z".into()),
                error: None,
            }),
            toast_level: None,
        };
        frame.surfaces.push(surface.clone());
        assert!(validate(&frame).is_ok());
        surface.kind = "command".into();
        frame.surfaces[0] = surface.clone();
        assert!(validate(&frame).is_err());
        surface.kind = "dialog".into();
        surface.review.as_mut().unwrap().request_id.clear();
        frame.surfaces[0] = surface.clone();
        assert!(validate(&frame).is_err());
        surface.review.as_mut().unwrap().request_id = "req-123".into();
        surface.review.as_mut().unwrap().error = Some("x".repeat(501));
        frame.surfaces[0] = surface;
        assert!(validate(&frame).is_err());
    }

    #[test]
    fn passive_toast_metadata_is_bounded_and_cannot_carry_approval_details() {
        let mut frame = empty_frame();
        frame.surfaces.push(Surface {
            id: "native-sonner-1".into(),
            kind: "toast".into(),
            title: "Runtime synchronizing".into(),
            description: None,
            options: Some(vec![OptionItem {
                id: "action".into(),
                label: "Retry".into(),
                description: None,
                shortcut: None,
                disabled: None,
                destructive: None,
            }]),
            anchor: None,
            dismissible: Some(true),
            review: None,
            toast_level: Some("info".into()),
        });
        assert!(validate(&frame).is_ok());
        frame.surfaces[0].toast_level = Some("javascript".into());
        assert!(validate(&frame).is_err());
        frame.surfaces[0].toast_level = Some("info".into());
        frame.surfaces[0].review = Some(ApprovalReview {
            request_id: "req".into(),
            tool: "config".into(),
            workspace: "ws".into(),
            source: None,
            expires_at: None,
            error: None,
        });
        assert!(validate(&frame).is_err());
        frame.surfaces[0].review = None;
        frame.surfaces[0].title = "đ".repeat(150);
        assert!(validate(&frame).is_err());
    }

    #[test]
    fn tooltip_must_be_anchored_and_cannot_expose_actions_or_approval() {
        let mut frame = empty_frame();
        frame.surfaces.push(Surface {
            id: "native-tooltip-1".into(),
            kind: "tooltip".into(),
            title: "OpenAI Workspace".into(),
            description: None,
            options: None,
            anchor: Some(Anchor {
                x: 54.0,
                y: 120.0,
                width: 132.0,
                height: 29.0,
            }),
            dismissible: Some(false),
            review: None,
            toast_level: None,
        });
        assert!(validate(&frame).is_ok());
        frame.surfaces[0].anchor = None;
        assert!(validate(&frame).is_err());
        frame.surfaces[0].anchor = Some(Anchor {
            x: 54.0,
            y: 120.0,
            width: 0.0,
            height: 29.0,
        });
        assert!(validate(&frame).is_err());
        frame.surfaces[0].anchor.as_mut().unwrap().width = 132.0;
        frame.surfaces[0].dismissible = Some(true);
        assert!(validate(&frame).is_err());
        frame.surfaces[0].dismissible = Some(false);
        frame.surfaces[0].options = Some(vec![OptionItem {
            id: "approve".into(),
            label: "Approve".into(),
            description: None,
            shortcut: None,
            disabled: None,
            destructive: None,
        }]);
        assert!(validate(&frame).is_err());
    }
}
