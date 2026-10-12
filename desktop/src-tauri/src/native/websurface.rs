use std::{
    collections::{HashMap, HashSet, VecDeque},
    error::Error,
    io,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex,
    },
    time::{Duration, Instant},
};

use async_trait::async_trait;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{
    utils::config::Color, webview::Webview, AppHandle, LogicalPosition, LogicalSize, Manager,
    Position, Rect, Size, Url, Window,
};

#[cfg(target_os = "windows")]
use tauri::{
    webview::{NewWindowResponse, WebviewBuilder},
    WebviewUrl,
};
#[cfg(target_os = "windows")]
use webview2_com::{CallDevToolsProtocolMethodCompletedHandler, CoTaskMemPWSTR};

use crate::protocol::{
    validate_id, CallbackHandler, ErrorCode, HostCapabilities, ProtocolError, SurfaceCapabilities,
};

pub const PRIMARY_SURFACE: &str = "surface-primary";
pub const CHILD_SURFACE_ONE: &str = "surface-child-1";
pub const CHILD_SURFACE_TWO: &str = "surface-child-2";
const MAX_PRODUCTION_SURFACES: usize = 8;
const MAX_KNOWN_RUNTIME_AGENTS: usize = 256;
const MAX_SURFACE_URL_BYTES: usize = 8 * 1024;
const MAX_SURFACE_EXPRESSION_BYTES: usize = 32 * 1024;
const MAX_SURFACE_RESULT_BYTES: usize = 40 * 1024;
// A compressed wallpaper thumbnail is mirrored into the primary WebView so
// Canvas does not depend on cross-WebView HWND transparency.
const MAX_CANVAS_WALLPAPER_BYTES: usize = 1_250_000;
const CANVAS_WALLPAPER_PREFIX: &str = "data:image/webp;base64,";
const MAX_SURFACE_COORDINATE: f64 = 65_536.0;
const MAX_SURFACE_DIMENSION: f64 = 32_768.0;
// Managed-agent browsers require a full layout viewport even when no React
// OpenAI Workspace panel is mounted to display them.
const BACKGROUND_SURFACE_WIDTH: f64 = 1024.0;
const BACKGROUND_SURFACE_HEIGHT: f64 = 768.0;
// A native WebView2 child can continue processing a managed browser turn
// without an OpenAI Workspace React component. Keep its controller visible
// but park it outside the parent's clipped client area when not presented.
// Calling Webview::hide() marks the browser as invisible and can throttle
// its timers and page lifecycle while a background agent is sending a prompt.
const BACKGROUND_SURFACE_MARGIN: f64 = 64.0;
const SURFACE_CREATE_CALLBACK: &str = "surface.create";
const SURFACE_NAVIGATE_CALLBACK: &str = "surface.navigate";
const SURFACE_EVALUATE_CALLBACK: &str = "surface.evaluate";
const SCREENSHOT_OPEN: &str = "surface.screenshot.open";
const SCREENSHOT_CHUNK: &str = "surface.screenshot.chunk";
const SCREENSHOT_CLOSE: &str = "surface.screenshot.close";
const SCREENSHOT_CHUNK_SIZE: usize = 16 * 1024;
const SCREENSHOT_MAX_BASE64: usize = 32 * 1024 * 1024;
const SCREENSHOT_TTL: Duration = Duration::from_secs(90);
const SCREENSHOT_MAX_TRANSFERS: usize = 3;
const SURFACE_CLOSE_CALLBACK: &str = "surface.close";
const SURFACE_FOCUS_CALLBACK: &str = "surface.focus";
const SURFACE_VISIBILITY_CALLBACK: &str = "surface.visibility";
const PROFILE_LOGIN_PREPARE_CALLBACK: &str = "profile.login.prepare";
const PROFILE_LOGIN_VERIFY_CALLBACK: &str = "profile.login.verify";
const PROFILE_LOGOUT_CALLBACK: &str = "profile.logout";
const PRIMARY_HOME_URL: &str = "https://chatgpt.com/";
const APPEARANCE_BOOTSTRAP: &str = include_str!("canvas_appearance.js");
const SLASH_PROMPT_BOOTSTRAP: &str = include_str!("slash_prompt_bridge.js");

pub type SurfaceResult<T> = Result<T, Box<dyn Error>>;

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct SurfaceBounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

// Numeric geometry only: diagnostics must never return WebView document content,
// browsing URLs, DOM selectors or user/session identifiers.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SurfaceViewport {
    pub width: f64,
    pub height: f64,
    pub device_pixel_ratio: f64,
    pub document_width: f64,
    pub document_height: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct SurfaceGeometrySnapshot {
    pub bounds: SurfaceBounds,
    pub window_scale: f64,
    pub native_visible: bool,
    pub viewport: Option<SurfaceViewport>,
}

fn surface_rect(bounds: SurfaceBounds) -> Rect {
    Rect {
        position: Position::Logical(LogicalPosition::new(bounds.x, bounds.y)),
        size: Size::Logical(LogicalSize::new(bounds.width, bounds.height)),
    }
}

// The owner reports CSS/logical coordinates while WRY reports physical
// WebView2 bounds. Compare in device pixels to avoid false positives on
// fractional DPI scales and preserve negative positions for parked surfaces.
fn native_bounds_differ(requested: SurfaceBounds, actual: Rect, scale: f64) -> bool {
    if !scale.is_finite() || scale <= 0.0 {
        return true;
    }
    let target = surface_rect(requested);
    let expected_position = target.position.to_physical::<i32>(scale);
    let expected_size = target.size.to_physical::<u32>(scale);
    let actual_position = actual.position.to_physical::<i32>(scale);
    let actual_size = actual.size.to_physical::<u32>(scale);
    (i64::from(expected_position.x) - i64::from(actual_position.x)).abs() > 2
        || (i64::from(expected_position.y) - i64::from(actual_position.y)).abs() > 2
        || (i64::from(expected_size.width) - i64::from(actual_size.width)).abs() > 2
        || (i64::from(expected_size.height) - i64::from(actual_size.height)).abs() > 2
}

fn parked_surface_bounds() -> SurfaceBounds {
    SurfaceBounds {
        x: -BACKGROUND_SURFACE_WIDTH - BACKGROUND_SURFACE_MARGIN,
        y: -BACKGROUND_SURFACE_HEIGHT - BACKGROUND_SURFACE_MARGIN,
        width: BACKGROUND_SURFACE_WIDTH,
        height: BACKGROUND_SURFACE_HEIGHT,
    }
}

#[derive(Debug, Default)]
struct SurfacePresentation {
    bounds: Option<SurfaceBounds>,
    requested: bool,
    presented: bool,
}

impl SurfacePresentation {
    // Layout commands may arrive before a surface is made visible. Cache
    // them without accidentally bringing a parked browser over the shell.
    fn update_bounds(&mut self, bounds: SurfaceBounds) -> Option<SurfaceBounds> {
        self.bounds = Some(bounds);
        self.presented.then_some(bounds)
    }

    fn transition(&mut self, presented: bool) -> SurfaceBounds {
        self.requested = presented;
        self.presented = presented;
        if presented {
            self.bounds.unwrap_or_else(parked_surface_bounds)
        } else {
            parked_surface_bounds()
        }
    }
}

#[cfg(target_os = "windows")]
#[derive(Debug, Default)]
struct PresentationState {
    route_active: bool,
    surfaces: HashMap<String, SurfacePresentation>,
}

pub trait NativeWebSurfaceAdapter: Send + Sync {
    fn supported(&self) -> bool;
    // Non-native test adapters may not expose controller presence.
    fn is_attached(&self, _label: &str) -> bool {
        true
    }
    fn create(&self, label: &str, primary: bool) -> SurfaceResult<()>;
    fn close(&self, label: &str) -> SurfaceResult<()>;
    fn clear_all_browsing_data(&self, label: &str) -> SurfaceResult<()>;
    fn set_bounds(&self, label: &str, bounds: SurfaceBounds) -> SurfaceResult<()>;
    /// Reapply a presented WebView's geometry only when the native controller
    /// no longer matches the React-owned logical rectangle. Parked agents
    /// must never be brought onscreen by a background reconciliation.
    fn reconcile_bounds(&self, _label: &str, _bounds: SurfaceBounds) -> SurfaceResult<bool> {
        Ok(false)
    }
    fn set_visible(&self, label: &str, visible: bool) -> SurfaceResult<()>;
    /// The shell route, not an asynchronous child WebView callback, decides
    /// whether any managed browser may be physically presented onscreen.
    fn set_route_active(&self, _active: bool) -> SurfaceResult<()> {
        Ok(())
    }
    fn focus(&self, label: &str) -> SurfaceResult<()>;
    fn navigate(&self, label: &str, url: Url) -> SurfaceResult<()>;
    fn current_url(&self, _label: &str) -> SurfaceResult<Url> {
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "surface URL inspection unavailable",
        )
        .into())
    }
    fn evaluate(&self, label: &str, script: &str) -> SurfaceResult<String>;
    fn snapshot_geometry(&self, _label: &str) -> SurfaceResult<Option<SurfaceGeometrySnapshot>> {
        Ok(None)
    }
    fn devtools(&self, _label: &str, _method: &str, _params: &str) -> SurfaceResult<String> {
        Err(io::Error::new(io::ErrorKind::Unsupported, "DevTools unavailable").into())
    }
    fn set_preferred_color_scheme(&self, label: &str, theme: &str) -> SurfaceResult<()>;
    fn set_canvas_transparent(&self, label: &str, enabled: bool, theme: &str) -> SurfaceResult<()>;
}

#[derive(Clone)]
pub struct TauriChildWebviewAdapter {
    app: AppHandle,
    #[cfg(target_os = "windows")]
    window: Window,
    #[cfg(target_os = "windows")]
    profile_root: PathBuf,
    #[cfg(target_os = "windows")]
    presentations: Arc<Mutex<PresentationState>>,
}

impl TauriChildWebviewAdapter {
    pub fn new(app: AppHandle, window: Window, profile_root: PathBuf) -> Self {
        #[cfg(not(target_os = "windows"))]
        let _ = (&window, &profile_root);

        Self {
            app,
            #[cfg(target_os = "windows")]
            window,
            #[cfg(target_os = "windows")]
            profile_root,
            #[cfg(target_os = "windows")]
            presentations: Arc::new(Mutex::new(PresentationState::default())),
        }
    }

    /// Route, size, and visibility updates can be emitted from unrelated
    /// async IPC handlers. Record the latest desired placement under a short
    /// mutex, then apply it on the Tauri UI thread without that mutex held.
    /// Reading state inside the callback means delayed/stale commands cannot
    /// resurrect a WebView after the shell changed routes.
    #[cfg(target_os = "windows")]
    fn schedule_placement(&self, label: &str, ensure_visible: bool) -> SurfaceResult<()> {
        let app = self.app.clone();
        let presentations = self.presentations.clone();
        let label = label.to_owned();
        self.app.run_on_main_thread(move || {
            let placement = {
                let Ok(state) = presentations.lock() else {
                    return;
                };
                state.surfaces.get(&label).map(|surface| {
                    let presented = state.route_active && surface.presented;
                    (
                        if presented {
                            surface.bounds.unwrap_or_else(parked_surface_bounds)
                        } else {
                            parked_surface_bounds()
                        },
                        presented,
                    )
                })
            };
            let Some((bounds, presented)) = placement else {
                return;
            };
            let Some(webview) = app.get_webview(&label) else {
                return;
            };
            if let Err(error) = webview.set_bounds(surface_rect(bounds)) {
                eprintln!("CodeMCP native WebView placement failed for {label}: {error}");
            }
            // Normal bounds updates never need another show() (which can
            // trigger Win32 focus/window events). Only a visibility or route
            // transition explicitly reasserts the child window's liveness.
            if ensure_visible && presented {
                if let Err(error) = webview.show() {
                    eprintln!("CodeMCP native WebView visibility failed for {label}: {error}");
                }
            }
        })?;
        Ok(())
    }

    pub fn create_windows_probe_surfaces(&self) -> SurfaceResult<()> {
        #[cfg(target_os = "windows")]
        {
            for label in [PRIMARY_SURFACE, CHILD_SURFACE_ONE, CHILD_SURFACE_TWO] {
                self.create_windows_surface(label)?;
            }
        }
        Ok(())
    }

    #[cfg(target_os = "windows")]
    fn create_windows_surface(&self, label: &'static str) -> SurfaceResult<()> {
        let path = format!("surface-probe.html?surface={label}");
        let builder = WebviewBuilder::new(label, WebviewUrl::App(path.into()))
            .data_directory(self.profile_root.clone())
            .enable_clipboard_access()
            // Do not replace WebView2's OLE drop target: the probe must receive
            // the same native HTML5 drag/drop events as a browser tab.
            .disable_drag_drop_handler()
            .focused(false);

        self.window.add_child(
            builder,
            LogicalPosition::new(0.0, 0.0),
            LogicalSize::new(320.0, 240.0),
        )?;
        Ok(())
    }

    pub fn probe_layout(
        window_width: f64,
        window_height: f64,
    ) -> [(&'static str, SurfaceBounds); 3] {
        let sidebar = 208.0;
        let header = 68.0;
        let gutter = 12.0;
        let right_width = ((window_width - sidebar - gutter * 3.0) * 0.34).max(280.0);
        let primary_width = (window_width - sidebar - right_width - gutter * 3.0).max(360.0);
        let content_height = (window_height - header - gutter * 2.0).max(320.0);
        let child_height = ((content_height - gutter) / 2.0).max(150.0);

        [
            (
                PRIMARY_SURFACE,
                SurfaceBounds {
                    x: sidebar + gutter,
                    y: header + gutter,
                    width: primary_width,
                    height: content_height,
                },
            ),
            (
                CHILD_SURFACE_ONE,
                SurfaceBounds {
                    x: sidebar + gutter * 2.0 + primary_width,
                    y: header + gutter,
                    width: right_width,
                    height: child_height,
                },
            ),
            (
                CHILD_SURFACE_TWO,
                SurfaceBounds {
                    x: sidebar + gutter * 2.0 + primary_width,
                    y: header + gutter * 2.0 + child_height,
                    width: right_width,
                    height: child_height,
                },
            ),
        ]
    }

    pub fn apply_probe_layout(&self, window_width: f64, window_height: f64) -> SurfaceResult<()> {
        if !cfg!(target_os = "windows") {
            return Ok(());
        }

        for (label, bounds) in Self::probe_layout(window_width, window_height) {
            self.set_bounds(label, bounds)?;
        }
        Ok(())
    }

    pub fn webview(&self, label: &str) -> SurfaceResult<Webview> {
        self.app.get_webview(label).ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::NotFound,
                format!("native web surface {label:?} is not attached"),
            )
            .into()
        })
    }

    #[cfg(target_os = "windows")]
    pub fn native_visibility(&self, label: &str) -> SurfaceResult<bool> {
        let webview = self.webview(label)?;
        let (sender, receiver) = mpsc::sync_channel(1);

        webview.with_webview(move |platform| {
            let controller = platform.controller();
            let result = unsafe {
                let mut visible = Default::default();
                controller
                    .IsVisible(&mut visible)
                    .map(|_| visible.as_bool())
                    .map_err(|error| error.to_string())
            };
            let _ = sender.send(result);
        })?;

        match receiver.recv_timeout(Duration::from_secs(5))? {
            Ok(visible) => Ok(visible),
            Err(error) => Err(io::Error::other(error).into()),
        }
    }

    #[cfg(not(target_os = "windows"))]
    pub fn native_visibility(&self, _label: &str) -> SurfaceResult<bool> {
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "native visibility introspection is only available for the Windows WebView2 acceptance",
        )
        .into())
    }

    #[cfg(target_os = "windows")]
    pub fn call_devtools_method(
        &self,
        label: &str,
        method: &str,
        parameters_json: &str,
    ) -> SurfaceResult<String> {
        let webview = self.webview(label)?;
        let method = method.to_owned();
        let parameters_json = parameters_json.to_owned();
        let (sender, receiver) = mpsc::sync_channel(1);

        webview.with_webview(move |platform| {
            let setup_sender = sender.clone();
            let result = (|| -> Result<(), String> {
                let controller = platform.controller();
                let core =
                    unsafe { controller.CoreWebView2() }.map_err(|error| error.to_string())?;
                let method = CoTaskMemPWSTR::from(method.as_str());
                let parameters = CoTaskMemPWSTR::from(parameters_json.as_str());
                let callback_sender = sender.clone();
                let callback = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(
                    move |status, payload| {
                        let result = status.map(|_| payload).map_err(|error| error.to_string());
                        let _ = callback_sender.send(result);
                        Ok(())
                    },
                ));

                unsafe {
                    core.CallDevToolsProtocolMethod(
                        *method.as_ref().as_pcwstr(),
                        *parameters.as_ref().as_pcwstr(),
                        &callback,
                    )
                }
                .map_err(|error| error.to_string())?;
                Ok(())
            })();

            if let Err(error) = result {
                let _ = setup_sender.send(Err(error));
            }
        })?;

        match receiver.recv_timeout(Duration::from_secs(20))? {
            Ok(payload) => Ok(payload),
            Err(error) => Err(io::Error::other(error).into()),
        }
    }

    #[cfg(not(target_os = "windows"))]
    pub fn call_devtools_method(
        &self,
        _label: &str,
        _method: &str,
        _parameters_json: &str,
    ) -> SurfaceResult<String> {
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "native DevTools acceptance is only available for Windows WebView2",
        )
        .into())
    }
}

