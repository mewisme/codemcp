//! Single native WebSurface registry/host. Owns runtime-scoped surface
//! leases, controller labels, lifecycle, and opaque profile state.
//! Behavior-specific services live in child modules and share this host state.
use super::*;

pub(super) mod appearance;
mod profile;
pub(super) mod prompts;
mod screenshots;

#[cfg(test)]
use appearance::{valid_canvas_wallpaper, CANVAS_WALLPAPER_PREFIX, MAX_CANVAS_WALLPAPER_BYTES};
use screenshots::ScreenshotRecord;
#[cfg(test)]
use screenshots::{screenshot_clip, SCREENSHOT_CHUNK_SIZE, SCREENSHOT_MAX_TRANSFERS};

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
    generation: u64,
    phase: SurfacePhase,
    operation: Arc<Mutex<()>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SurfacePhase {
    Creating,
    Ready,
    Closing,
}

struct LogoutInProgress<'a>(&'a AtomicBool);

impl Drop for LogoutInProgress<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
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
    next_generation: std::sync::atomic::AtomicU64,
    retired_runtimes: Mutex<HashSet<String>>,
    retired_surface_ids: Mutex<HashSet<SurfaceKey>>,
    closed: AtomicBool,
    profile_cleanup: Mutex<()>,
    logout_in_progress: AtomicBool,
    profile_cleanup_required: AtomicBool,
    native_callback_workers: Arc<tokio::sync::Semaphore>,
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
        self.with_ready_surface(runtime_id, surface_id, |record| {
            self.adapter
                .snapshot_geometry(&record.label)
                .map_err(|error| {
                    native_callback_error("inspect Desktop WebSurface geometry", error, true)
                })
        })
    }

    pub fn set_local_route_active(&self, active: bool) -> Result<(), ProtocolError> {
        let _cleanup = self.profile_cleanup.try_lock().map_err(|_| {
            callback_error(
                ErrorCode::Unavailable,
                "Desktop profile cleanup is busy",
                true,
            )
        })?;
        self.require_profile_not_clearing()?;
        self.adapter
            .set_route_active(active)
            .map_err(|error| native_callback_error("set Desktop WebSurface route", error, true))
    }

    pub fn ensure_local_route_parked(&self) -> Result<(), ProtocolError> {
        let _cleanup = self.profile_cleanup.try_lock().map_err(|_| {
            callback_error(
                ErrorCode::Unavailable,
                "Desktop profile cleanup is busy",
                true,
            )
        })?;
        self.require_profile_not_clearing()?;
        self.adapter.ensure_route_parked().map_err(|error| {
            native_callback_error("verify Desktop WebSurface parking", error, true)
        })
    }
    #[cfg(test)]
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
            max_surfaces: MAX_SURFACES,
            surfaces: Mutex::new(HashMap::new()),
            next_generation: std::sync::atomic::AtomicU64::new(1),
            retired_runtimes: Mutex::new(HashSet::new()),
            retired_surface_ids: Mutex::new(HashSet::new()),
            closed: AtomicBool::new(false),
            profile_cleanup: Mutex::new(()),
            logout_in_progress: AtomicBool::new(false),
            profile_cleanup_required: AtomicBool::new(false),
            native_callback_workers: Arc::new(tokio::sync::Semaphore::new(16)),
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
            profile_ready: supported
                && self.profile_ready.load(Ordering::SeqCst)
                && !self.logout_in_progress.load(Ordering::SeqCst)
                && !self.profile_cleanup_required.load(Ordering::SeqCst)
                && !self.closed.load(Ordering::SeqCst),
            native_notifications: self.notification_ready.load(Ordering::SeqCst),
            max_surfaces: if supported { self.max_surfaces } else { 1 },
            surface: SurfaceCapabilities {
                navigate: supported,
                evaluate: supported,
                close: supported,
                focus: supported,
                keyboard: supported,
                visibility: supported,
                liveness: false,
            },
        }
    }

    #[cfg(test)]
    pub fn callback_handler(
        self: &Arc<Self>,
        runtime_id: String,
    ) -> Result<Arc<dyn CallbackHandler>, String> {
        self.callback_handler_with_lease(runtime_id, RuntimeCallbackLease::new(true))
    }

    pub fn staged_callback_handler(
        self: &Arc<Self>,
        runtime_id: String,
    ) -> Result<(Arc<dyn CallbackHandler>, Arc<RuntimeCallbackLease>), String> {
        let lease = RuntimeCallbackLease::new(false);
        let handler = self.callback_handler_with_lease(runtime_id, lease.clone())?;
        Ok((handler, lease))
    }

    fn callback_handler_with_lease(
        self: &Arc<Self>,
        runtime_id: String,
        lease: Arc<RuntimeCallbackLease>,
    ) -> Result<Arc<dyn CallbackHandler>, String> {
        validate_id("runtime_id", &runtime_id, "inst", 16).map_err(|error| error.to_string())?;
        Ok(Arc::new(RuntimeSurfaceCallbacks {
            host: self.clone(),
            runtime_id,
            lease,
            workers: self.native_callback_workers.clone(),
        }))
    }

    pub fn set_notification_ready(&self, ready: bool) {
        self.notification_ready.store(ready, Ordering::SeqCst);
    }

    pub fn release_runtime(&self, runtime_id: &str) -> bool {
        // Retire the runtime under the registry lock so a delayed create
        // callback cannot insert a new native controller after cleanup.
        let keys = {
            let Ok(mut surfaces) = self.surfaces.lock() else {
                return false;
            };
            let Ok(mut retired) = self.retired_runtimes.lock() else {
                return false;
            };
            retired.insert(runtime_id.to_owned());
            surfaces
                .iter_mut()
                .filter(|(key, _)| key.runtime_id == runtime_id)
                .map(|(key, record)| {
                    record.phase = SurfacePhase::Closing;
                    key.clone()
                })
                .collect::<Vec<_>>()
        };
        if let Ok(mut schemes) = self.preferred_color_schemes.lock() {
            schemes.remove(runtime_id);
        }
        if let Ok(mut cache) = self.screenshots.lock() {
            cache.retain(|_, item| item.key.runtime_id != runtime_id);
        }
        if let Ok(mut agents) = self.known_agents.lock() {
            agents.remove(runtime_id);
        }
        let mut fully_closed = true;
        for key in keys {
            if self.close_surface_key(&key).is_err() {
                fully_closed = false;
            }
        }
        // Preserve both the runtime quarantine and closing records on native
        // cleanup failure. A new run must not adopt a still-attached WebView.
        if fully_closed {
            if let Ok(mut retired) = self.retired_surface_ids.lock() {
                retired.retain(|key| key.runtime_id != runtime_id);
            }
        }
        fully_closed
    }

    // A verified new run may legitimately reuse the runtime ID. Its old
    // callback lease must have been revoked before this operation. Release
    // native generations from the previous run, then allow the replacement
    // session to register fresh surfaces under that runtime ID.
    pub fn replace_runtime_incarnation(&self, runtime_id: &str) -> bool {
        self.release_runtime(runtime_id) && self.activate_runtime(runtime_id)
    }

    // A runtime that was switched away from can be selected again after the
    // Desktop target has been freshly inspected and its new binding accepted.
    // Old client callback leases were revoked during its previous cutover.
    pub fn activate_runtime(&self, runtime_id: &str) -> bool {
        if self.closed.load(Ordering::SeqCst) {
            return false;
        }
        // Retry a previous failed native teardown before admitting a newly
        // inspected incarnation. Do not drop the quarantine just because the
        // old callback lease no longer has an active client.
        let needs_retry = {
            let Ok(surfaces) = self.surfaces.lock() else {
                return false;
            };
            let Ok(retired) = self.retired_runtimes.lock() else {
                return false;
            };
            retired.contains(runtime_id) && surfaces.keys().any(|key| key.runtime_id == runtime_id)
        };
        if needs_retry && !self.release_runtime(runtime_id) {
            return false;
        }
        let Ok(surfaces) = self.surfaces.lock() else {
            return false;
        };
        let Ok(mut retired) = self.retired_runtimes.lock() else {
            return false;
        };
        if !retired.contains(runtime_id) {
            return true;
        }
        if surfaces.keys().any(|key| key.runtime_id == runtime_id) {
            return false;
        }
        let Ok(mut surface_ids) = self.retired_surface_ids.lock() else {
            return false;
        };
        surface_ids.retain(|key| key.runtime_id != runtime_id);
        retired.remove(runtime_id);
        true
    }

    pub fn release_all(&self) {
        let Ok(_cleanup) = self.profile_cleanup.lock() else {
            return;
        };
        let _ = self.release_all_surfaces(true);
    }

    // Profile logout clears native surfaces without permanently shutting
    // down this Desktop host; the user can launch a new login surface later.
    fn release_for_logout(&self) -> Result<(), ProtocolError> {
        self.release_all_surfaces(false)
    }

    fn release_all_surfaces(&self, permanent: bool) -> Result<(), ProtocolError> {
        let keys = {
            let mut surfaces = self.lock_surfaces()?;
            if permanent {
                self.closed.store(true, Ordering::SeqCst);
            }
            surfaces
                .iter_mut()
                .map(|(key, record)| {
                    record.phase = SurfacePhase::Closing;
                    key.clone()
                })
                .collect::<Vec<_>>()
        };
        if let Ok(mut schemes) = self.preferred_color_schemes.lock() {
            schemes.clear();
        }
        if let Ok(mut cache) = self.screenshots.lock() {
            cache.clear();
        }
        if let Ok(mut agents) = self.known_agents.lock() {
            agents.clear();
        }
        let mut first_error = None;
        for key in keys {
            if let Err(error) = self.close_surface_key(&key) {
                if first_error.is_none() {
                    first_error = Some(error);
                }
            }
        }
        first_error.map_or(Ok(()), Err)
    }

    pub fn snapshot_primary_url(&self) {
        // Prevent a delayed native URL read from restoring a logged-out
        // browser path after the cleanup transaction has cleared persistence.
        let Ok(_cleanup) = self.profile_cleanup.try_lock() else {
            return;
        };
        if self.require_profile_not_clearing().is_err() {
            return;
        }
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

    fn capture_primary_url(&self, label: &str) {
        if self.require_profile_not_clearing().is_err() {
            return;
        }
        if let Ok(url) = self.adapter.current_url(label) {
            if self.require_profile_not_clearing().is_ok() {
                if let Some(url) = safe_primary_url(url.as_str()) {
                    self.save_primary_url(Some(url));
                }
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
        let record = {
            let mut surfaces = self.lock_surfaces()?;
            if self.closed.load(Ordering::SeqCst)
                || self.logout_in_progress.load(Ordering::SeqCst)
                || self.profile_cleanup_required.load(Ordering::SeqCst)
                || self
                    .retired_runtimes
                    .lock()
                    .map_err(|_| {
                        callback_error(
                            ErrorCode::Internal,
                            "Desktop runtime lease lock is poisoned",
                            false,
                        )
                    })?
                    .contains(runtime_id)
            {
                return Err(callback_error(
                    ErrorCode::Unavailable,
                    "Desktop WebSurface runtime has already been released",
                    false,
                ));
            }
            // The wire protocol identifies only runtime_id and surface_id;
            // it has no generation field. Never recycle a closed surface ID
            // under the same runtime or late callbacks could hit a successor.
            if self
                .retired_surface_ids
                .lock()
                .map_err(|_| {
                    callback_error(
                        ErrorCode::Internal,
                        "Desktop surface tombstone lock is poisoned",
                        false,
                    )
                })?
                .contains(&key)
            {
                return Err(callback_error(
                    ErrorCode::Unavailable,
                    "Desktop WebSurface identifier has already been closed",
                    false,
                ));
            }
            if let Some(existing) = surfaces.get(&key) {
                if existing.phase != SurfacePhase::Ready {
                    return Err(callback_error(
                        ErrorCode::Unavailable,
                        "Desktop WebSurface creation or closure is in progress",
                        true,
                    ));
                }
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
            let record = SurfaceRecord {
                label: label.clone(),
                primary: request.owner == "launcher_primary",
                navigated: false,
                generation: self.next_generation.fetch_add(1, Ordering::SeqCst),
                phase: SurfacePhase::Creating,
                operation: Arc::new(Mutex::new(())),
            };
            surfaces.insert(key.clone(), record.clone());
            record
        };
        let _operation = record.operation.lock().map_err(|_| {
            callback_error(
                ErrorCode::Internal,
                "Desktop WebSurface operation lock is poisoned",
                false,
            )
        })?;
        self.require_surface_phase(&key, record.generation, SurfacePhase::Creating)?;
        if let Err(error) = self.adapter.create(&label, record.primary) {
            // A native factory may fail after allocating a partial controller.
            // Keep a retryable Closing tombstone if cleanup also fails.
            let cleanup = self.adapter.close(&label);
            let mut surfaces = self.lock_surfaces()?;
            if let Some(current) = surfaces.get_mut(&key) {
                if current.generation == record.generation {
                    if cleanup.is_ok() && current.phase == SurfacePhase::Creating {
                        surfaces.remove(&key);
                    } else {
                        current.phase = SurfacePhase::Closing;
                    }
                }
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
        let ready = {
            let mut surfaces = self.lock_surfaces()?;
            if let Some(current) = surfaces.get_mut(&key) {
                if current.generation == record.generation
                    && current.phase == SurfacePhase::Creating
                {
                    if request.owner == "managed_agent" {
                        if let Ok(mut known) = self.known_agents.lock() {
                            let agents = known.entry(runtime_id.to_owned()).or_default();
                            if !agents.contains(&request.agent_id) {
                                agents.push_back(request.agent_id.clone());
                                if agents.len() > MAX_KNOWN_RUNTIME_AGENTS {
                                    agents.pop_front();
                                }
                            }
                        }
                    }
                    current.phase = SurfacePhase::Ready;
                    true
                } else {
                    false
                }
            } else {
                false
            }
        };
        if !ready {
            // The closer has marked this generation Closing and will clean
            // up after the operation lock is released.
            return Err(callback_error(
                ErrorCode::Unavailable,
                "Desktop WebSurface was released while it was being created",
                true,
            ));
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
        self.with_ready_surface(runtime_id, &request.surface_id, |record| {
            let navigated = self
                .lock_surfaces()?
                .get(&key)
                .is_some_and(|current| current.navigated);
            let url = if record.primary && !navigated && url.as_str() == PRIMARY_HOME_URL {
                self.primary_last_url
                    .lock()
                    .ok()
                    .and_then(|saved| saved.as_ref().and_then(|url| Url::parse(url).ok()))
                    .unwrap_or(url)
            } else {
                url
            };
            self.adapter.navigate(&record.label, url).map_err(|error| {
                native_callback_error("navigate Desktop WebSurface", error, true)
            })?;
            if let Some(current) = self.lock_surfaces()?.get_mut(&key) {
                if current.generation == record.generation && current.phase == SurfacePhase::Ready {
                    current.navigated = true;
                }
            }
            Ok(())
        })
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
        self.with_ready_surface(runtime_id, &request.surface_id, |record| {
            let result = self
                .adapter
                .evaluate(&record.label, &request.expression)
                .map_err(|error| {
                    native_callback_error("evaluate Desktop WebSurface", error, true)
                })?;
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
        })
    }

    // Only the three composer-control keys used by ChatGPT can cross this
    // callback. CDP method names and parameters never come from the caller.
    pub(super) fn press_key_surface(
        &self,
        runtime_id: &str,
        request: SurfaceKeyRequest,
    ) -> Result<(), ProtocolError> {
        self.with_ready_surface(runtime_id, &request.surface_id, |record| {
        let label = &record.label;
        // Match chromedp/kb.Encode byte-for-byte where it matters: the
        // printable char event uses the rune's virtual key codes, not the
        // physical key codes from keyDown, and shifted @ has unmodifiedText=2.
        // WebView2 otherwise sees a different input sequence from Chrome.
        let (key, code, virtual_key, modifiers, char_text, unmodified_text, char_code) =
            match request.key.as_str() {
                "@" => ("@", "Digit2", 50, 8, Some("@"), "2", 64),
                " " => (" ", "Space", 32, 0, Some(" "), " ", 32),
                "\u{1b}" => ("Escape", "Escape", 27, 0, None, "", 27),
                "ArrowLeft" => ("ArrowLeft", "ArrowLeft", 37, 0, None, "", 37),
                "ArrowRight" => ("ArrowRight", "ArrowRight", 39, 0, None, "", 39),
                _ => {
                    return Err(callback_error(
                        ErrorCode::InvalidArgument,
                        "Desktop native keyboard key is not allowlisted",
                        false,
                    ))
                }
            };
        let base = json!({"key": key, "code": code, "windowsVirtualKeyCode": virtual_key, "nativeVirtualKeyCode": virtual_key, "modifiers": modifiers});
        let mut down = base.clone();
        down["type"] = json!("keyDown");
        self.dispatch_native_input(label, "Input.dispatchKeyEvent", down)?;
        if let Some(char_text) = char_text {
            let mut char_event = base.clone();
            char_event["type"] = json!("char");
            char_event["text"] = json!(char_text);
            char_event["unmodifiedText"] = json!(unmodified_text);
            char_event["windowsVirtualKeyCode"] = json!(char_code);
            char_event["nativeVirtualKeyCode"] = json!(char_code);
            self.dispatch_native_input(label, "Input.dispatchKeyEvent", char_event)?;
        }
        let mut up = base;
        up["type"] = json!("keyUp");
        self.dispatch_native_input(label, "Input.dispatchKeyEvent", up)
        })
    }

    pub(super) fn insert_text_surface(
        &self,
        runtime_id: &str,
        request: SurfaceInsertTextRequest,
    ) -> Result<(), ProtocolError> {
        if request.text.is_empty() || request.text.len() > 4096 {
            return Err(callback_error(
                ErrorCode::InvalidArgument,
                "Desktop native keyboard text length is invalid",
                false,
            ));
        }
        self.with_ready_surface(runtime_id, &request.surface_id, |record| {
            self.dispatch_native_input(
                &record.label,
                "Input.insertText",
                json!({"text": request.text}),
            )
        })
    }

    fn dispatch_native_input(
        &self,
        label: &str,
        method: &str,
        parameters: Value,
    ) -> Result<(), ProtocolError> {
        let params = serde_json::to_string(&parameters).map_err(|_| {
            callback_error(
                ErrorCode::Internal,
                "Desktop keyboard parameters could not be encoded",
                false,
            )
        })?;
        let response = self
            .adapter
            .devtools(label, method, &params)
            .map_err(|error| {
                native_callback_error("dispatch Desktop native keyboard input", error, true)
            })?;
        let parsed: Value = serde_json::from_str(&response).map_err(|_| {
            callback_error(
                ErrorCode::Unavailable,
                "Desktop native keyboard returned invalid CDP response",
                true,
            )
        })?;
        if parsed.get("error").is_some() {
            return Err(callback_error(
                ErrorCode::Unavailable,
                "Desktop native keyboard CDP dispatch failed",
                true,
            ));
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
        self.close_surface_key(&key)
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

    pub fn set_local_bounds(
        &self,
        runtime_id: &str,
        surface_id: &str,
        bounds: SurfaceBounds,
    ) -> Result<(), ProtocolError> {
        validate_bounds(bounds)?;
        self.with_ready_surface(runtime_id, surface_id, |record| {
            self.adapter
                .set_bounds(&record.label, bounds)
                .map_err(|error| native_callback_error("resize Desktop WebSurface", error, true))
        })
    }

    pub fn reconcile_local_bounds(
        &self,
        runtime_id: &str,
        surface_id: &str,
        bounds: SurfaceBounds,
    ) -> Result<bool, ProtocolError> {
        validate_bounds(bounds)?;
        self.with_ready_surface(runtime_id, surface_id, |record| {
            let label = &record.label;
            // The runtime can still own a surface after WebView2 closes its
            // controller. Restore only the primary: managed-agent tabs are owned
            // by running executions and must not be replaced behind their backs.
            let recreated = if self.is_primary_surface(runtime_id, surface_id)
                && !self.adapter.is_attached(label)
            {
                let _guard = self.primary_recovery.lock().map_err(|_| {
                    callback_error(
                        ErrorCode::Unavailable,
                        "Desktop primary recovery is unavailable",
                        true,
                    )
                })?;
                if self.adapter.is_attached(label) {
                    false
                } else {
                    if !self.is_primary_surface(runtime_id, surface_id) {
                        return Err(callback_error(
                            ErrorCode::NotFound,
                            "Desktop primary surface was released during recovery",
                            true,
                        ));
                    }
                    self.adapter.create(label, true).map_err(|error| {
                        native_callback_error("restore Desktop primary WebView", error, true)
                    })?;
                    if !self.is_primary_surface(runtime_id, surface_id) {
                        let _ = self.adapter.close(label);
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
                        .unwrap_or_else(|| {
                            Url::parse(PRIMARY_HOME_URL).expect("valid primary URL")
                        });
                    if let Err(error) = self.adapter.navigate(label, url) {
                        let _ = self.adapter.close(label);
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
                .reconcile_bounds(label, bounds)
                .map(|reconciled| recreated || reconciled)
                .map_err(|error| {
                    native_callback_error("reconcile Desktop WebSurface bounds", error, true)
                })
        })
    }

    pub fn set_local_visibility(
        &self,
        runtime_id: &str,
        surface_id: &str,
        visible: bool,
    ) -> Result<(), ProtocolError> {
        self.with_ready_surface(runtime_id, surface_id, |record| {
            if record.primary {
                self.capture_primary_url(&record.label);
            }
            self.adapter
                .set_visible(&record.label, visible)
                .map_err(|error| {
                    native_callback_error("change Desktop WebSurface visibility", error, true)
                })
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
                    .map(|record| record.primary && record.phase == SurfacePhase::Ready)
            })
            .unwrap_or(false)
    }

    pub fn focus_local_surface(
        &self,
        runtime_id: &str,
        surface_id: &str,
    ) -> Result<(), ProtocolError> {
        self.with_ready_surface(runtime_id, surface_id, |record| {
            self.adapter
                .focus(&record.label)
                .map_err(|error| native_callback_error("focus Desktop WebSurface", error, true))
        })
    }

    fn surface_label(&self, runtime_id: &str, surface_id: &str) -> Result<String, ProtocolError> {
        validate_surface_id(surface_id)?;
        let key = SurfaceKey {
            runtime_id: runtime_id.to_owned(),
            surface_id: surface_id.to_owned(),
        };
        self.lock_surfaces()?
            .get(&key)
            .filter(|record| record.phase == SurfacePhase::Ready)
            .map(|record| record.label.clone())
            .ok_or_else(|| {
                callback_error(
                    ErrorCode::NotFound,
                    "Desktop WebSurface does not belong to the active runtime",
                    false,
                )
            })
    }

    // Every dispatch takes its surface-specific operation lock, then checks
    // the exact record incarnation again. Close marks Closing before waiting
    // for the lock, so queued callbacks cannot dispatch after close begins.
    fn with_ready_surface<T>(
        &self,
        runtime_id: &str,
        surface_id: &str,
        dispatch: impl FnOnce(&SurfaceRecord) -> Result<T, ProtocolError>,
    ) -> Result<T, ProtocolError> {
        self.require_profile_not_clearing()?;
        validate_surface_id(surface_id)?;
        let key = SurfaceKey {
            runtime_id: runtime_id.to_owned(),
            surface_id: surface_id.to_owned(),
        };
        let record = self.lock_surfaces()?.get(&key).cloned().ok_or_else(|| {
            callback_error(
                ErrorCode::NotFound,
                "Desktop WebSurface is no longer owned",
                false,
            )
        })?;
        self.require_surface_phase(&key, record.generation, SurfacePhase::Ready)?;
        let _operation = record.operation.lock().map_err(|_| {
            callback_error(
                ErrorCode::Internal,
                "Desktop WebSurface operation lock is poisoned",
                false,
            )
        })?;
        self.require_profile_not_clearing()?;
        self.require_surface_phase(&key, record.generation, SurfacePhase::Ready)?;
        let response = dispatch(&record)?;
        self.require_surface_phase(&key, record.generation, SurfacePhase::Ready)?;
        Ok(response)
    }

    fn require_profile_not_clearing(&self) -> Result<(), ProtocolError> {
        if self.logout_in_progress.load(Ordering::SeqCst)
            || self.profile_cleanup_required.load(Ordering::SeqCst)
        {
            return Err(callback_error(
                ErrorCode::Unavailable,
                "Desktop WebSurface profile cleanup is in progress or incomplete",
                true,
            ));
        }
        Ok(())
    }

    fn require_surface_phase(
        &self,
        key: &SurfaceKey,
        generation: u64,
        phase: SurfacePhase,
    ) -> Result<(), ProtocolError> {
        match self.lock_surfaces()?.get(key) {
            Some(record) if record.generation == generation && record.phase == phase => Ok(()),
            _ => Err(callback_error(
                ErrorCode::Unavailable,
                "Desktop WebSurface is no longer in the requested lifecycle state",
                true,
            )),
        }
    }

    // Closing keeps a tombstone in the registry until the native controller
    // is confirmed closed. A failed close is retryable and cannot be replaced
    // by another create using the same native label.
    fn close_surface_key(&self, key: &SurfaceKey) -> Result<(), ProtocolError> {
        let record = {
            let mut surfaces = self.lock_surfaces()?;
            let Some(record) = surfaces.get_mut(key) else {
                return Ok(());
            };
            record.phase = SurfacePhase::Closing;
            record.clone()
        };
        let _operation = record.operation.lock().map_err(|_| {
            callback_error(
                ErrorCode::Internal,
                "Desktop WebSurface operation lock is poisoned",
                false,
            )
        })?;
        // A concurrent closer may already have retired this generation.
        if self
            .require_surface_phase(key, record.generation, SurfacePhase::Closing)
            .is_err()
        {
            return Ok(());
        }
        if record.primary {
            self.capture_primary_url(&record.label);
        }
        self.adapter
            .close(&record.label)
            .map_err(|error| native_callback_error("close Desktop WebSurface", error, true))?;
        let mut surfaces = self.lock_surfaces()?;
        if surfaces
            .get(key)
            .is_some_and(|current| current.generation == record.generation)
        {
            self.retired_surface_ids
                .lock()
                .map_err(|_| {
                    callback_error(
                        ErrorCode::Internal,
                        "Desktop surface tombstone lock is poisoned",
                        false,
                    )
                })?
                .insert(key.clone());
            surfaces.remove(key);
        }
        Ok(())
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
