//! Tauri child-WebView adapter; owns browser controllers and native I/O.
//! Native visibility/placement authority remains in the shared placement state.
use super::bounds::*;
#[cfg(target_os = "windows")]
use super::placement::PresentationState;
use super::*;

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
    /// Verify that an occluding shell dialog cannot leave a native child
    /// WebView onscreen and intercepting mouse input.
    fn ensure_route_parked(&self) -> SurfaceResult<()> {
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
    pub(super) app: AppHandle,
    #[cfg(target_os = "windows")]
    window: Window,
    #[cfg(target_os = "windows")]
    profile_root: PathBuf,
    #[cfg(target_os = "windows")]
    pub(super) presentations: Arc<Mutex<PresentationState>>,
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
            // Consume the browser's own Command+K handler in every managed
            // ChatGPT surface, including agents. The shell owns this shortcut.
            .initialization_script(include_str!("../command_shortcut_guard.js"))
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
                    presentations
                        .surfaces
                        .entry(label.to_owned())
                        .or_default()
                        .primary = primary;
                }
                Err(_) => {
                    let _ = webview.close();
                    return Err(io::Error::other("native WebSurface placement unavailable").into());
                }
            }
            Ok(())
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
            Ok(changed || !native_visible)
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
            let placements = {
                let mut presentations = self
                    .presentations
                    .lock()
                    .map_err(|_| io::Error::other("native WebSurface placement unavailable"))?;
                // The placement state retains requested visibility separately
                // from its route gate, even when the browser stays parked.
                presentations.set_requested(label, visible).ok_or_else(|| {
                    io::Error::new(
                        io::ErrorKind::NotFound,
                        "native WebSurface placement record is missing",
                    )
                })?
            };
            // Park old controllers before showing a new primary/agent.
            // Callbacks inspect the latest placement, so stale queued jobs
            // cannot re-present a deselected browser.
            for (surface, presented) in placements {
                // Parking never needs show(): a native show may activate an
                // offscreen child and steal keyboard focus from the React modal.
                self.schedule_placement(&surface, presented)?;
            }
            Ok(())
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
                state.set_route_active(active)
            };
            for (label, presented) in labels {
                self.schedule_placement(&label, presented)?;
            }
        }
        #[cfg(not(target_os = "windows"))]
        let _ = active;
        Ok(())
    }

    fn ensure_route_parked(&self) -> SurfaceResult<()> {
        #[cfg(target_os = "windows")]
        {
            let parked = {
                let state = self
                    .presentations
                    .lock()
                    .map_err(|_| io::Error::other("native WebSurface placement unavailable"))?;
                state
                    .surfaces
                    .iter()
                    .filter(|(_, surface)| !surface.presented)
                    .map(|(label, _)| label.clone())
                    .collect::<Vec<_>>()
            };
            // Every WebView2 child is above the React shell in native z-order.
            // Only actual overlap with the shell viewport is unsafe; the
            // offscreen rectangle need not match our requested coordinates.
            // A successful UI-thread barrier does not prove that it moved.
            for label in parked {
                let Some(webview) = self.app.get_webview(&label) else {
                    continue;
                };
                let intersects = match (
                    webview.bounds(),
                    self.window.inner_size(),
                    self.window.scale_factor(),
                ) {
                    (Ok(actual), Ok(client), Ok(scale)) => {
                        native_bounds_intersect_client(actual, client, scale)
                    }
                    _ => true,
                };
                if intersects {
                    // Preserve an offscreen, live browser on the normal path.
                    // Only a failed/unverifiable park needs the stronger hide
                    // to stop native hit-testing over Approve and Deny.
                    webview.hide()?;
                    if self.native_visibility(&label)? {
                        return Err(io::Error::other(
                            "native WebSurface still intercepts the Desktop dialog",
                        )
                        .into());
                    }
                }
            }
        }
        Ok(())
    }

    fn focus(&self, label: &str) -> SurfaceResult<()> {
        #[cfg(target_os = "windows")]
        {
            let state = self
                .presentations
                .lock()
                .map_err(|_| io::Error::other("native WebSurface placement unavailable"))?;
            // A late agent focus command must not steal input while an
            // approval or another trusted shell dialog covers the browser.
            if state
                .placement(label)
                .is_some_and(|(_, presented)| !presented)
            {
                return Ok(());
            }
        }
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
            parse_devtools_evaluation(&response)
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
            Ok(())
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