impl NativeWebSurfaceAdapter for TauriChildWebviewAdapter {
    fn snapshot_geometry(&self, label: &str) -> SurfaceResult<Option<SurfaceGeometrySnapshot>> {
        #[cfg(target_os = "windows")]
        {
            let webview = self.webview(label)?;
            let rect = webview.bounds()?;
            let scale = self.window.scale_factor()?;
            let position = rect.position.to_logical::<f64>(scale);
            let size = rect.size.to_logical::<f64>(scale);
            // This expression returns only finite numeric viewport dimensions.
            // Failure to inspect the page must not suppress native HWND bounds.
            let viewport = self.evaluate(label, "(() => ({width:innerWidth,height:innerHeight,device_pixel_ratio:devicePixelRatio,document_width:document.documentElement?.clientWidth ?? 0,document_height:document.documentElement?.clientHeight ?? 0}))()")
                .ok()
                .and_then(|value| serde_json::from_str::<SurfaceViewport>(&value).ok())
                .filter(|value| {
                    [value.width, value.height, value.device_pixel_ratio,
                     value.document_width, value.document_height]
                        .iter().all(|number| number.is_finite() && *number >= 0.0)
                        && value.width > 0.0 && value.height > 0.0
                        && value.device_pixel_ratio > 0.0
                });
            return Ok(Some(SurfaceGeometrySnapshot {
                bounds: SurfaceBounds {
                    x: position.x,
                    y: position.y,
                    width: size.width,
                    height: size.height,
                },
                window_scale: scale,
                native_visible: self.native_visibility(label)?,
                viewport,
            }));
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = label;
            Ok(None)
        }
    }

    fn is_attached(&self, label: &str) -> bool {
        self.app.get_webview(label).is_some()
    }

    fn devtools(&self, label: &str, method: &str, params: &str) -> SurfaceResult<String> {
        self.call_devtools_method(label, method, params)
    }
    fn supported(&self) -> bool {
        cfg!(target_os = "windows")
    }

    fn create(&self, label: &str, primary: bool) -> SurfaceResult<()> {
        #[cfg(target_os = "windows")]
        {
            let builder = WebviewBuilder::new(
                label.to_owned(),
                WebviewUrl::External(Url::parse("about:blank")?),
            )
            .data_directory(self.profile_root.clone())
            .enable_clipboard_access()
            // Tauri's default Windows file-drop handler replaces WebView2's
            // native handler and consumes HTML5 dragenter/dragover/drop.
            // ChatGPT (primary and agents) must receive the original browser
            // DataTransfer/File objects, not host-generated Tauri events.
            .disable_drag_drop_handler()
            .focused(false)
            // All ChatGPT surfaces can receive the same Canvas material.
            // Backing alpha stays opaque unless Canvas is explicitly enabled.
            .transparent(true)
            .initialization_script(APPEARANCE_BOOTSTRAP)
            .on_navigation(surface_navigation_allowed)
            .on_new_window(|_, _| NewWindowResponse::Deny)
            .on_download(|_, _| false);
            let builder = if primary {
                builder.initialization_script(SLASH_PROMPT_BOOTSTRAP)
            } else {
                builder
            };
            let parked = parked_surface_bounds();
            let webview = self.window.add_child(
                builder,
                LogicalPosition::new(parked.x, parked.y),
                LogicalSize::new(parked.width, parked.height),
            )?;
            // No React mount is needed for browser initialization. A usable
            // offscreen viewport keeps the ChatGPT composer laid out; the
            // route-level presenter can move this *same* child into view.
            if let Err(error) = webview.show() {
                let _ = webview.close();
                return Err(error.into());
            }
            match self.presentations.lock() {
                Ok(mut presentations) => {
                    // Preserve the route and overlay gate when a lost native
                    // controller is recreated for the same logical surface.
                    presentations.surfaces.entry(label.to_owned()).or_default();
                }
                Err(_) => {
                    let _ = webview.close();
                    return Err(io::Error::other("native WebSurface placement unavailable").into());
                }
            }
            return Ok(());
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = (label, primary);
            Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "production native WebSurface hosting is not proven on this platform",
            )
            .into())
        }
    }

    fn close(&self, label: &str) -> SurfaceResult<()> {
        if let Some(webview) = self.app.get_webview(label) {
            webview.close()?;
        }
        #[cfg(target_os = "windows")]
        self.presentations
            .lock()
            .map_err(|_| io::Error::other("native WebSurface placement unavailable"))?
            .surfaces
            .remove(label);
        Ok(())
    }

    fn clear_all_browsing_data(&self, label: &str) -> SurfaceResult<()> {
        self.webview(label)?.clear_all_browsing_data()?;
        Ok(())
    }

    fn set_bounds(&self, label: &str, bounds: SurfaceBounds) -> SurfaceResult<()> {
        #[cfg(target_os = "windows")]
        {
            let known = {
                let mut presentations = self
                    .presentations
                    .lock()
                    .map_err(|_| io::Error::other("native WebSurface placement unavailable"))?;
                if let Some(presentation) = presentations.surfaces.get_mut(label) {
                    if presentation.update_bounds(bounds).is_none() {
                        return Ok(());
                    }
                    true
                } else {
                    false
                }
            };
            if known {
                return self.schedule_placement(label, false);
            }
            if !matches!(
                label,
                PRIMARY_SURFACE | CHILD_SURFACE_ONE | CHILD_SURFACE_TWO
            ) {
                return Err(io::Error::new(
                    io::ErrorKind::NotFound,
                    "native WebSurface placement record is missing",
                )
                .into());
            }
        }
        self.webview(label)?.set_bounds(surface_rect(bounds))?;
        Ok(())
    }

    fn reconcile_bounds(&self, label: &str, bounds: SurfaceBounds) -> SurfaceResult<bool> {
        #[cfg(target_os = "windows")]
        {
            // An inactive or occluded surface must stay parked, even when a
            // stale watchdog request completes after its route changed.
            let presented = self
                .presentations
                .lock()
                .map_err(|_| io::Error::other("native WebSurface placement unavailable"))?
                .surfaces
                .get(label)
                .is_some_and(|surface| surface.presented);
            if !presented {
                return Ok(false);
            }
            let webview = self.webview(label)?;
            // WebView2 may marshal these reads to the UI thread. Never hold
            // the presentation mutex across them.
            let actual = webview.bounds()?;
            let scale = self.window.scale_factor()?;
            let native_visible = self.native_visibility(label)?;
            let changed = {
                let mut presentations = self
                    .presentations
                    .lock()
                    .map_err(|_| io::Error::other("native WebSurface placement unavailable"))?;
                let presentation = presentations.surfaces.get_mut(label).ok_or_else(|| {
                    io::Error::new(
                        io::ErrorKind::NotFound,
                        "native WebSurface placement record is missing",
                    )
                })?;
                // Never unpark a background browser in a geometry watchdog.
                if !presentation.presented {
                    return Ok(false);
                }
                let changed = presentation
                    .bounds
                    .is_none_or(|previous| previous != bounds)
                    || native_bounds_differ(bounds, actual, scale);
                if changed {
                    presentation.bounds = Some(bounds);
                }
                changed
            };
            if changed || !native_visible {
                // Re-show only while currently presented. schedule_placement
                // checks the latest route gate on the native UI thread.
                self.schedule_placement(label, !native_visible)?;
            }
            return Ok(changed || !native_visible);
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = (label, bounds);
            Ok(false)
        }
    }

    fn set_visible(&self, label: &str, visible: bool) -> SurfaceResult<()> {
        // The explicit acceptance fixtures still exercise actual native
        // hide/show. Production surface labels are runtime-scoped and never
        // equal these reserved probe labels.
        if matches!(
            label,
            PRIMARY_SURFACE | CHILD_SURFACE_ONE | CHILD_SURFACE_TWO
        ) {
            let webview = self.webview(label)?;
            if visible {
                webview.show()?;
            } else {
                webview.hide()?;
            }
            return Ok(());
        }
        #[cfg(target_os = "windows")]
        {
            let presented = {
                let mut presentations = self
                    .presentations
                    .lock()
                    .map_err(|_| io::Error::other("native WebSurface placement unavailable"))?;
                let active = presentations.route_active;
                let presentation = presentations.surfaces.get_mut(label).ok_or_else(|| {
                    io::Error::new(
                        io::ErrorKind::NotFound,
                        "native WebSurface placement record is missing",
                    )
                })?;
                // Keep the session alive offscreen; callbacks always re-read
                // the current route before applying the requested placement.
                presentation.transition(visible && active);
                presentation.requested = visible;
                visible && active
            };
            // Parking never needs show(): a native show may activate an
            // offscreen child and steal keyboard focus from the React modal.
            return self.schedule_placement(label, presented);
        }
        #[cfg(not(target_os = "windows"))]
        {
            let webview = self.webview(label)?;
            if visible {
                webview.show()?;
            } else {
                webview.hide()?;
            }
            Ok(())
        }
    }

    fn set_route_active(&self, active: bool) -> SurfaceResult<()> {
        #[cfg(target_os = "windows")]
        {
            let labels = {
                let mut state = self
                    .presentations
                    .lock()
                    .map_err(|_| io::Error::other("native WebSurface placement unavailable"))?;
                state.route_active = active;
                let mut labels = Vec::new();
                for (label, presentation) in state.surfaces.iter_mut() {
                    let target = presentation.requested && active;
                    if presentation.presented == target && target {
                        continue;
                    }
                    presentation.presented = target;
                    labels.push((label.clone(), target));
                }
                labels
            };
            for (label, presented) in labels {
                self.schedule_placement(&label, presented)?;
            }
        }
        #[cfg(not(target_os = "windows"))]
        let _ = active;
        Ok(())
    }

    fn focus(&self, label: &str) -> SurfaceResult<()> {
        self.webview(label)?.set_focus()?;
        Ok(())
    }

    fn navigate(&self, label: &str, url: Url) -> SurfaceResult<()> {
        self.webview(label)?.navigate(url)?;
        Ok(())
    }

    fn current_url(&self, label: &str) -> SurfaceResult<Url> {
        Ok(self.webview(label)?.url()?)
    }

    fn evaluate(&self, label: &str, script: &str) -> SurfaceResult<String> {
        #[cfg(target_os = "windows")]
        {
            // ExecuteScript (and Tauri eval_with_callback) serializes a Promise
            // before it resolves. Auth verification uses an async fetch and
            // must await the result rather than receiving an empty object.
            let response = self.call_devtools_method(
                label,
                "Runtime.evaluate",
                &devtools_evaluation_parameters(script)?,
            )?;
            return parse_devtools_evaluation(&response);
        }
        #[cfg(not(target_os = "windows"))]
        {
            let webview = self.webview(label)?;
            let (sender, receiver) = mpsc::sync_channel(1);
            webview.eval_with_callback(script.to_owned(), move |value| {
                let _ = sender.send(value);
            })?;
            Ok(receiver.recv_timeout(Duration::from_secs(5))?)
        }
    }

    fn set_preferred_color_scheme(&self, label: &str, theme: &str) -> SurfaceResult<()> {
        #[cfg(target_os = "windows")]
        {
            // Emulate system media per WebView. The native WebView2 profile is
            // shared with agent surfaces, so changing its PreferredColorScheme
            // would also change every managed agent's appearance.
            let response = self.call_devtools_method(
                label,
                "Emulation.setEmulatedMedia",
                &color_scheme_media_parameters(theme)?,
            )?;
            let payload: Value = serde_json::from_str(&response)?;
            if payload.get("error").is_some() {
                return Err(
                    io::Error::other("native WebView color scheme emulation failed").into(),
                );
            }
            return Ok(());
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = (label, theme);
            Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "native color scheme emulation is only supported on Windows WebView2",
            )
            .into())
        }
    }

    fn set_canvas_transparent(&self, label: &str, enabled: bool, theme: &str) -> SurfaceResult<()> {
        // WebView2 only supports alpha 0 or 255 for its native backing color.
        // Intermediate Canvas opacity is applied to the ChatGPT CSS surfaces.
        let color = if enabled {
            Color(0, 0, 0, 0)
        } else if theme == "dark" {
            Color(18, 18, 20, 255)
        } else {
            Color(255, 255, 255, 255)
        };
        self.webview(label)?.set_background_color(Some(color))?;
        Ok(())
    }
}

fn color_scheme_media_parameters(theme: &str) -> SurfaceResult<String> {
    if !matches!(theme, "light" | "dark") {
        return Err(
            io::Error::new(io::ErrorKind::InvalidInput, "invalid WebView color scheme").into(),
        );
    }
    Ok(json!({
        "features": [{ "name": "prefers-color-scheme", "value": theme }],
    })
    .to_string())
}

fn valid_canvas_wallpaper(image: &str) -> bool {
    let Some(encoded) = image.strip_prefix(CANVAS_WALLPAPER_PREFIX) else {
        return false;
    };
    !encoded.is_empty()
        && image.len() <= MAX_CANVAS_WALLPAPER_BYTES
        && encoded.len() % 4 == 0
        && encoded
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/' | b'='))
}

fn devtools_evaluation_parameters(script: &str) -> SurfaceResult<String> {
    Ok(serde_json::to_string(&json!({
        "expression": script,
        "awaitPromise": true,
        "returnByValue": true,
    }))?)
}

fn parse_devtools_evaluation(response: &str) -> SurfaceResult<String> {
    let payload: Value = serde_json::from_str(response)?;
    if payload.get("exceptionDetails").is_some() {
        return Err(io::Error::other("native WebView JavaScript evaluation failed").into());
    }
    let value = payload
        .get("result")
        .and_then(|result| result.get("value"))
        .ok_or_else(|| io::Error::other("native WebView JavaScript returned no value"))?;
    Ok(serde_json::to_string(value)?)
}

fn screenshot_clip(bounds: &Value) -> Result<Value, ProtocolError> {
    let get = |name: &str| {
        bounds
            .get(name)
            .and_then(Value::as_f64)
            .filter(|value| value.is_finite())
    };
    let (x, y, width, height) = (
        get("x").unwrap_or(f64::NAN),
        get("y").unwrap_or(f64::NAN),
        get("width").unwrap_or(f64::NAN),
        get("height").unwrap_or(f64::NAN),
    );
    if !x.is_finite()
        || !y.is_finite()
        || x < 0.0
        || y < 0.0
        || width < 1.0
        || height < 1.0
        || width > 32768.0
        || height > 32768.0
        || width * height > 32_000_000.0
    {
        return Err(callback_error(
            ErrorCode::InvalidArgument,
            "screenshot element or document size is invalid",
            false,
        ));
    }
    Ok(json!({"x": x, "y": y, "width": width.ceil(), "height": height.ceil(), "scale": 1.0}))
}

#[derive(Debug, Clone, Hash, PartialEq, Eq)]
struct SurfaceKey {
    runtime_id: String,
    surface_id: String,
}

#[derive(Debug, Clone)]
struct SurfaceRecord {
    label: String,
    primary: bool,
    navigated: bool,
}

