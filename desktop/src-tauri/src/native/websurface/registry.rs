//! Single native WebSurface registry/host. Owns runtime-scoped surface
//! leases, controller labels, lifecycle, and opaque profile state.
//! Screenshot/appearance/profile bodies remain here until Phase 10.
use super::*;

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

    pub(super) fn create_surface(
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

    pub(super) fn navigate_surface(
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

    pub(super) fn evaluate_surface(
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

    pub(super) fn open_screenshot(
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

    pub(super) fn screenshot_chunk(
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

    pub(super) fn screenshot_close(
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

    pub(super) fn close_surface(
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

    pub(super) fn focus_surface(
        &self,
        runtime_id: &str,
        request: SurfaceFocusRequest,
    ) -> Result<(), ProtocolError> {
        self.focus_local_surface(runtime_id, &request.surface_id)
    }

    pub(super) fn set_surface_visibility(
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

    pub(super) fn prepare_login(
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

    pub(super) fn verify_login(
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

    pub(super) fn logout_profile(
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

#[cfg(test)]
#[path = "registry_tests.rs"]
mod tests;