struct ScreenshotRecord {
    key: SurfaceKey,
    data: String,
    expires: Instant,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ScreenshotOpenRequest {
    surface_id: String,
    selector: Option<String>,
    #[serde(default)]
    full_page: bool,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ScreenshotChunkRequest {
    surface_id: String,
    capture_id: String,
    offset: usize,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ScreenshotCloseRequest {
    surface_id: String,
    capture_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct SurfaceCreateRequest {
    surface_id: String,
    owner: String,
    #[serde(default)]
    agent_id: String,
    #[serde(default)]
    workspace_id: String,
}

#[derive(Debug, Serialize)]
struct SurfaceCreateResponse {
    created: bool,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct SurfaceNavigateRequest {
    surface_id: String,
    url: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct SurfaceEvaluateRequest {
    surface_id: String,
    expression: String,
}

#[derive(Debug, Serialize)]
struct SurfaceEvaluateResponse {
    value: Value,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct SurfaceCloseRequest {
    surface_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct SurfaceFocusRequest {
    surface_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct SurfaceVisibilityRequest {
    surface_id: String,
    visible: bool,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ProfileLoginPrepareRequest {
    surface_id: String,
    profile_id: String,
}

#[derive(Debug, Serialize)]
struct ProfileLoginPrepareResponse {
    prepared: bool,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ProfileLoginVerifyRequest {
    surface_id: String,
    profile_id: String,
    authenticated: bool,
}

#[derive(Debug, Serialize)]
struct ProfileLoginVerifyResponse {
    accepted: bool,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ProfileLogoutRequest {
    profile_id: String,
}

#[derive(Debug, Serialize)]
struct ProfileLogoutResponse {
    cleared: bool,
}

pub struct DesktopSurfaceHost {
    adapter: Arc<dyn NativeWebSurfaceAdapter>,
    primary_recovery: Mutex<()>,
    profile_id: String,
    profile_ready: AtomicBool,
    notification_ready: AtomicBool,
    persist_profile_ready: Arc<dyn Fn(bool) -> Result<(), String> + Send + Sync>,
    primary_last_url: Mutex<Option<String>>,
    persist_primary_last_url: Arc<dyn Fn(Option<String>) -> Result<(), String> + Send + Sync>,
    max_surfaces: usize,
    surfaces: Mutex<HashMap<SurfaceKey, SurfaceRecord>>,
    screenshots: Mutex<HashMap<String, ScreenshotRecord>>,
    known_agents: Mutex<HashMap<String, VecDeque<String>>>,
    preferred_color_schemes: Mutex<HashMap<String, String>>,
}

impl std::fmt::Debug for DesktopSurfaceHost {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("DesktopSurfaceHost")
            .field("profile_id", &self.profile_id)
            .field("supported", &self.adapter.supported())
            .field("max_surfaces", &self.max_surfaces)
            .finish_non_exhaustive()
    }
}

impl DesktopSurfaceHost {
    pub fn snapshot_local_geometry(
        &self,
        runtime_id: &str,
        surface_id: &str,
    ) -> Result<Option<SurfaceGeometrySnapshot>, ProtocolError> {
        let label = self.surface_label(runtime_id, surface_id)?;
        self.adapter.snapshot_geometry(&label).map_err(|error| {
            native_callback_error("inspect Desktop WebSurface geometry", error, true)
        })
    }

    pub fn set_local_route_active(&self, active: bool) -> Result<(), ProtocolError> {
        self.adapter
            .set_route_active(active)
            .map_err(|error| native_callback_error("set Desktop WebSurface route", error, true))
    }
    pub fn new(
        adapter: Arc<dyn NativeWebSurfaceAdapter>,
        profile_id: String,
        profile_ready: bool,
        persist_profile_ready: Arc<dyn Fn(bool) -> Result<(), String> + Send + Sync>,
    ) -> Result<Arc<Self>, String> {
        Self::with_primary_url(
            adapter,
            profile_id,
            profile_ready,
            persist_profile_ready,
            None,
            Arc::new(|_| Ok(())),
        )
    }

    pub fn with_primary_url(
        adapter: Arc<dyn NativeWebSurfaceAdapter>,
        profile_id: String,
        profile_ready: bool,
        persist_profile_ready: Arc<dyn Fn(bool) -> Result<(), String> + Send + Sync>,
        primary_last_url: Option<String>,
        persist_primary_last_url: Arc<dyn Fn(Option<String>) -> Result<(), String> + Send + Sync>,
    ) -> Result<Arc<Self>, String> {
        validate_id("profile_id", &profile_id, "profile", 8).map_err(|error| error.to_string())?;
        Ok(Arc::new(Self {
            adapter,
            primary_recovery: Mutex::new(()),
            profile_id,
            profile_ready: AtomicBool::new(profile_ready),
            notification_ready: AtomicBool::new(false),
            persist_profile_ready,
            primary_last_url: Mutex::new(primary_last_url.and_then(|url| safe_primary_url(&url))),
            persist_primary_last_url,
            max_surfaces: MAX_PRODUCTION_SURFACES,
            surfaces: Mutex::new(HashMap::new()),
            screenshots: Mutex::new(HashMap::new()),
            known_agents: Mutex::new(HashMap::new()),
            preferred_color_schemes: Mutex::new(HashMap::new()),
        }))
    }

    pub fn host_capabilities(&self, engine: &str) -> HostCapabilities {
        let supported = self.adapter.supported();
        HostCapabilities {
            engine: engine.to_owned(),
            profile_id: self.profile_id.clone(),
            profile_ready: supported && self.profile_ready.load(Ordering::SeqCst),
            native_notifications: self.notification_ready.load(Ordering::SeqCst),
            max_surfaces: if supported { self.max_surfaces } else { 1 },
            surface: SurfaceCapabilities {
                navigate: supported,
                evaluate: supported,
                close: supported,
                focus: supported,
                visibility: supported,
                liveness: false,
            },
        }
    }

    pub fn callback_handler(
        self: &Arc<Self>,
        runtime_id: String,
    ) -> Result<Arc<dyn CallbackHandler>, String> {
        validate_id("runtime_id", &runtime_id, "inst", 16).map_err(|error| error.to_string())?;
        Ok(Arc::new(RuntimeSurfaceCallbacks {
            host: self.clone(),
            runtime_id,
        }))
    }

    pub fn set_notification_ready(&self, ready: bool) {
        self.notification_ready.store(ready, Ordering::SeqCst);
    }

    pub fn release_runtime(&self, runtime_id: &str) {
        if let Ok(mut schemes) = self.preferred_color_schemes.lock() {
            schemes.remove(runtime_id);
        }
        if let Ok(mut cache) = self.screenshots.lock() {
            cache.retain(|_, item| item.key.runtime_id != runtime_id);
        }
        if let Ok(mut agents) = self.known_agents.lock() {
            agents.remove(runtime_id);
        }
        let records = {
            let Ok(mut surfaces) = self.surfaces.lock() else {
                return;
            };
            let keys = surfaces
                .keys()
                .filter(|key| key.runtime_id == runtime_id)
                .cloned()
                .collect::<Vec<_>>();
            keys.into_iter()
                .filter_map(|key| surfaces.remove(&key))
                .collect::<Vec<_>>()
        };
        for record in records {
            self.close_record(record);
        }
    }

    pub fn release_all(&self) {
        if let Ok(mut schemes) = self.preferred_color_schemes.lock() {
            schemes.clear();
        }
        if let Ok(mut cache) = self.screenshots.lock() {
            cache.clear();
        }
        if let Ok(mut agents) = self.known_agents.lock() {
            agents.clear();
        }
        let records = {
            let Ok(mut surfaces) = self.surfaces.lock() else {
                return;
            };
            surfaces
                .drain()
                .map(|(_, record)| record)
                .collect::<Vec<_>>()
        };
        for record in records {
            self.close_record(record);
        }
    }

    pub fn snapshot_primary_url(&self) {
        let labels = self
            .surfaces
            .lock()
            .map(|surfaces| {
                surfaces
                    .values()
                    .filter(|record| record.primary)
                    .map(|record| record.label.clone())
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        for label in labels {
            self.capture_primary_url(&label);
        }
    }

    fn close_record(&self, record: SurfaceRecord) {
        if record.primary {
            self.capture_primary_url(&record.label);
        }
        let _ = self.adapter.close(&record.label);
    }

    fn capture_primary_url(&self, label: &str) {
        if let Ok(url) = self.adapter.current_url(label) {
            if let Some(url) = safe_primary_url(url.as_str()) {
                self.save_primary_url(Some(url));
            }
        }
    }

    fn save_primary_url(&self, next: Option<String>) {
        if let Ok(mut current) = self.primary_last_url.lock() {
            if *current != next && (self.persist_primary_last_url)(next.clone()).is_ok() {
                *current = next;
            }
        }
    }

    pub fn owned_surface_ids(&self, runtime_id: &str) -> HashSet<String> {
        self.surfaces
            .lock()
            .map(|surfaces| {
                surfaces
                    .keys()
                    .filter(|key| key.runtime_id == runtime_id)
                    .map(|key| key.surface_id.clone())
                    .collect()
            })
            .unwrap_or_default()
    }

    pub fn known_agent_ids(&self, runtime_id: &str) -> HashSet<String> {
        self.known_agents
            .lock()
            .map(|known| {
                known
                    .get(runtime_id)
                    .into_iter()
                    .flatten()
                    .cloned()
                    .collect()
            })
            .unwrap_or_default()
    }

    fn create_surface(
        &self,
        runtime_id: &str,
        request: SurfaceCreateRequest,
    ) -> Result<SurfaceCreateResponse, ProtocolError> {
        self.ensure_supported()?;
        validate_surface_id(&request.surface_id)?;
        validate_surface_owner(&request)?;
        let key = SurfaceKey {
            runtime_id: runtime_id.to_owned(),
            surface_id: request.surface_id.clone(),
        };
        let label = surface_label(runtime_id, &request.surface_id)?;
        {
            let mut surfaces = self.lock_surfaces()?;
            if surfaces.contains_key(&key) {
                if !self.adapter.is_attached(&label) {
                    return Err(callback_error(
                        ErrorCode::Unavailable,
                        "Desktop WebSurface native controller is missing",
                        true,
                    ));
                }
                return Ok(SurfaceCreateResponse { created: true });
            }
            let runtime_surface_count = surfaces
                .keys()
                .filter(|candidate| candidate.runtime_id == runtime_id)
                .count();
            if runtime_surface_count >= self.max_surfaces {
                return Err(callback_error(
                    ErrorCode::Unavailable,
                    "Desktop WebSurface capacity reached",
                    true,
                ));
            }
            surfaces.insert(
                key.clone(),
                SurfaceRecord {
                    label: label.clone(),
                    primary: request.owner == "launcher_primary",
                    navigated: false,
                },
            );
        }
        if let Err(error) = self
            .adapter
            .create(&label, request.owner == "launcher_primary")
        {
            if let Ok(mut surfaces) = self.surfaces.lock() {
                surfaces.remove(&key);
            }
            return Err(native_callback_error(
                "create Desktop WebSurface",
                error,
                true,
            ));
        }
        // Apply the current Desktop theme before the new agent navigates.
        // This also covers agents created while their UI tab is not visible.
        if let Some(theme) = self
            .preferred_color_schemes
            .lock()
            .ok()
            .and_then(|schemes| schemes.get(runtime_id).cloned())
        {
            // Emulation is best-effort during creation: a newly created target
            // may not have DevTools ready yet. The UI retries after it appears.
            let _ = self.adapter.set_preferred_color_scheme(&label, &theme);
        }
        if request.owner == "managed_agent" {
            if let Ok(mut known) = self.known_agents.lock() {
                let agents = known.entry(runtime_id.to_owned()).or_default();
                if !agents.contains(&request.agent_id) {
                    agents.push_back(request.agent_id);
                    if agents.len() > MAX_KNOWN_RUNTIME_AGENTS {
                        agents.pop_front();
                    }
                }
            }
        }
        Ok(SurfaceCreateResponse { created: true })
    }

    fn navigate_surface(
        &self,
        runtime_id: &str,
        request: SurfaceNavigateRequest,
    ) -> Result<(), ProtocolError> {
        if request.url.len() > MAX_SURFACE_URL_BYTES {
            return Err(callback_error(
                ErrorCode::TooLarge,
                "Desktop WebSurface URL exceeds the bounded limit",
                false,
            ));
        }
        let url = Url::parse(&request.url).map_err(|_| {
            callback_error(
                ErrorCode::InvalidArgument,
                "Desktop WebSurface URL is invalid",
                false,
            )
        })?;
        if !surface_navigation_allowed(&url) || url.scheme() == "about" {
            return Err(callback_error(
                ErrorCode::InvalidArgument,
                "Desktop WebSurface navigation requires HTTPS",
                false,
            ));
        }
        let key = SurfaceKey {
            runtime_id: runtime_id.to_owned(),
            surface_id: request.surface_id.clone(),
        };
        let (label, primary, navigated) = {
            let surfaces = self.lock_surfaces()?;
            let record = surfaces.get(&key).ok_or_else(|| {
                callback_error(
                    ErrorCode::NotFound,
                    "Desktop WebSurface does not belong to the active runtime",
                    false,
                )
            })?;
            (record.label.clone(), record.primary, record.navigated)
        };
        let url = if primary && !navigated && url.as_str() == PRIMARY_HOME_URL {
            self.primary_last_url
                .lock()
                .ok()
                .and_then(|saved| saved.as_ref().and_then(|url| Url::parse(url).ok()))
                .unwrap_or(url)
        } else {
            url
        };
        self.adapter
            .navigate(&label, url)
            .map_err(|error| native_callback_error("navigate Desktop WebSurface", error, true))?;
        if let Ok(mut surfaces) = self.surfaces.lock() {
            if let Some(record) = surfaces.get_mut(&key) {
                record.navigated = true;
            }
        }
        Ok(())
    }

    fn evaluate_surface(
        &self,
        runtime_id: &str,
        request: SurfaceEvaluateRequest,
    ) -> Result<SurfaceEvaluateResponse, ProtocolError> {
        if request.expression.len() > MAX_SURFACE_EXPRESSION_BYTES {
            return Err(callback_error(
                ErrorCode::TooLarge,
                "Desktop WebSurface expression exceeds the bounded limit",
                false,
            ));
        }
        let label = self.surface_label(runtime_id, &request.surface_id)?;
        let result = self
            .adapter
            .evaluate(&label, &request.expression)
            .map_err(|error| native_callback_error("evaluate Desktop WebSurface", error, true))?;
        if result.len() > MAX_SURFACE_RESULT_BYTES {
            return Err(callback_error(
                ErrorCode::TooLarge,
                "Desktop WebSurface evaluation result exceeds the bounded limit",
                false,
            ));
        }
        let value = serde_json::from_str::<Value>(&result).map_err(|_| {
            callback_error(
                ErrorCode::Internal,
                "Desktop WebSurface returned an invalid evaluation result",
                false,
            )
        })?;
        Ok(SurfaceEvaluateResponse { value })
    }

    fn open_screenshot(
        &self,
        runtime_id: &str,
        request: ScreenshotOpenRequest,
    ) -> Result<Value, ProtocolError> {
        if request
            .selector
            .as_ref()
            .is_some_and(|value| value.is_empty() || value.len() > 4096)
            || (request.full_page && request.selector.is_some())
        {
            return Err(callback_error(
                ErrorCode::InvalidArgument,
                "invalid screenshot selector or full_page",
                false,
            ));
        }
        let key = SurfaceKey {
            runtime_id: runtime_id.to_owned(),
            surface_id: request.surface_id.clone(),
        };
        let label = self.surface_label(runtime_id, &request.surface_id)?;
        let mut params = json!({"format": "png", "captureBeyondViewport": request.full_page});

        if let Some(selector) = request.selector {
            // Selector is a JSON string literal inserted into fixed, trusted
            // JavaScript. It cannot supply executable script source.
            let selector_literal = serde_json::to_string(&selector).map_err(|_| {
                callback_error(
                    ErrorCode::InvalidArgument,
                    "invalid screenshot CSS selector",
                    false,
                )
            })?;
            let expression = format!(
                "(function(){{const e=document.querySelector({selector_literal}); if(!e)return null;const r=e.getBoundingClientRect();return {{x:r.left+window.scrollX,y:r.top+window.scrollY,width:r.width,height:r.height}};}})()"
            );
            let result = self
                .adapter
                .evaluate(&label, &expression)
                .map_err(|err| native_callback_error("inspect screenshot element", err, false))?;
            let box_value: Value = serde_json::from_str(&result).map_err(|_| {
                callback_error(
                    ErrorCode::Unavailable,
                    "cannot resolve screenshot element",
                    false,
                )
            })?;
            params["captureBeyondViewport"] = json!(true);
            params["clip"] = screenshot_clip(&box_value)?;
        } else if request.full_page {
            let metrics_raw = self
                .adapter
                .devtools(&label, "Page.getLayoutMetrics", "{}")
                .map_err(|err| native_callback_error("inspect full-page screenshot", err, false))?;
            let metrics: Value = serde_json::from_str(&metrics_raw).map_err(|_| {
                callback_error(ErrorCode::Internal, "invalid native page dimensions", false)
            })?;
            let size = metrics
                .get("cssContentSize")
                .or_else(|| metrics.get("contentSize"))
                .ok_or_else(|| {
                    callback_error(
                        ErrorCode::Unavailable,
                        "full-page metrics unavailable",
                        false,
                    )
                })?;
            params["clip"] = screenshot_clip(&json!({
                "x": 0, "y": 0, "width": size.get("width"), "height": size.get("height")
            }))?;
        }
        let encoded = self
            .adapter
            .devtools(&label, "Page.captureScreenshot", &params.to_string())
            .map_err(|err| native_callback_error("capture native screenshot", err, false))?;
        // Decode only the tiny JSON wrapper. Never return the large CDP
        // payload over Desktop's 48 KiB control frame.
        if encoded.len() > SCREENSHOT_MAX_BASE64 + 2048 {
            return Err(callback_error(
                ErrorCode::TooLarge,
                "native screenshot exceeds size limit",
                false,
            ));
        }
        let screenshot: Value = serde_json::from_str(&encoded).map_err(|_| {
            callback_error(
                ErrorCode::Internal,
                "invalid native screenshot response",
                false,
            )
        })?;
        let data = screenshot
            .get("data")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                callback_error(
                    ErrorCode::Unavailable,
                    "native screenshot did not contain PNG data",
                    false,
                )
            })?;
        if data.is_empty()
            || data.len() > SCREENSHOT_MAX_BASE64
            || data.len() % 4 != 0
            || !data
                .bytes()
                .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, b'+' | b'/' | b'='))
        {
            return Err(callback_error(
                ErrorCode::TooLarge,
                "invalid or oversized native screenshot encoding",
                false,
            ));
        }
        let capture_id = format!("capture_{:032x}", rand::random::<u128>());
        let mut cache = self.screenshots.lock().map_err(|_| {
            callback_error(
                ErrorCode::Internal,
                "screenshot cache is unavailable",
                false,
            )
        })?;
        // Lock order follows close_surface/release_runtime: screenshots first,
        // then surfaces. Checking while holding the cache lock makes surface
        // closure and screenshot publication atomic, so late CDP callbacks
        // cannot repopulate the cache after close/release has cleared it.
        self.surface_label(runtime_id, &request.surface_id)?;
        let now = Instant::now();
        cache.retain(|_, item| item.expires > now);
        if cache.len() >= SCREENSHOT_MAX_TRANSFERS {
            return Err(callback_error(
                ErrorCode::Unavailable,
                "too many pending screenshot transfers",
                true,
            ));
        }
        cache.insert(
            capture_id.clone(),
            ScreenshotRecord {
                key,
                data: data.to_owned(),
                expires: now + SCREENSHOT_TTL,
            },
        );
        Ok(
            json!({"capture_id": capture_id, "total_bytes": data.len(), "chunk_size": SCREENSHOT_CHUNK_SIZE}),
        )
    }

    fn screenshot_chunk(
        &self,
        runtime_id: &str,
        request: ScreenshotChunkRequest,
    ) -> Result<Value, ProtocolError> {
        let key = SurfaceKey {
            runtime_id: runtime_id.to_owned(),
            surface_id: request.surface_id,
        };
        let _ = self.surface_label(runtime_id, &key.surface_id)?;
        let mut cache = self.screenshots.lock().map_err(|_| {
            callback_error(
                ErrorCode::Internal,
                "screenshot cache is unavailable",
                false,
            )
        })?;
        let now = Instant::now();
        cache.retain(|_, item| item.expires > now);
        let item = cache.get_mut(&request.capture_id).ok_or_else(|| {
            callback_error(
                ErrorCode::NotFound,
                "screenshot transfer expired or does not exist",
                false,
            )
        })?;
        if item.key != key
            || request.offset >= item.data.len()
            || request.offset % SCREENSHOT_CHUNK_SIZE != 0
        {
            return Err(callback_error(
                ErrorCode::InvalidArgument,
                "screenshot chunk does not match active surface",
                false,
            ));
        }
        let end = (request.offset + SCREENSHOT_CHUNK_SIZE).min(item.data.len());
        let data = item.data[request.offset..end].to_owned();
        item.expires = now + SCREENSHOT_TTL;
        Ok(json!({"data": data, "next_offset": end, "total_bytes": item.data.len()}))
    }

    fn screenshot_close(
        &self,
        runtime_id: &str,
        request: ScreenshotCloseRequest,
    ) -> Result<(), ProtocolError> {
        let key = SurfaceKey {
            runtime_id: runtime_id.to_owned(),
            surface_id: request.surface_id,
        };
        let mut cache = self.screenshots.lock().map_err(|_| {
            callback_error(
                ErrorCode::Internal,
                "screenshot cache is unavailable",
                false,
            )
        })?;
        if cache
            .get(&request.capture_id)
            .is_some_and(|item| item.key == key)
        {
            cache.remove(&request.capture_id);
        }
        Ok(())
    }

    fn close_surface(
        &self,
        runtime_id: &str,
        request: SurfaceCloseRequest,
    ) -> Result<(), ProtocolError> {
        validate_surface_id(&request.surface_id)?;
        let key = SurfaceKey {
            runtime_id: runtime_id.to_owned(),
            surface_id: request.surface_id,
        };
        if let Ok(mut cache) = self.screenshots.lock() {
            cache.retain(|_, item| item.key != key);
        }
        let record = self.lock_surfaces()?.remove(&key);
        if let Some(record) = record {
            if record.primary {
                self.capture_primary_url(&record.label);
            }
            self.adapter
                .close(&record.label)
                .map_err(|error| native_callback_error("close Desktop WebSurface", error, false))?;
        }
        Ok(())
    }

    fn focus_surface(
        &self,
        runtime_id: &str,
        request: SurfaceFocusRequest,
    ) -> Result<(), ProtocolError> {
        self.focus_local_surface(runtime_id, &request.surface_id)
    }

    fn set_surface_visibility(
        &self,
        runtime_id: &str,
        request: SurfaceVisibilityRequest,
    ) -> Result<(), ProtocolError> {
        self.set_local_visibility(runtime_id, &request.surface_id, request.visible)
    }

    /// Update the emulated OS color preference of any owned native surface.
    pub fn set_local_color_scheme(
        &self,
        runtime_id: &str,
        surface_id: &str,
        theme: &str,
    ) -> Result<(), ProtocolError> {
        if !matches!(theme, "light" | "dark") {
            return Err(callback_error(
                ErrorCode::InvalidArgument,
                "invalid native color scheme",
                false,
            ));
        }
        let label = self.surface_label(runtime_id, surface_id)?;
        self.adapter
            .set_preferred_color_scheme(&label, theme)
            .map_err(|error| {
                native_callback_error("set native preferred color scheme", error, true)
            })?;
        if let Ok(mut schemes) = self.preferred_color_schemes.lock() {
            schemes.insert(runtime_id.to_owned(), theme.to_owned());
        }
        Ok(())
    }

    pub fn set_local_appearance(
        &self,
        runtime_id: &str,
        surface_id: &str,
        theme: &str,
        canvas: bool,
        transparency: u8,
    ) -> Result<(), ProtocolError> {
        if !matches!(theme, "light" | "dark") || transparency > 100 {
            return Err(callback_error(
                ErrorCode::InvalidArgument,
                "invalid native surface appearance",
                false,
            ));
        }
        self.set_local_color_scheme(runtime_id, surface_id, theme)?;
        let label = self.surface_label(runtime_id, surface_id)?;

        // Restore an opaque backing before removing the Canvas CSS, avoiding
        // translucent remnants after disabling Canvas or changing the theme.
        if !canvas {
            self.adapter
                .set_canvas_transparent(&label, false, theme)
                .map_err(|error| {
                    native_callback_error("restore native opaque background", error, true)
                })?;
        }

        // Let ChatGPT react to the emulated OS preference using its own
        // styles and matchMedia handlers. CSS only handles Canvas surfaces.
        let script = format!(
            "(() => {{ if (location.origin !== 'https://chatgpt.com') return false; if (!window.__codemcpCanvas) {{ {} }} return window.__codemcpCanvas?.({}, {}) === true; }})()",
            APPEARANCE_BOOTSTRAP, canvas, transparency
        );
        let applied = self.adapter.evaluate(&label, &script).map_err(|error| {
            native_callback_error("apply native Canvas background", error, true)
        })?;
        if applied != "true" {
            return Err(callback_error(
                ErrorCode::Unavailable,
                "ChatGPT document is not ready for Canvas appearance",
                true,
            ));
        }
        if canvas {
            // Switch the native child window to alpha 0 only after its page
            // background has been made translucent. The Desktop wallpaper is
            // rendered underneath the child WebView, not duplicated into it.
            self.adapter
                .set_canvas_transparent(&label, true, theme)
                .map_err(|error| {
                    native_callback_error("enable native transparent background", error, true)
                })?;
        }
        Ok(())
    }

    pub fn set_local_canvas_wallpaper(
        &self,
        runtime_id: &str,
        surface_id: &str,
        image: &str,
        width: f64,
        height: f64,
        offset_x: f64,
        offset_y: f64,
    ) -> Result<(), ProtocolError> {
        if (!image.is_empty() && !valid_canvas_wallpaper(image))
            || ![width, height, offset_x, offset_y]
                .iter()
                .all(|value| value.is_finite())
            || !(1.0..=32768.0).contains(&width)
            || !(1.0..=32768.0).contains(&height)
            || offset_x.abs() > 65536.0
            || offset_y.abs() > 65536.0
        {
            return Err(callback_error(
                ErrorCode::InvalidArgument,
                "invalid native Canvas wallpaper",
                false,
            ));
        }
        let label = self.surface_label(runtime_id, surface_id)?;
        let image_json = serde_json::to_string(image).map_err(|_| {
            callback_error(ErrorCode::InvalidArgument, "invalid wallpaper image", false)
        })?;
        let script = format!(
            "(() => {{ if (location.origin !== 'https://chatgpt.com') return false; if (!window.__codemcpCanvasWallpaper) {{ {} }} return window.__codemcpCanvasWallpaper?.({}, {}, {}, {}, {}); }})()",
            APPEARANCE_BOOTSTRAP, image_json, width, height, offset_x, offset_y
        );
        let result = self
            .adapter
            .evaluate(&label, &script)
            .map_err(|error| native_callback_error("apply native Canvas wallpaper", error, true))?;
        if result != "true" {
            return Err(callback_error(
                ErrorCode::Unavailable,
                "ChatGPT document is not ready for Canvas wallpaper",
                true,
            ));
        }
        Ok(())
    }

    /// Apply an allowlisted visual companion to any owned ChatGPT surface.
    /// Never evaluate user-supplied JS or transfer Desktop pixels.
    pub fn set_local_canvas_effect(
        &self,
        runtime_id: &str,
        surface_id: &str,
        effect: &str,
        animate: bool,
    ) -> Result<(), ProtocolError> {
        if !matches!(
            effect,
            "none" | "grid" | "ripple" | "clouds" | "glitch" | "vhs"
        ) {
            return Err(callback_error(
                ErrorCode::InvalidArgument,
                "invalid native Canvas effect",
                false,
            ));
        }
        let label = self.surface_label(runtime_id, surface_id)?;
        let script = format!(
            "(() => {{ if (location.origin !== 'https://chatgpt.com') return false; if (!window.__codemcpCanvasEffect) {{ {} }} return window.__codemcpCanvasEffect?.({}, {}) === true; }})()",
            APPEARANCE_BOOTSTRAP,
            serde_json::to_string(effect).expect("allowlisted effect is valid JSON"),
            animate
        );
        let applied = self
            .adapter
            .evaluate(&label, &script)
            .map_err(|error| native_callback_error("apply native Canvas effect", error, true))?;
        if applied != "true" {
            return Err(callback_error(
                ErrorCode::Unavailable,
                "ChatGPT document is not ready for Canvas effect",
                true,
            ));
        }
        Ok(())
    }

    /// Configure exact Prompt names on the primary ChatGPT WebView only.
    /// Third-party page JS never receives access to Go operations or Tauri IPC.
    pub fn set_local_slash_prompt_names(
        &self,
        runtime_id: &str,
        surface_id: &str,
        names: Vec<String>,
    ) -> Result<(), ProtocolError> {
        if !self.is_primary_surface(runtime_id, surface_id)
            || names.len() > 128
            || names.iter().any(|name| {
                name.is_empty()
                    || name.len() > 72
                    || !name.bytes().enumerate().all(|(index, value)| {
                        value.is_ascii_alphanumeric()
                            || (index > 0 && matches!(value, b'.' | b'_' | b'-'))
                    })
            })
        {
            return Err(callback_error(
                ErrorCode::InvalidArgument,
                "invalid primary slash Prompt names",
                false,
            ));
        }
        let label = self.surface_label(runtime_id, surface_id)?;
        let encoded = serde_json::to_string(&names).map_err(|_| {
            callback_error(ErrorCode::InvalidArgument, "invalid Prompt names", false)
        })?;
        let script = format!(
            "(() => {{ if (location.origin !== 'https://chatgpt.com') return false; if (!window.__codemcpSlashPromptBridge) {{ {} }} return window.__codemcpSlashPromptBridge?.configure({}) === true; }})()",
            SLASH_PROMPT_BOOTSTRAP, encoded
        );
        let result = self.adapter.evaluate(&label, &script).map_err(|error| {
            native_callback_error("configure primary slash Prompts", error, true)
        })?;
        if result != "true" {
            return Err(callback_error(
                ErrorCode::Unavailable,
                "primary Prompt composer is not ready",
                true,
            ));
        }
        Ok(())
    }

    /// Drain a single submitted Prompt name without reading or sending any
    /// non-Prompt ChatGPT text, conversation content, or browser credentials.
    pub fn take_local_slash_prompt(
        &self,
        runtime_id: &str,
        surface_id: &str,
    ) -> Result<Option<String>, ProtocolError> {
        if !self.is_primary_surface(runtime_id, surface_id) {
            return Err(callback_error(
                ErrorCode::InvalidArgument,
                "not a primary ChatGPT surface",
                false,
            ));
        }
        let label = self.surface_label(runtime_id, surface_id)?;
        let result = self.adapter.evaluate(&label,
            "(() => location.origin === 'https://chatgpt.com' ? window.__codemcpSlashPromptBridge?.take() ?? null : null)()"
        ).map_err(|error| native_callback_error("receive primary slash Prompt", error, true))?;
        let value: Option<String> = serde_json::from_str(&result).map_err(|_| {
            callback_error(
                ErrorCode::Internal,
                "invalid primary slash Prompt response",
                false,
            )
        })?;
        Ok(value.filter(|name| !name.is_empty() && name.len() <= 72))
    }

    /// Replace an exact typed slash token inside the primary composer.
    /// Only trusted Desktop runtime code may supply already-rendered text.
    /// Neither this method nor the page sends a ChatGPT message.
    pub fn apply_local_slash_prompt(
        &self,
        runtime_id: &str,
        surface_id: &str,
        name: &str,
        text: &str,
    ) -> Result<bool, ProtocolError> {
        if !self.is_primary_surface(runtime_id, surface_id)
            || name.is_empty()
            || name.len() > 72
            || !name.bytes().enumerate().all(|(i, byte)| {
                byte.is_ascii_alphanumeric() || (i > 0 && matches!(byte, b'.' | b'_' | b'-'))
            })
            || text.len() > 65536
        {
            return Err(callback_error(
                ErrorCode::InvalidArgument,
                "invalid primary slash Prompt expansion",
                false,
            ));
        }
        let label = self.surface_label(runtime_id, surface_id)?;
        let encoded_name = serde_json::to_string(name).map_err(|_| {
            callback_error(
                ErrorCode::InvalidArgument,
                "invalid slash Prompt name",
                false,
            )
        })?;
        let action = if text.is_empty() {
            format!("window.__codemcpSlashPromptBridge?.fail({encoded_name}) === true")
        } else {
            let encoded_text = serde_json::to_string(text).map_err(|_| {
                callback_error(
                    ErrorCode::InvalidArgument,
                    "invalid slash Prompt content",
                    false,
                )
            })?;
            format!(
                "window.__codemcpSlashPromptBridge?.apply({encoded_name}, {encoded_text}) === true"
            )
        };
        let script = format!("(() => location.origin === 'https://chatgpt.com' && ({action}))()");
        let result = self
            .adapter
            .evaluate(&label, &script)
            .map_err(|error| native_callback_error("expand primary slash Prompt", error, true))?;
        Ok(result == "true")
    }

    pub fn set_local_bounds(
        &self,
        runtime_id: &str,
        surface_id: &str,
        bounds: SurfaceBounds,
    ) -> Result<(), ProtocolError> {
        validate_bounds(bounds)?;
        let label = self.surface_label(runtime_id, surface_id)?;
        self.adapter
            .set_bounds(&label, bounds)
            .map_err(|error| native_callback_error("resize Desktop WebSurface", error, true))
    }

    pub fn reconcile_local_bounds(
        &self,
        runtime_id: &str,
        surface_id: &str,
        bounds: SurfaceBounds,
    ) -> Result<bool, ProtocolError> {
        validate_bounds(bounds)?;
        let label = self.surface_label(runtime_id, surface_id)?;
        // The runtime can still own a surface after WebView2 closes its
        // controller. Restore only the primary: managed-agent tabs are owned
        // by running executions and must not be replaced behind their backs.
        let recreated = if self.is_primary_surface(runtime_id, surface_id)
            && !self.adapter.is_attached(&label)
        {
            let _guard = self.primary_recovery.lock().map_err(|_| {
                callback_error(
                    ErrorCode::Unavailable,
                    "Desktop primary recovery is unavailable",
                    true,
                )
            })?;
            if self.adapter.is_attached(&label) {
                false
            } else {
                if !self.is_primary_surface(runtime_id, surface_id) {
                    return Err(callback_error(
                        ErrorCode::NotFound,
                        "Desktop primary surface was released during recovery",
                        true,
                    ));
                }
                self.adapter.create(&label, true).map_err(|error| {
                    native_callback_error("restore Desktop primary WebView", error, true)
                })?;
                if !self.is_primary_surface(runtime_id, surface_id) {
                    let _ = self.adapter.close(&label);
                    return Err(callback_error(
                        ErrorCode::NotFound,
                        "Desktop primary surface was released during recovery",
                        true,
                    ));
                }
                let url = self
                    .primary_last_url
                    .lock()
                    .ok()
                    .and_then(|saved| saved.as_ref().and_then(|url| Url::parse(url).ok()))
                    .unwrap_or_else(|| Url::parse(PRIMARY_HOME_URL).expect("valid primary URL"));
                if let Err(error) = self.adapter.navigate(&label, url) {
                    let _ = self.adapter.close(&label);
                    return Err(native_callback_error(
                        "restore Desktop primary URL",
                        error,
                        true,
                    ));
                }
                true
            }
        } else {
            false
        };
        self.adapter
            .reconcile_bounds(&label, bounds)
            .map(|reconciled| recreated || reconciled)
            .map_err(|error| {
                native_callback_error("reconcile Desktop WebSurface bounds", error, true)
            })
    }

    pub fn set_local_visibility(
        &self,
        runtime_id: &str,
        surface_id: &str,
        visible: bool,
    ) -> Result<(), ProtocolError> {
        let label = self.surface_label(runtime_id, surface_id)?;
        if self.is_primary_surface(runtime_id, surface_id) {
            self.capture_primary_url(&label);
        }
        self.adapter.set_visible(&label, visible).map_err(|error| {
            native_callback_error("change Desktop WebSurface visibility", error, true)
        })
    }

    fn is_primary_surface(&self, runtime_id: &str, surface_id: &str) -> bool {
        self.surfaces
            .lock()
            .ok()
            .and_then(|surfaces| {
                surfaces
                    .get(&SurfaceKey {
                        runtime_id: runtime_id.to_owned(),
                        surface_id: surface_id.to_owned(),
                    })
                    .map(|record| record.primary)
            })
            .unwrap_or(false)
    }

    pub fn focus_local_surface(
        &self,
        runtime_id: &str,
        surface_id: &str,
    ) -> Result<(), ProtocolError> {
        let label = self.surface_label(runtime_id, surface_id)?;
        self.adapter
            .focus(&label)
            .map_err(|error| native_callback_error("focus Desktop WebSurface", error, true))
    }

    fn prepare_login(
        &self,
        runtime_id: &str,
        request: ProfileLoginPrepareRequest,
    ) -> Result<ProfileLoginPrepareResponse, ProtocolError> {
        self.validate_profile_id(&request.profile_id)?;
        let label = self.surface_label(runtime_id, &request.surface_id)?;
        self.adapter
            .set_visible(&label, true)
            .and_then(|_| self.adapter.focus(&label))
            .map_err(|error| native_callback_error("prepare Desktop profile login", error, true))?;
        Ok(ProfileLoginPrepareResponse { prepared: true })
    }

    fn verify_login(
        &self,
        runtime_id: &str,
        request: ProfileLoginVerifyRequest,
    ) -> Result<ProfileLoginVerifyResponse, ProtocolError> {
        self.validate_profile_id(&request.profile_id)?;
        let _ = self.surface_label(runtime_id, &request.surface_id)?;
        (self.persist_profile_ready)(request.authenticated).map_err(|_| {
            callback_error(
                ErrorCode::Internal,
                "persist Desktop profile readiness failed",
                false,
            )
        })?;
        self.profile_ready
            .store(request.authenticated, Ordering::SeqCst);
        Ok(ProfileLoginVerifyResponse { accepted: true })
    }

    fn logout_profile(
        &self,
        request: ProfileLogoutRequest,
    ) -> Result<ProfileLogoutResponse, ProtocolError> {
        self.validate_profile_id(&request.profile_id)?;
        self.release_all();
        let cleanup_label = profile_cleanup_label(&self.profile_id)?;
        self.adapter
            .create(&cleanup_label, false)
            .map_err(|error| {
                native_callback_error("create Desktop profile cleanup surface", error, false)
            })?;
        let clear_result = self.adapter.clear_all_browsing_data(&cleanup_label);
        let close_result = self.adapter.close(&cleanup_label);
        if let Err(error) = clear_result {
            return Err(native_callback_error(
                "clear Desktop OpenAI profile",
                error,
                false,
            ));
        }
        if let Err(error) = close_result {
            return Err(native_callback_error(
                "close Desktop profile cleanup surface",
                error,
                false,
            ));
        }
        self.profile_ready.store(false, Ordering::SeqCst);
        // Logout must clear even a legacy/invalid stored URL that was ignored
        // during initialization. Serialize with in-flight URL snapshots.
        let mut primary_last_url = self.primary_last_url.lock().map_err(|_| {
            callback_error(
                ErrorCode::Internal,
                "Desktop primary URL state is unavailable",
                false,
            )
        })?;
        (self.persist_primary_last_url)(None).map_err(|_| {
            callback_error(
                ErrorCode::Internal,
                "clear Desktop primary URL failed",
                false,
            )
        })?;
        *primary_last_url = None;
        (self.persist_profile_ready)(false).map_err(|_| {
            callback_error(
                ErrorCode::Internal,
                "persist Desktop profile readiness failed",
                false,
            )
        })?;
        Ok(ProfileLogoutResponse { cleared: true })
    }

    fn surface_label(&self, runtime_id: &str, surface_id: &str) -> Result<String, ProtocolError> {
        validate_surface_id(surface_id)?;
        let key = SurfaceKey {
            runtime_id: runtime_id.to_owned(),
            surface_id: surface_id.to_owned(),
        };
        self.lock_surfaces()?
            .get(&key)
            .map(|record| record.label.clone())
            .ok_or_else(|| {
                callback_error(
                    ErrorCode::NotFound,
                    "Desktop WebSurface does not belong to the active runtime",
                    false,
                )
            })
    }

    fn ensure_supported(&self) -> Result<(), ProtocolError> {
        if self.adapter.supported() {
            Ok(())
        } else {
            Err(callback_error(
                ErrorCode::Unsupported,
                "native WebSurface hosting is unavailable on this platform",
                false,
            ))
        }
    }

    fn validate_profile_id(&self, profile_id: &str) -> Result<(), ProtocolError> {
        validate_id("profile_id", profile_id, "profile", 8).map_err(|error| {
            callback_error(ErrorCode::InvalidArgument, &error.to_string(), false)
        })?;
        if profile_id != self.profile_id {
            return Err(callback_error(
                ErrorCode::Conflict,
                "Desktop profile identity does not match this launcher",
                false,
            ));
        }
        Ok(())
    }

    fn lock_surfaces(
        &self,
    ) -> Result<std::sync::MutexGuard<'_, HashMap<SurfaceKey, SurfaceRecord>>, ProtocolError> {
        self.surfaces.lock().map_err(|_| {
            callback_error(
                ErrorCode::Internal,
                "Desktop WebSurface registry lock is poisoned",
                false,
            )
        })
    }
}

struct RuntimeSurfaceCallbacks {
    host: Arc<DesktopSurfaceHost>,
    runtime_id: String,
}

#[async_trait]
impl CallbackHandler for RuntimeSurfaceCallbacks {
    async fn handle(
        &self,
        name: &str,
        payload: Option<Value>,
    ) -> Result<Option<Value>, ProtocolError> {
        let payload = payload.unwrap_or(Value::Null);
        let response = match name {
            SURFACE_CREATE_CALLBACK => {
                let request = decode_callback_payload(payload)?;
                let host = self.host.clone();
                let runtime_id = self.runtime_id.clone();
                let response =
                    run_native_callback(move || host.create_surface(&runtime_id, request)).await?;
                serde_json::to_value(response)
            }
            SURFACE_NAVIGATE_CALLBACK => {
                let request = decode_callback_payload(payload)?;
                let host = self.host.clone();
                let runtime_id = self.runtime_id.clone();
                run_native_callback(move || host.navigate_surface(&runtime_id, request)).await?;
                Ok(json!({}))
            }
            SURFACE_EVALUATE_CALLBACK => {
                let request = decode_callback_payload(payload)?;
                let host = self.host.clone();
                let runtime_id = self.runtime_id.clone();
                let response =
                    run_native_callback(move || host.evaluate_surface(&runtime_id, request))
                        .await?;
                serde_json::to_value(response)
            }
            SCREENSHOT_OPEN => {
                let request = decode_callback_payload(payload)?;
                let host = self.host.clone();
                let runtime_id = self.runtime_id.clone();
                let response =
                    run_native_callback(move || host.open_screenshot(&runtime_id, request)).await?;
                Ok(response)
            }
            SCREENSHOT_CHUNK => {
                let request = decode_callback_payload(payload)?;
                let host = self.host.clone();
                let runtime_id = self.runtime_id.clone();
                let response =
                    run_native_callback(move || host.screenshot_chunk(&runtime_id, request))
                        .await?;
                Ok(response)
            }
            SCREENSHOT_CLOSE => {
                let request = decode_callback_payload(payload)?;
                let host = self.host.clone();
                let runtime_id = self.runtime_id.clone();
                run_native_callback(move || host.screenshot_close(&runtime_id, request)).await?;
                Ok(json!({}))
            }
            SURFACE_CLOSE_CALLBACK => {
                let request = decode_callback_payload(payload)?;
                let host = self.host.clone();
                let runtime_id = self.runtime_id.clone();
                run_native_callback(move || host.close_surface(&runtime_id, request)).await?;
                Ok(json!({}))
            }
            SURFACE_FOCUS_CALLBACK => {
                let request = decode_callback_payload(payload)?;
                let host = self.host.clone();
                let runtime_id = self.runtime_id.clone();
                run_native_callback(move || host.focus_surface(&runtime_id, request)).await?;
                Ok(json!({}))
            }
            SURFACE_VISIBILITY_CALLBACK => {
                let request = decode_callback_payload(payload)?;
                let host = self.host.clone();
                let runtime_id = self.runtime_id.clone();
                run_native_callback(move || host.set_surface_visibility(&runtime_id, request))
                    .await?;
                Ok(json!({}))
            }
            PROFILE_LOGIN_PREPARE_CALLBACK => {
                let request = decode_callback_payload(payload)?;
                let host = self.host.clone();
                let runtime_id = self.runtime_id.clone();
                let response =
                    run_native_callback(move || host.prepare_login(&runtime_id, request)).await?;
                serde_json::to_value(response)
            }
            PROFILE_LOGIN_VERIFY_CALLBACK => {
                let request = decode_callback_payload(payload)?;
                let host = self.host.clone();
                let runtime_id = self.runtime_id.clone();
                let response =
                    run_native_callback(move || host.verify_login(&runtime_id, request)).await?;
                serde_json::to_value(response)
            }
            PROFILE_LOGOUT_CALLBACK => {
                let request = decode_callback_payload(payload)?;
                let host = self.host.clone();
                let response = run_native_callback(move || host.logout_profile(request)).await?;
                serde_json::to_value(response)
            }
            _ => {
                return Err(callback_error(
                    ErrorCode::Unsupported,
                    "desktop native callback is unsupported",
                    false,
                ))
            }
        }
        .map_err(|_| {
            callback_error(
                ErrorCode::Internal,
                "Desktop callback response could not be encoded",
                false,
            )
        })?;
        Ok(Some(response))
    }
}

async fn run_native_callback<T, F>(operation: F) -> Result<T, ProtocolError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, ProtocolError> + Send + 'static,
{
    tokio::task::spawn_blocking(operation).await.map_err(|_| {
        callback_error(
            ErrorCode::Internal,
            "Desktop native callback worker failed",
            false,
        )
    })?
}

fn decode_callback_payload<T: DeserializeOwned>(payload: Value) -> Result<T, ProtocolError> {
    serde_json::from_value(payload).map_err(|_| {
        callback_error(
            ErrorCode::InvalidArgument,
            "Desktop callback payload is invalid",
            false,
        )
    })
}

fn validate_surface_owner(request: &SurfaceCreateRequest) -> Result<(), ProtocolError> {
    match request.owner.as_str() {
        "launcher_primary" if request.agent_id.is_empty() && request.workspace_id.is_empty() => {
            Ok(())
        }
        "managed_agent" if !request.agent_id.is_empty() && !request.workspace_id.is_empty() => {
            Ok(())
        }
        "launcher_primary" | "managed_agent" => Err(callback_error(
            ErrorCode::InvalidArgument,
            "Desktop WebSurface owner metadata is inconsistent",
            false,
        )),
        _ => Err(callback_error(
            ErrorCode::InvalidArgument,
            "Desktop WebSurface owner is invalid",
            false,
        )),
    }
}

fn validate_surface_id(surface_id: &str) -> Result<(), ProtocolError> {
    validate_id("surface_id", surface_id, "surface", 8)
        .map_err(|error| callback_error(ErrorCode::InvalidArgument, &error.to_string(), false))
}

fn validate_bounds(bounds: SurfaceBounds) -> Result<(), ProtocolError> {
    if !bounds.x.is_finite()
        || !bounds.y.is_finite()
        || !bounds.width.is_finite()
        || !bounds.height.is_finite()
        || bounds.x < 0.0
        || bounds.y < 0.0
        || bounds.x > MAX_SURFACE_COORDINATE
        || bounds.y > MAX_SURFACE_COORDINATE
        || bounds.width <= 0.0
        || bounds.height <= 0.0
        || bounds.width > MAX_SURFACE_DIMENSION
        || bounds.height > MAX_SURFACE_DIMENSION
    {
        return Err(callback_error(
            ErrorCode::InvalidArgument,
            "Desktop WebSurface bounds are invalid",
            false,
        ));
    }
    Ok(())
}

fn surface_label(runtime_id: &str, surface_id: &str) -> Result<String, ProtocolError> {
    validate_id("runtime_id", runtime_id, "inst", 16)
        .map_err(|error| callback_error(ErrorCode::InvalidArgument, &error.to_string(), false))?;
    validate_surface_id(surface_id)?;
    let runtime = runtime_id.trim_start_matches("inst_");
    let surface = surface_id.trim_start_matches("surface_");
    Ok(format!("surface-{runtime}-{surface}"))
}

fn profile_cleanup_label(profile_id: &str) -> Result<String, ProtocolError> {
    validate_id("profile_id", profile_id, "profile", 8)
        .map_err(|error| callback_error(ErrorCode::InvalidArgument, &error.to_string(), false))?;
    Ok(format!(
        "profile-cleanup-{}",
        profile_id.trim_start_matches("profile_")
    ))
}

fn surface_navigation_allowed(url: &Url) -> bool {
    url.scheme() == "https" || url.as_str() == "about:blank"
}

// Remember only the ChatGPT pathname: never persist OAuth parameters, query
// strings, credentials, or a navigation outside the primary origin.
fn safe_primary_url(value: &str) -> Option<String> {
    if value.len() > MAX_SURFACE_URL_BYTES {
        return None;
    }
    let url = Url::parse(value).ok()?;
    if url.scheme() != "https"
        || url.host_str() != Some("chatgpt.com")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url.path().starts_with("/auth/")
        || url.path().starts_with("/api/")
        || (url.path() == "/"
            && url
                .query_pairs()
                .any(|(key, value)| key == "temporary-chat" && value == "true"))
    {
        return None;
    }
    Some(format!("https://chatgpt.com{}", url.path()))
}

fn callback_error(code: ErrorCode, message: &str, retryable: bool) -> ProtocolError {
    ProtocolError {
        code,
        message: message.to_owned(),
        retryable,
        stale: false,
    }
}

fn native_callback_error(action: &str, _error: Box<dyn Error>, retryable: bool) -> ProtocolError {
    callback_error(
        ErrorCode::Unavailable,
        &format!("{action} failed in the native host"),
        retryable,
    )
}

#[cfg(test)]
mod tests {
    use std::{
        collections::{HashMap, HashSet},
        sync::Mutex,
    };

    use super::*;

    const RUNTIME_A: &str = "inst_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const RUNTIME_B: &str = "inst_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const PROFILE: &str = "profile_aaaaaaaaaaaaaaaa";
    const SURFACE: &str = "surface_aaaaaaaaaaaaaaaa";

    #[test]
    fn native_geometry_mismatch_uses_device_pixels_and_allows_rounding() {
        let expected = SurfaceBounds {
            x: 160.25,
            y: 112.5,
            width: 1420.5,
            height: 860.5,
        };
        assert!(!native_bounds_differ(expected, surface_rect(expected), 1.0));
        assert!(!native_bounds_differ(expected, surface_rect(expected), 1.5));
        let rounding = SurfaceBounds {
            width: expected.width + 0.5,
            ..expected
        };
        assert!(!native_bounds_differ(expected, surface_rect(rounding), 1.5));
        let stale = SurfaceBounds {
            width: 400.0,
            height: 340.0,
            ..expected
        };
        assert!(native_bounds_differ(expected, surface_rect(stale), 1.0));
        assert!(native_bounds_differ(expected, surface_rect(stale), 1.5));
        let displaced = SurfaceBounds {
            x: expected.x + 4.0,
            ..expected
        };
        assert!(native_bounds_differ(expected, surface_rect(displaced), 1.5));
        assert!(native_bounds_differ(expected, surface_rect(expected), 0.0));
    }

    #[test]
    fn reapplying_native_bounds_never_changes_parked_presentation_state() {
        let mut state = SurfacePresentation::default();
        let full = SurfaceBounds {
            x: 144.0,
            y: 118.0,
            width: 1700.0,
            height: 900.0,
        };
        assert_eq!(state.update_bounds(full), None);
        assert_eq!(state.transition(false), parked_surface_bounds());
        assert!(!state.presented);
        assert_eq!(state.bounds, Some(full));
        assert_eq!(state.transition(true), full);
        assert!(state.presented);
        assert_eq!(state.transition(false), parked_surface_bounds());
        assert!(!state.presented);
    }

    #[test]
    fn parked_agent_surface_has_usable_layout_viewport_outside_client() {
        // Background tabs must not rely on an open React panel to render
        // their composer at a usable CSS viewport size.
        assert!(BACKGROUND_SURFACE_WIDTH >= 640.0);
        assert!(BACKGROUND_SURFACE_HEIGHT >= 480.0);
        let parked = parked_surface_bounds();
        assert!(parked.x + parked.width < 0.0);
        assert!(parked.y + parked.height < 0.0);
        assert_eq!(parked.width, BACKGROUND_SURFACE_WIDTH);
        assert_eq!(parked.height, BACKGROUND_SURFACE_HEIGHT);
    }

    #[test]
    fn cached_presentation_bounds_never_expose_a_parked_background_browser() {
        let mut presentation = SurfacePresentation::default();
        let bounds = SurfaceBounds {
            x: 24.0,
            y: 56.0,
            width: 920.0,
            height: 640.0,
        };
        assert!(presentation.update_bounds(bounds).is_none());
        let parked = presentation.transition(false);
        assert!(parked.x + parked.width < 0.0);
        let shown = presentation.transition(true);
        assert_eq!(
            (shown.x, shown.y, shown.width, shown.height),
            (24.0, 56.0, 920.0, 640.0)
        );
        let next = SurfaceBounds {
            x: 50.0,
            y: 75.0,
            width: 600.0,
            height: 450.0,
        };
        assert!(presentation.update_bounds(next).is_some());
        let parked = presentation.transition(false);
        assert!(parked.x + parked.width < 0.0);
        assert!(presentation.update_bounds(bounds).is_none());
        let restored = presentation.transition(true);
        assert_eq!(restored.x, bounds.x);
        assert_eq!(restored.width, bounds.width);
    }

    #[test]
    fn screenshot_bounds_are_bounded_and_finite() {
        assert_eq!(
            screenshot_clip(&json!({"x":2,"y":3,"width":10,"height":4})).unwrap()["scale"],
            1.0
        );
        assert!(screenshot_clip(&json!({"x":0,"y":0,"width":9000,"height":9000})).is_err());
        assert!(screenshot_clip(&json!({"x":-1,"y":0,"width":20,"height":10})).is_err());
        assert!(screenshot_clip(&json!({"x":0,"y":0,"width":0,"height":1})).is_err());
    }

    #[tokio::test]
    async fn screenshot_callback_chunks_are_runtime_scoped_and_expire_on_close() {
        let adapter = FakeAdapter::supported();
        let host = DesktopSurfaceHost::new(adapter, PROFILE.to_owned(), true, Arc::new(|_| Ok(())))
            .unwrap();
        let handler = host.callback_handler(RUNTIME_A.to_owned()).unwrap();
        handler
            .handle(
                SURFACE_CREATE_CALLBACK,
                Some(json!({"surface_id":SURFACE,"owner":"launcher_primary"})),
            )
            .await
            .unwrap();

        let result = handler
            .handle(
                SCREENSHOT_OPEN,
                Some(json!({"surface_id":SURFACE,"full_page":true})),
            )
            .await
            .unwrap()
            .unwrap();
        let capture_id = result["capture_id"].as_str().unwrap().to_owned();
        assert_eq!(result["total_bytes"], 8);
        assert_eq!(result["chunk_size"], SCREENSHOT_CHUNK_SIZE);

        let read = handler
            .handle(
                SCREENSHOT_CHUNK,
                Some(json!({"surface_id":SURFACE,"capture_id":capture_id,"offset":0})),
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(read["data"], "QUFBQQ==");
        assert_eq!(read["next_offset"], 8);

        let other_runtime = host.callback_handler(RUNTIME_B.to_owned()).unwrap();
        assert!(other_runtime
            .handle(
                SCREENSHOT_CHUNK,
                Some(json!({"surface_id":SURFACE,"capture_id":capture_id,"offset":0}))
            )
            .await
            .is_err());
        assert!(handler.handle(
            SCREENSHOT_CHUNK, Some(json!({"surface_id":"surface_bbbbbbbbbbbbbbbb","capture_id":capture_id,"offset":0}))
        ).await.is_err());
        handler
            .handle(
                SCREENSHOT_CLOSE,
                Some(json!({"surface_id":SURFACE,"capture_id":capture_id})),
            )
            .await
            .unwrap();
        assert!(handler
            .handle(
                SCREENSHOT_CHUNK,
                Some(json!({"surface_id":SURFACE,"capture_id":capture_id,"offset":0}))
            )
            .await
            .is_err());
    }

    #[tokio::test]
    async fn screenshot_selector_is_quoted_and_cannot_be_script_source() {
        let adapter = FakeAdapter::supported();
        let host = DesktopSurfaceHost::new(
            adapter.clone(),
            PROFILE.to_owned(),
            true,
            Arc::new(|_| Ok(())),
        )
        .unwrap();
        let handler = host.callback_handler(RUNTIME_A.to_owned()).unwrap();
        handler
            .handle(
                SURFACE_CREATE_CALLBACK,
                Some(json!({"surface_id":SURFACE,"owner":"launcher_primary"})),
            )
            .await
            .unwrap();
        adapter.state.lock().unwrap().evaluation_result =
            json!({"x":0,"y":0,"width":20,"height":12}).to_string();
        let selector = "button[title=\"');evil();('\\\"]";
        let response = handler
            .handle(
                SCREENSHOT_OPEN,
                Some(json!({"surface_id":SURFACE,"selector":selector})),
            )
            .await
            .unwrap()
            .unwrap();
        assert!(response["capture_id"].is_string());
        let actual_script = adapter
            .state
            .lock()
            .unwrap()
            .evaluated_scripts
            .last()
            .cloned()
            .unwrap();
        assert!(actual_script.contains(&serde_json::to_string(selector).unwrap()));
        assert!(handler
            .handle(
                SCREENSHOT_OPEN,
                Some(json!({"surface_id":SURFACE,"selector":"body","full_page":true}))
            )
            .await
            .is_err());
    }

    #[test]
    fn devtools_evaluation_decodes_awaited_json_and_rejects_unresolved_results() {
        let parameters: Value =
            serde_json::from_str(&devtools_evaluation_parameters("(async()=>42)()").unwrap())
                .unwrap();
        assert_eq!(parameters["expression"], "(async()=>42)()");
        assert_eq!(parameters["awaitPromise"], true);
        assert_eq!(parameters["returnByValue"], true);
        let reply = r#"{"result":{"type":"object","value":{"origin_ok":true,"authenticated":true,"account":{"name":"User"}}}}"#;
        let parsed = parse_devtools_evaluation(reply).expect("awaited result");
        let value: Value = serde_json::from_str(&parsed).unwrap();
        assert_eq!(value["origin_ok"], true);
        assert_eq!(value["authenticated"], true);
        assert_eq!(value["account"]["name"], "User");
        assert_eq!(
            parse_devtools_evaluation(r#"{"result":{"type":"boolean","value":false}}"#).unwrap(),
            "false"
        );
        assert!(parse_devtools_evaluation(
            r#"{"result":{"type":"object","description":"Promise"}}"#
        )
        .is_err());
        assert!(parse_devtools_evaluation(
            r#"{"exceptionDetails":{"text":"sensitive exception text"}}"#
        )
        .is_err());
        assert!(parse_devtools_evaluation("not JSON").is_err());
    }

    #[test]
    fn color_scheme_emulation_sets_system_media_without_overriding_chatgpt_theme() {
        for theme in ["light", "dark"] {
            let parameters: Value =
                serde_json::from_str(&color_scheme_media_parameters(theme).unwrap()).unwrap();
            assert_eq!(
                parameters,
                json!({"features":[{"name":"prefers-color-scheme","value":theme}]})
            );
        }
        assert!(color_scheme_media_parameters("system").is_err());
        assert!(!APPEARANCE_BOOTSTRAP.contains("classList"));
        assert!(!APPEARANCE_BOOTSTRAP.contains("data-theme"));
        assert!(APPEARANCE_BOOTSTRAP.contains("@media(prefers-color-scheme:dark)"));
        assert!(APPEARANCE_BOOTSTRAP.contains("--main-surface-primary"));
        assert!(APPEARANCE_BOOTSTRAP.contains("--sidebar-surface-primary"));
        assert!(APPEARANCE_BOOTSTRAP.contains("background-color:transparent!important"));
        assert!(APPEARANCE_BOOTSTRAP.contains("style?.remove()"));
    }

    #[test]
    fn canvas_wallpaper_payload_accepts_bounded_webp_data_only() {
        assert!(valid_canvas_wallpaper("data:image/webp;base64,AAAA"));
        assert!(!valid_canvas_wallpaper("data:image/png;base64,AAAA"));
        assert!(!valid_canvas_wallpaper("https://example.com/image.webp"));
        assert!(!valid_canvas_wallpaper("data:image/webp;base64,"));
        assert!(!valid_canvas_wallpaper("data:image/webp;base64,A;();"));
        assert!(!valid_canvas_wallpaper(&format!(
            "{}{}",
            CANVAS_WALLPAPER_PREFIX,
            "A".repeat(MAX_CANVAS_WALLPAPER_BYTES)
        )));
    }

    #[derive(Default)]
    struct FakeAdapterState {
        labels: HashSet<String>,
        bounds: HashMap<String, SurfaceBounds>,
        visibility: HashMap<String, bool>,
        focused: Vec<String>,
        navigations: Vec<(String, String)>,
        closed: Vec<String>,
        cleared: Vec<String>,
        evaluation_result: String,
        color_schemes: Vec<(String, String)>,
        canvas_backdrops: Vec<(String, bool, String)>,
        created_surfaces: Vec<(String, bool)>,
        appearance_events: Vec<&'static str>,
        evaluated_scripts: Vec<String>,
    }

    struct FakeAdapter {
        supported: bool,
        state: Mutex<FakeAdapterState>,
    }

    impl FakeAdapter {
        fn supported() -> Arc<Self> {
            Arc::new(Self {
                supported: true,
                state: Mutex::new(FakeAdapterState {
                    evaluation_result: r#"{"ok":true}"#.to_owned(),
                    ..FakeAdapterState::default()
                }),
            })
        }

        fn unsupported() -> Arc<Self> {
            Arc::new(Self {
                supported: false,
                state: Mutex::new(FakeAdapterState::default()),
            })
        }
    }

    impl NativeWebSurfaceAdapter for FakeAdapter {
        fn supported(&self) -> bool {
            self.supported
        }
        fn is_attached(&self, label: &str) -> bool {
            self.state.lock().unwrap().labels.contains(label)
        }

        fn create(&self, label: &str, primary: bool) -> SurfaceResult<()> {
            let mut state = self.state.lock().unwrap();
            state.labels.insert(label.to_owned());
            state.created_surfaces.push((label.to_owned(), primary));
            Ok(())
        }

        fn close(&self, label: &str) -> SurfaceResult<()> {
            let mut state = self.state.lock().unwrap();
            state.labels.remove(label);
            state.closed.push(label.to_owned());
            Ok(())
        }

        fn clear_all_browsing_data(&self, label: &str) -> SurfaceResult<()> {
            self.state.lock().unwrap().cleared.push(label.to_owned());
            Ok(())
        }

        fn set_bounds(&self, label: &str, bounds: SurfaceBounds) -> SurfaceResult<()> {
            self.state
                .lock()
                .unwrap()
                .bounds
                .insert(label.to_owned(), bounds);
            Ok(())
        }

        fn set_visible(&self, label: &str, visible: bool) -> SurfaceResult<()> {
            self.state
                .lock()
                .unwrap()
                .visibility
                .insert(label.to_owned(), visible);
            Ok(())
        }

        fn focus(&self, label: &str) -> SurfaceResult<()> {
            self.state.lock().unwrap().focused.push(label.to_owned());
            Ok(())
        }

        fn navigate(&self, label: &str, url: Url) -> SurfaceResult<()> {
            self.state
                .lock()
                .unwrap()
                .navigations
                .push((label.to_owned(), url.to_string()));
            Ok(())
        }

        fn current_url(&self, label: &str) -> SurfaceResult<Url> {
            let state = self.state.lock().unwrap();
            let url = state
                .navigations
                .iter()
                .rev()
                .find(|(candidate, _)| candidate == label)
                .map(|(_, url)| url.as_str())
                .unwrap_or("about:blank");
            Ok(Url::parse(url)?)
        }

        fn evaluate(&self, _label: &str, script: &str) -> SurfaceResult<String> {
            let mut state = self.state.lock().unwrap();
            state.appearance_events.push("evaluate");
            state.evaluated_scripts.push(script.to_owned());
            Ok(state.evaluation_result.clone())
        }

        fn devtools(&self, _label: &str, method: &str, _params: &str) -> SurfaceResult<String> {
            match method {
                "Page.captureScreenshot" => Ok(json!({"data":"QUFBQQ=="}).to_string()),
                "Page.getLayoutMetrics" => Ok(json!({
                    "cssContentSize": {"width": 20, "height": 10}
                })
                .to_string()),
                _ => Err(io::Error::other("unknown test DevTools method").into()),
            }
        }

        fn set_preferred_color_scheme(&self, label: &str, theme: &str) -> SurfaceResult<()> {
            self.state
                .lock()
                .unwrap()
                .color_schemes
                .push((label.to_owned(), theme.to_owned()));
            Ok(())
        }

        fn set_canvas_transparent(
            &self,
            label: &str,
            enabled: bool,
            theme: &str,
        ) -> SurfaceResult<()> {
            let mut state = self.state.lock().unwrap();
            state.appearance_events.push("native_background");
            state
                .canvas_backdrops
                .push((label.to_owned(), enabled, theme.to_owned()));
            Ok(())
        }
    }

    #[tokio::test]
    async fn missing_primary_controller_recovers_without_replacing_managed_agents() {
        let adapter = FakeAdapter::supported();
        let host = DesktopSurfaceHost::with_primary_url(
            adapter.clone(),
            PROFILE.to_owned(),
            true,
            Arc::new(|_| Ok(())),
            Some("https://chatgpt.com/c/recovered".to_owned()),
            Arc::new(|_| Ok(())),
        )
        .unwrap();
        let callbacks = host.callback_handler(RUNTIME_A.to_owned()).unwrap();
        callbacks
            .handle(
                SURFACE_CREATE_CALLBACK,
                Some(json!({
                    "surface_id": SURFACE, "owner": "launcher_primary"
                })),
            )
            .await
            .unwrap();
        let managed_id = "surface_bbbbbbbbbbbbbbbb";
        callbacks
            .handle(
                SURFACE_CREATE_CALLBACK,
                Some(json!({
                    "surface_id": managed_id,
                    "owner": "managed_agent",
                    "agent_id": "agent_bbbbbbbbbbbbbbbb",
                    "workspace_id": "ws_test"
                })),
            )
            .await
            .unwrap();
        let primary_label = surface_label(RUNTIME_A, SURFACE).unwrap();
        let managed_label = surface_label(RUNTIME_A, managed_id).unwrap();
        {
            let mut state = adapter.state.lock().unwrap();
            state.labels.remove(&primary_label);
            state.labels.remove(&managed_label);
        }
        // A repeated create must not falsely acknowledge a missing native
        // controller before the presenter's recovery has replaced it.
        let error = callbacks
            .handle(
                SURFACE_CREATE_CALLBACK,
                Some(json!({ "surface_id": SURFACE, "owner": "launcher_primary" })),
            )
            .await
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::Unavailable);
        assert!(error.retryable);
        let bounds = SurfaceBounds {
            x: 16.0,
            y: 32.0,
            width: 800.0,
            height: 600.0,
        };
        assert!(host
            .reconcile_local_bounds(RUNTIME_A, SURFACE, bounds)
            .unwrap());
        assert!(!host
            .reconcile_local_bounds(RUNTIME_A, SURFACE, bounds)
            .unwrap());
        assert!(!host
            .reconcile_local_bounds(RUNTIME_A, managed_id, bounds)
            .unwrap());
        let state = adapter.state.lock().unwrap();
        assert!(state.labels.contains(&primary_label));
        assert!(!state.labels.contains(&managed_label));
        assert_eq!(
            state
                .created_surfaces
                .iter()
                .filter(|(label, _)| label == &primary_label)
                .count(),
            2
        );
        assert_eq!(
            state
                .created_surfaces
                .iter()
                .filter(|(label, _)| label == &managed_label)
                .count(),
            1
        );
        assert!(state
            .navigations
            .contains(&(primary_label, "https://chatgpt.com/c/recovered".to_owned(),)));
    }

    #[tokio::test]
    async fn managed_browser_turn_runs_without_a_mounted_workspace_or_remount() {
        let adapter = FakeAdapter::supported();
        let host = DesktopSurfaceHost::new(
            adapter.clone(),
            PROFILE.to_owned(),
            true,
            Arc::new(|_| Ok(())),
        )
        .unwrap();
        let callbacks = host.callback_handler(RUNTIME_A.to_owned()).unwrap();
        let agent_surface = "surface_bbbbbbbbbbbbbbbb";
        callbacks
            .handle(
                SURFACE_CREATE_CALLBACK,
                Some(json!({
                    "surface_id": agent_surface,
                    "owner": "managed_agent",
                    "agent_id": "agent_bbbbbbbbbbbbbbbb",
                    "workspace_id": "ws_test"
                })),
            )
            .await
            .unwrap();
        // The Tauri window owns this browser before any React region exists.
        callbacks
            .handle(
                SURFACE_NAVIGATE_CALLBACK,
                Some(json!({"surface_id":agent_surface,"url":"https://chatgpt.com/"})),
            )
            .await
            .unwrap();
        callbacks
            .handle(
                SURFACE_VISIBILITY_CALLBACK,
                Some(json!({"surface_id":agent_surface,"visible":false})),
            )
            .await
            .unwrap();
        let evaluated = callbacks
            .handle(
                SURFACE_EVALUATE_CALLBACK,
                Some(json!({"surface_id":agent_surface,"expression":"({ok:true})"})),
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(evaluated, json!({"value":{"ok":true}}));

        host.set_local_bounds(
            RUNTIME_A,
            agent_surface,
            SurfaceBounds {
                x: 100.0,
                y: 80.0,
                width: 750.0,
                height: 600.0,
            },
        )
        .unwrap();
        host.set_local_visibility(RUNTIME_A, agent_surface, true)
            .unwrap();
        host.set_local_visibility(RUNTIME_A, agent_surface, false)
            .unwrap();
        assert!(host.owned_surface_ids(RUNTIME_A).contains(agent_surface));
        let label = surface_label(RUNTIME_A, agent_surface).unwrap();
        let state = adapter.state.lock().unwrap();
        assert_eq!(state.created_surfaces, vec![(label.clone(), false)]);
        assert!(state.closed.is_empty());
        assert_eq!(state.visibility.get(&label), Some(&false));
        assert_eq!(state.evaluated_scripts, vec!["({ok:true})"]);
        drop(state);

        host.release_runtime(RUNTIME_A);
        assert_eq!(adapter.state.lock().unwrap().closed, vec![label]);
    }

    #[tokio::test]
    async fn appearance_emulates_media_for_primary_and_agents_and_requires_canvas_acknowledgment() {
        let adapter = FakeAdapter::supported();
        let host = DesktopSurfaceHost::new(
            adapter.clone(),
            PROFILE.to_owned(),
            true,
            Arc::new(|_| Ok(())),
        )
        .unwrap();
        let callbacks = host.callback_handler(RUNTIME_A.to_owned()).unwrap();
        callbacks
            .handle(
                SURFACE_CREATE_CALLBACK,
                Some(json!({"surface_id": SURFACE, "owner": "launcher_primary"})),
            )
            .await
            .unwrap();
        let managed_id = "surface_bbbbbbbbbbbbbbbb";
        callbacks
            .handle(
                SURFACE_CREATE_CALLBACK,
                Some(json!({
                    "surface_id": managed_id,
                    "owner": "managed_agent",
                    "agent_id": "agent_bbbbbbbbbbbbbbbb",
                    "workspace_id": "ws_test"
                })),
            )
            .await
            .unwrap();
        adapter.state.lock().unwrap().evaluation_result = "true".to_owned();
        host.set_local_appearance(RUNTIME_A, SURFACE, "light", false, 25)
            .unwrap();
        host.set_local_appearance(RUNTIME_A, SURFACE, "dark", true, 75)
            .unwrap();
        host.set_local_appearance(RUNTIME_A, SURFACE, "light", false, 25)
            .unwrap();
        assert_eq!(
            adapter.state.lock().unwrap().appearance_events,
            vec![
                "native_background",
                "evaluate",
                "evaluate",
                "native_background",
                "native_background",
                "evaluate",
            ]
        );
        let label = surface_label(RUNTIME_A, SURFACE).unwrap();
        let managed_label = surface_label(RUNTIME_A, managed_id).unwrap();
        assert_eq!(
            adapter.state.lock().unwrap().created_surfaces,
            vec![(label.clone(), true), (managed_label, false)]
        );
        assert_eq!(
            adapter.state.lock().unwrap().color_schemes,
            vec![
                (label.clone(), "light".to_owned()),
                (label.clone(), "dark".to_owned()),
                (label.clone(), "light".to_owned())
            ]
        );
        assert_eq!(
            adapter.state.lock().unwrap().canvas_backdrops,
            vec![
                (label.clone(), false, "light".to_owned()),
                (label.clone(), true, "dark".to_owned()),
                (label, false, "light".to_owned())
            ]
        );
        host.set_local_appearance(RUNTIME_A, managed_id, "dark", true, 75)
            .unwrap();
        let state = adapter.state.lock().unwrap();
        assert!(state.canvas_backdrops.contains(&(
            surface_label(RUNTIME_A, managed_id).unwrap(),
            true,
            "dark".to_owned()
        )));
        assert!(state
            .evaluated_scripts
            .last()
            .unwrap()
            .contains("window.__codemcpCanvas"));
        drop(state);
        assert!(host
            .set_local_appearance(RUNTIME_A, SURFACE, "system", false, 25)
            .is_err());
        assert!(host
            .set_local_appearance(RUNTIME_A, SURFACE, "dark", false, 101)
            .is_err());
        assert!(host
            .set_local_appearance(RUNTIME_B, SURFACE, "dark", false, 25)
            .is_err());

        adapter.state.lock().unwrap().evaluation_result = "false".to_owned();
        let error = host
            .set_local_appearance(RUNTIME_A, SURFACE, "light", true, 25)
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::Unavailable);
        assert!(error.retryable);
        assert_eq!(adapter.state.lock().unwrap().canvas_backdrops.len(), 4);
    }

    #[tokio::test]
    async fn managed_agents_inherit_color_scheme_and_accept_canvas() {
        let adapter = FakeAdapter::supported();
        let host = DesktopSurfaceHost::new(
            adapter.clone(),
            PROFILE.to_owned(),
            true,
            Arc::new(|_| Ok(())),
        )
        .unwrap();
        let callbacks = host.callback_handler(RUNTIME_A.to_owned()).unwrap();
        callbacks
            .handle(
                SURFACE_CREATE_CALLBACK,
                Some(json!({"surface_id": SURFACE, "owner": "launcher_primary"})),
            )
            .await
            .unwrap();
        host.set_local_color_scheme(RUNTIME_A, SURFACE, "dark")
            .unwrap();

        let first_agent = "surface_bbbbbbbbbbbbbbbb";
        callbacks
            .handle(
                SURFACE_CREATE_CALLBACK,
                Some(json!({
                    "surface_id": first_agent,
                    "owner": "managed_agent",
                    "agent_id": "agent_bbbbbbbbbbbbbbbb",
                    "workspace_id": "ws_test"
                })),
            )
            .await
            .unwrap();

        let primary_label = surface_label(RUNTIME_A, SURFACE).unwrap();
        let first_label = surface_label(RUNTIME_A, first_agent).unwrap();
        assert_eq!(
            adapter.state.lock().unwrap().color_schemes,
            vec![
                (primary_label, "dark".to_owned()),
                (first_label.clone(), "dark".to_owned()),
            ]
        );

        host.set_local_color_scheme(RUNTIME_A, first_agent, "light")
            .unwrap();
        let second_agent = "surface_cccccccccccccccc";
        callbacks
            .handle(
                SURFACE_CREATE_CALLBACK,
                Some(json!({
                    "surface_id": second_agent,
                    "owner": "managed_agent",
                    "agent_id": "agent_cccccccccccccccc",
                    "workspace_id": "ws_test"
                })),
            )
            .await
            .unwrap();
        assert_eq!(
            adapter.state.lock().unwrap().color_schemes.last(),
            Some(&(
                surface_label(RUNTIME_A, second_agent).unwrap(),
                "light".to_owned()
            ))
        );

        let state = adapter.state.lock().unwrap();
        assert!(state.appearance_events.is_empty());
        assert!(state.canvas_backdrops.is_empty());
        assert!(state.evaluated_scripts.is_empty());
        drop(state);

        adapter.state.lock().unwrap().evaluation_result = "true".to_owned();
        host.set_local_appearance(RUNTIME_A, first_agent, "dark", false, 0)
            .unwrap();
        assert!(host
            .set_local_color_scheme(RUNTIME_A, first_agent, "system")
            .is_err());
        assert!(host
            .set_local_color_scheme(RUNTIME_B, first_agent, "dark")
            .is_err());
        assert!(host
            .set_local_color_scheme(RUNTIME_A, "surface_dddddddddddddddd", "dark")
            .is_err());

        host.release_runtime(RUNTIME_A);
        assert!(host.preferred_color_schemes.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn canvas_effect_companion_supports_agents_and_remains_allowlisted() {
        let adapter = FakeAdapter::supported();
        let host = DesktopSurfaceHost::new(
            adapter.clone(),
            PROFILE.to_owned(),
            true,
            Arc::new(|_| Ok(())),
        )
        .unwrap();
        let callbacks = host.callback_handler(RUNTIME_A.to_owned()).unwrap();
        callbacks
            .handle(
                SURFACE_CREATE_CALLBACK,
                Some(json!({"surface_id": SURFACE, "owner": "launcher_primary"})),
            )
            .await
            .unwrap();
        let managed_id = "surface_bbbbbbbbbbbbbbbb";
        callbacks
            .handle(
                SURFACE_CREATE_CALLBACK,
                Some(json!({
                    "surface_id": managed_id,
                    "owner": "managed_agent",
                    "agent_id": "agent_bbbbbbbbbbbbbbbb",
                    "workspace_id": "ws_test"
                })),
            )
            .await
            .unwrap();
        adapter.state.lock().unwrap().evaluation_result = "true".to_owned();
        host.set_local_canvas_effect(RUNTIME_A, SURFACE, "grid", true)
            .unwrap();
        host.set_local_canvas_effect(RUNTIME_A, SURFACE, "none", false)
            .unwrap();
        let state = adapter.state.lock().unwrap();
        assert!(state.evaluated_scripts[0].contains("window.__codemcpCanvasEffect"));
        assert!(state.evaluated_scripts[0].contains("\"grid\", true"));
        assert!(state.evaluated_scripts[1].contains("\"none\", false"));
        drop(state);

        host.set_local_canvas_effect(RUNTIME_A, managed_id, "grid", true)
            .unwrap();
        assert!(adapter
            .state
            .lock()
            .unwrap()
            .evaluated_scripts
            .last()
            .unwrap()
            .contains("window.__codemcpCanvasEffect"));
        assert!(host
            .set_local_canvas_effect(RUNTIME_B, SURFACE, "grid", true)
            .is_err());
        assert!(host
            .set_local_canvas_effect(RUNTIME_A, SURFACE, "alert(1)", true)
            .is_err());
        assert!(host
            .set_local_canvas_effect(RUNTIME_A, SURFACE, "shatter", true)
            .is_err());
        adapter.state.lock().unwrap().evaluation_result = "false".to_owned();
        let error = host
            .set_local_canvas_effect(RUNTIME_A, SURFACE, "ripple", true)
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::Unavailable);
        assert!(error.retryable);
    }

    #[tokio::test]
    async fn wallpaper_is_applied_to_primary_and_agents_and_validates_geometry() {
        let adapter = FakeAdapter::supported();
        let host = DesktopSurfaceHost::new(
            adapter.clone(),
            PROFILE.to_owned(),
            true,
            Arc::new(|_| Ok(())),
        )
        .unwrap();
        let callbacks = host.callback_handler(RUNTIME_A.to_owned()).unwrap();
        callbacks
            .handle(
                SURFACE_CREATE_CALLBACK,
                Some(json!({"surface_id": SURFACE, "owner": "launcher_primary"})),
            )
            .await
            .unwrap();
        let managed_id = "surface_bbbbbbbbbbbbbbbb";
        callbacks
            .handle(
                SURFACE_CREATE_CALLBACK,
                Some(json!({
                    "surface_id": managed_id,
                    "owner": "managed_agent",
                    "agent_id": "agent_bbbbbbbbbbbbbbbb",
                    "workspace_id": "ws_test"
                })),
            )
            .await
            .unwrap();
        adapter.state.lock().unwrap().evaluation_result = "true".to_owned();
        let wallpaper = "data:image/webp;base64,AAAA";
        host.set_local_canvas_wallpaper(
            RUNTIME_A, SURFACE, wallpaper, 1920.0, 1080.0, -200.0, -120.0,
        )
        .unwrap();
        let state = adapter.state.lock().unwrap();
        let script = state.evaluated_scripts.last().unwrap();
        assert!(script.contains("window.__codemcpCanvasWallpaper"));
        assert!(script.contains("data:image/webp;base64,AAAA"));
        assert!(script.contains("-200"));
        drop(state);
        host.set_local_canvas_wallpaper(
            RUNTIME_A, managed_id, wallpaper, 1920.0, 1080.0, 300.0, 120.0,
        )
        .unwrap();
        assert!(adapter
            .state
            .lock()
            .unwrap()
            .evaluated_scripts
            .last()
            .unwrap()
            .contains("window.__codemcpCanvasWallpaper"));
        assert!(host
            .set_local_canvas_wallpaper(RUNTIME_B, SURFACE, wallpaper, 1920.0, 1080.0, 0.0, 0.0)
            .is_err());
        assert!(host
            .set_local_canvas_wallpaper(
                RUNTIME_A,
                "surface_non_primary",
                wallpaper,
                1920.0,
                1080.0,
                0.0,
                0.0
            )
            .is_err());
        assert!(host
            .set_local_canvas_wallpaper(
                RUNTIME_A,
                SURFACE,
                "data:text/html;base64,AAAA",
                1920.0,
                1080.0,
                0.0,
                0.0
            )
            .is_err());
        assert!(host
            .set_local_canvas_wallpaper(RUNTIME_A, SURFACE, wallpaper, f64::NAN, 1080.0, 0.0, 0.0)
            .is_err());
        adapter.state.lock().unwrap().evaluation_result = "false".to_owned();
        assert!(host
            .set_local_canvas_wallpaper(RUNTIME_A, SURFACE, wallpaper, 1920.0, 1080.0, 0.0, 0.0)
            .is_err());
    }

    #[test]
    fn advertises_only_proven_native_surface_capabilities() {
        let supported = DesktopSurfaceHost::new(
            FakeAdapter::supported(),
            PROFILE.to_owned(),
            true,
            Arc::new(|_| Ok(())),
        )
        .unwrap();
        let capabilities = supported.host_capabilities("webview2");
        assert!(capabilities.profile_ready);
        assert_eq!(capabilities.max_surfaces, MAX_PRODUCTION_SURFACES);
        assert!(capabilities.surface.navigate);
        assert!(capabilities.surface.evaluate);
        assert!(capabilities.surface.close);
        assert!(capabilities.surface.focus);
        assert!(capabilities.surface.visibility);
        assert!(!capabilities.surface.liveness);

        let unsupported = DesktopSurfaceHost::new(
            FakeAdapter::unsupported(),
            PROFILE.to_owned(),
            true,
            Arc::new(|_| Ok(())),
        )
        .unwrap();
        let capabilities = unsupported.host_capabilities("webkitgtk");
        assert!(!capabilities.profile_ready);
        assert_eq!(capabilities.max_surfaces, 1);
        assert!(!capabilities.surface.navigate);
        assert!(!capabilities.surface.evaluate);
        assert!(!capabilities.surface.close);
        assert!(!capabilities.surface.focus);
        assert!(!capabilities.surface.visibility);
    }

    #[tokio::test]
    async fn managed_agent_associations_remain_scoped_to_native_runtime_session() {
        let host = DesktopSurfaceHost::new(
            FakeAdapter::supported(),
            PROFILE.to_owned(),
            true,
            Arc::new(|_| Ok(())),
        )
        .unwrap();
        let callback = host.callback_handler(RUNTIME_A.to_owned()).unwrap();
        let agent_id = "agent_0123456789abcdef";
        callback
            .handle(
                SURFACE_CREATE_CALLBACK,
                Some(json!({
                    "surface_id": SURFACE,
                    "owner": "managed_agent",
                    "agent_id": agent_id,
                    "workspace_id": "ws_0123456789abcdef"
                })),
            )
            .await
            .unwrap();
        assert!(host.owned_surface_ids(RUNTIME_A).contains(SURFACE));
        assert!(host.known_agent_ids(RUNTIME_A).contains(agent_id));
        assert!(!host.owned_surface_ids(RUNTIME_B).contains(SURFACE));
        assert!(!host.known_agent_ids(RUNTIME_B).contains(agent_id));

        callback
            .handle(SURFACE_CLOSE_CALLBACK, Some(json!({"surface_id": SURFACE})))
            .await
            .unwrap();
        assert!(host.owned_surface_ids(RUNTIME_A).is_empty());
        assert!(host.known_agent_ids(RUNTIME_A).contains(agent_id));
        host.release_runtime(RUNTIME_A);
        assert!(host.known_agent_ids(RUNTIME_A).is_empty());
    }

    #[tokio::test]
    async fn callback_contract_is_runtime_scoped_and_bounds_native_operations() {
        let adapter = FakeAdapter::supported();
        let host = DesktopSurfaceHost::new(
            adapter.clone(),
            PROFILE.to_owned(),
            true,
            Arc::new(|_| Ok(())),
        )
        .unwrap();
        let runtime_a = host.callback_handler(RUNTIME_A.to_owned()).unwrap();
        let runtime_b = host.callback_handler(RUNTIME_B.to_owned()).unwrap();

        let created = runtime_a
            .handle(
                SURFACE_CREATE_CALLBACK,
                Some(json!({
                    "surface_id": SURFACE,
                    "owner": "launcher_primary"
                })),
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(created, json!({"created": true}));

        let foreign = runtime_b
            .handle(
                SURFACE_NAVIGATE_CALLBACK,
                Some(json!({
                    "surface_id": SURFACE,
                    "url": "https://chatgpt.com/"
                })),
            )
            .await
            .unwrap_err();
        assert_eq!(foreign.code, ErrorCode::NotFound);

        runtime_a
            .handle(
                SURFACE_NAVIGATE_CALLBACK,
                Some(json!({
                    "surface_id": SURFACE,
                    "url": "https://chatgpt.com/"
                })),
            )
            .await
            .unwrap();
        let evaluated = runtime_a
            .handle(
                SURFACE_EVALUATE_CALLBACK,
                Some(json!({
                    "surface_id": SURFACE,
                    "expression": "({ok:true})"
                })),
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(evaluated, json!({"value": {"ok": true}}));

        host.set_local_bounds(
            RUNTIME_A,
            SURFACE,
            SurfaceBounds {
                x: 12.0,
                y: 20.0,
                width: 800.0,
                height: 600.0,
            },
        )
        .unwrap();
        runtime_a
            .handle(
                SURFACE_VISIBILITY_CALLBACK,
                Some(json!({"surface_id": SURFACE, "visible": true})),
            )
            .await
            .unwrap();
        runtime_a
            .handle(SURFACE_FOCUS_CALLBACK, Some(json!({"surface_id": SURFACE})))
            .await
            .unwrap();

        let invalid_navigation = runtime_a
            .handle(
                SURFACE_NAVIGATE_CALLBACK,
                Some(json!({
                    "surface_id": SURFACE,
                    "url": "file:///etc/passwd"
                })),
            )
            .await
            .unwrap_err();
        assert_eq!(invalid_navigation.code, ErrorCode::InvalidArgument);

        let oversized = runtime_a
            .handle(
                SURFACE_EVALUATE_CALLBACK,
                Some(json!({
                    "surface_id": SURFACE,
                    "expression": "x".repeat(MAX_SURFACE_EXPRESSION_BYTES + 1)
                })),
            )
            .await
            .unwrap_err();
        assert_eq!(oversized.code, ErrorCode::TooLarge);
        let invalid_bounds = host
            .set_local_bounds(
                RUNTIME_A,
                SURFACE,
                SurfaceBounds {
                    x: 0.0,
                    y: 0.0,
                    width: MAX_SURFACE_DIMENSION + 1.0,
                    height: 100.0,
                },
            )
            .unwrap_err();
        assert_eq!(invalid_bounds.code, ErrorCode::InvalidArgument);

        let label = surface_label(RUNTIME_A, SURFACE).unwrap();
        let state = adapter.state.lock().unwrap();
        assert_eq!(
            state.navigations,
            vec![(label.clone(), "https://chatgpt.com/".to_owned())]
        );
        let bounds = state.bounds.get(&label).unwrap();
        assert_eq!(
            (bounds.x, bounds.y, bounds.width, bounds.height),
            (12.0, 20.0, 800.0, 600.0)
        );
        assert_eq!(state.visibility.get(&label), Some(&true));
        assert_eq!(state.focused, vec![label]);
    }

    #[tokio::test]
    async fn login_logout_keeps_profile_opaque_and_cleans_native_storage() {
        let adapter = FakeAdapter::supported();
        let persisted = Arc::new(Mutex::new(Vec::new()));
        let persisted_copy = persisted.clone();
        let host = DesktopSurfaceHost::new(
            adapter.clone(),
            PROFILE.to_owned(),
            false,
            Arc::new(move |ready| {
                persisted_copy.lock().unwrap().push(ready);
                Ok(())
            }),
        )
        .unwrap();
        let callbacks = host.callback_handler(RUNTIME_A.to_owned()).unwrap();
        assert!(!host.host_capabilities("webview2").profile_ready);
        callbacks
            .handle(
                SURFACE_CREATE_CALLBACK,
                Some(json!({
                    "surface_id": SURFACE,
                    "owner": "launcher_primary"
                })),
            )
            .await
            .unwrap();

        let prepared = callbacks
            .handle(
                PROFILE_LOGIN_PREPARE_CALLBACK,
                Some(json!({"surface_id": SURFACE, "profile_id": PROFILE})),
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(prepared, json!({"prepared": true}));

        let verified = callbacks
            .handle(
                PROFILE_LOGIN_VERIFY_CALLBACK,
                Some(json!({
                    "surface_id": SURFACE,
                    "profile_id": PROFILE,
                    "authenticated": true
                })),
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(verified, json!({"accepted": true}));
        assert!(host.host_capabilities("webview2").profile_ready);

        let logged_out = callbacks
            .handle(
                PROFILE_LOGOUT_CALLBACK,
                Some(json!({"profile_id": PROFILE})),
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(logged_out, json!({"cleared": true}));
        assert!(!host.host_capabilities("webview2").profile_ready);
        assert_eq!(*persisted.lock().unwrap(), vec![true, false]);

        let state = adapter.state.lock().unwrap();
        assert_eq!(state.cleared.len(), 1);
        assert!(state.labels.is_empty());
        assert!(state.cleared[0].starts_with("profile-cleanup-"));
    }

    #[tokio::test]
    async fn capacity_and_runtime_release_are_deterministic() {
        let adapter = FakeAdapter::supported();
        let host = DesktopSurfaceHost::new(
            adapter.clone(),
            PROFILE.to_owned(),
            true,
            Arc::new(|_| Ok(())),
        )
        .unwrap();
        let callbacks = host.callback_handler(RUNTIME_A.to_owned()).unwrap();
        for index in 0..MAX_PRODUCTION_SURFACES {
            callbacks
                .handle(
                    SURFACE_CREATE_CALLBACK,
                    Some(json!({
                        "surface_id": format!("surface_{index:016x}"),
                        "owner": "managed_agent",
                        "agent_id": format!("agent_{index:016x}"),
                        "workspace_id": "ws_test"
                    })),
                )
                .await
                .unwrap();
        }
        let capacity = callbacks
            .handle(
                SURFACE_CREATE_CALLBACK,
                Some(json!({
                    "surface_id": "surface_ffffffffffffffff",
                    "owner": "launcher_primary"
                })),
            )
            .await
            .unwrap_err();
        assert_eq!(capacity.code, ErrorCode::Unavailable);

        let runtime_b = host.callback_handler(RUNTIME_B.to_owned()).unwrap();
        runtime_b
            .handle(
                SURFACE_CREATE_CALLBACK,
                Some(json!({
                    "surface_id": "surface_eeeeeeeeeeeeeeee",
                    "owner": "launcher_primary"
                })),
            )
            .await
            .unwrap();

        host.release_runtime(RUNTIME_B);
        assert_eq!(
            adapter.state.lock().unwrap().labels.len(),
            MAX_PRODUCTION_SURFACES
        );
        host.release_runtime(RUNTIME_A);
        assert!(adapter.state.lock().unwrap().labels.is_empty());
    }

    #[test]
    fn navigation_policy_is_https_only_except_internal_blank_page() {
        assert!(surface_navigation_allowed(
            &Url::parse("https://chatgpt.com/").unwrap()
        ));
        assert!(surface_navigation_allowed(
            &Url::parse("about:blank").unwrap()
        ));
        assert!(!surface_navigation_allowed(
            &Url::parse("http://chatgpt.com/").unwrap()
        ));
        assert!(!surface_navigation_allowed(
            &Url::parse("file:///tmp/profile").unwrap()
        ));
        assert!(!surface_navigation_allowed(
            &Url::parse("javascript:alert(1)").unwrap()
        ));
    }

    #[test]
    fn only_chatgpt_paths_without_query_or_auth_redirects_are_persisted() {
        assert_eq!(
            safe_primary_url("https://chatgpt.com/c/last?secret=opaque#fragment"),
            Some("https://chatgpt.com/c/last".to_owned())
        );
        assert_eq!(
            safe_primary_url(PRIMARY_HOME_URL),
            Some(PRIMARY_HOME_URL.to_owned())
        );
        for value in [
            "https://chatgpt.com/?temporary-chat=true",
            "https://chatgpt.com/auth/callback?code=secret",
            "https://chatgpt.com/api/auth/session",
            "https://evil.example/c/last",
            "https://chatgpt.com.evil.example/c/last",
            "http://chatgpt.com/c/last",
            "about:blank",
        ] {
            assert_eq!(safe_primary_url(value), None, "{value}");
        }
    }

    #[tokio::test]
    async fn primary_restores_last_path_but_managed_agents_do_not() {
        let adapter = FakeAdapter::supported();
        let saved = Arc::new(Mutex::new(None::<String>));
        let saved_copy = saved.clone();
        let host = DesktopSurfaceHost::with_primary_url(
            adapter.clone(),
            PROFILE.to_owned(),
            true,
            Arc::new(|_| Ok(())),
            None,
            Arc::new(move |url| {
                *saved_copy.lock().unwrap() = url;
                Ok(())
            }),
        )
        .unwrap();
        let callbacks = host.callback_handler(RUNTIME_A.to_owned()).unwrap();
        callbacks
            .handle(
                SURFACE_CREATE_CALLBACK,
                Some(json!({
                    "surface_id": SURFACE, "owner": "launcher_primary"
                })),
            )
            .await
            .unwrap();
        callbacks
            .handle(
                SURFACE_NAVIGATE_CALLBACK,
                Some(json!({
                    "surface_id": SURFACE, "url": PRIMARY_HOME_URL
                })),
            )
            .await
            .unwrap();
        let label = surface_label(RUNTIME_A, SURFACE).unwrap();
        adapter.state.lock().unwrap().navigations.push((
            label.clone(),
            "https://chatgpt.com/c/last?token=private".to_owned(),
        ));
        host.snapshot_primary_url();
        assert_eq!(
            saved.lock().unwrap().as_deref(),
            Some("https://chatgpt.com/c/last")
        );
        host.release_all();
        assert_eq!(
            saved.lock().unwrap().as_deref(),
            Some("https://chatgpt.com/c/last")
        );

        let restored = DesktopSurfaceHost::with_primary_url(
            adapter.clone(),
            PROFILE.to_owned(),
            true,
            Arc::new(|_| Ok(())),
            saved.lock().unwrap().clone(),
            Arc::new(|_| Ok(())),
        )
        .unwrap();
        let callbacks = restored.callback_handler(RUNTIME_B.to_owned()).unwrap();
        callbacks
            .handle(
                SURFACE_CREATE_CALLBACK,
                Some(json!({
                    "surface_id": SURFACE, "owner": "launcher_primary"
                })),
            )
            .await
            .unwrap();
        callbacks
            .handle(
                SURFACE_NAVIGATE_CALLBACK,
                Some(json!({
                    "surface_id": SURFACE, "url": PRIMARY_HOME_URL
                })),
            )
            .await
            .unwrap();
        let agent_surface = "surface_bbbbbbbbbbbbbbbb";
        callbacks
            .handle(
                SURFACE_CREATE_CALLBACK,
                Some(json!({
                    "surface_id": agent_surface, "owner": "managed_agent",
                    "agent_id": "agent_bbbbbbbbbbbbbbbb", "workspace_id": "ws_test"
                })),
            )
            .await
            .unwrap();
        callbacks
            .handle(
                SURFACE_NAVIGATE_CALLBACK,
                Some(json!({
                    "surface_id": agent_surface, "url": "https://chatgpt.com/?temporary-chat=true"
                })),
            )
            .await
            .unwrap();
        let state = adapter.state.lock().unwrap();
        let navigations = &state.navigations;
        assert!(navigations.contains(&(
            surface_label(RUNTIME_B, SURFACE).unwrap(),
            "https://chatgpt.com/c/last".to_owned()
        )));
        assert!(navigations.contains(&(
            surface_label(RUNTIME_B, agent_surface).unwrap(),
            "https://chatgpt.com/?temporary-chat=true".to_owned()
        )));
    }

    #[tokio::test]
    async fn logout_clears_previous_primary_path() {
        let saved = Arc::new(Mutex::new(Some(
            "https://chatgpt.com/c/previous".to_owned(),
        )));
        let output = saved.clone();
        let host = DesktopSurfaceHost::with_primary_url(
            FakeAdapter::supported(),
            PROFILE.to_owned(),
            true,
            Arc::new(|_| Ok(())),
            saved.lock().unwrap().clone(),
            Arc::new(move |url| {
                *output.lock().unwrap() = url;
                Ok(())
            }),
        )
        .unwrap();
        let callbacks = host.callback_handler(RUNTIME_A.to_owned()).unwrap();
        callbacks
            .handle(
                PROFILE_LOGOUT_CALLBACK,
                Some(json!({
                    "profile_id": PROFILE
                })),
            )
            .await
            .unwrap();
        assert_eq!(*saved.lock().unwrap(), None);
    }
}
