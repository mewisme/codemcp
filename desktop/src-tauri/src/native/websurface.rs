use std::{
    collections::{HashMap, HashSet, VecDeque},
    error::Error,
    io,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex,
    },
    time::Duration,
};

use async_trait::async_trait;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{webview::Webview, AppHandle, LogicalPosition, LogicalSize, Manager, Url, Window};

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
const MAX_SURFACE_COORDINATE: f64 = 65_536.0;
const MAX_SURFACE_DIMENSION: f64 = 32_768.0;
const SURFACE_CREATE_CALLBACK: &str = "surface.create";
const SURFACE_NAVIGATE_CALLBACK: &str = "surface.navigate";
const SURFACE_EVALUATE_CALLBACK: &str = "surface.evaluate";
const SURFACE_CLOSE_CALLBACK: &str = "surface.close";
const SURFACE_FOCUS_CALLBACK: &str = "surface.focus";
const SURFACE_VISIBILITY_CALLBACK: &str = "surface.visibility";
const PROFILE_LOGIN_PREPARE_CALLBACK: &str = "profile.login.prepare";
const PROFILE_LOGIN_VERIFY_CALLBACK: &str = "profile.login.verify";
const PROFILE_LOGOUT_CALLBACK: &str = "profile.logout";
const PRIMARY_HOME_URL: &str = "https://chatgpt.com/";

pub type SurfaceResult<T> = Result<T, Box<dyn Error>>;

#[derive(Debug, Clone, Copy)]
pub struct SurfaceBounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

pub trait NativeWebSurfaceAdapter: Send + Sync {
    fn supported(&self) -> bool;
    fn create(&self, label: &str) -> SurfaceResult<()>;
    fn close(&self, label: &str) -> SurfaceResult<()>;
    fn clear_all_browsing_data(&self, label: &str) -> SurfaceResult<()>;
    fn set_bounds(&self, label: &str, bounds: SurfaceBounds) -> SurfaceResult<()>;
    fn set_visible(&self, label: &str, visible: bool) -> SurfaceResult<()>;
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
}

#[derive(Clone)]
pub struct TauriChildWebviewAdapter {
    app: AppHandle,
    #[cfg(target_os = "windows")]
    window: Window,
    #[cfg(target_os = "windows")]
    profile_root: PathBuf,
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
    fn supported(&self) -> bool {
        cfg!(target_os = "windows")
    }

    fn create(&self, label: &str) -> SurfaceResult<()> {
        #[cfg(target_os = "windows")]
        {
            let builder = WebviewBuilder::new(
                label.to_owned(),
                WebviewUrl::External(Url::parse("about:blank")?),
            )
            .data_directory(self.profile_root.clone())
            .enable_clipboard_access()
            .focused(false)
            .on_navigation(surface_navigation_allowed)
            .on_new_window(|_, _| NewWindowResponse::Deny)
            .on_download(|_, _| false);
            let webview = self.window.add_child(
                builder,
                LogicalPosition::new(0.0, 0.0),
                LogicalSize::new(1.0, 1.0),
            )?;
            webview.hide()?;
            return Ok(());
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = label;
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
        Ok(())
    }

    fn clear_all_browsing_data(&self, label: &str) -> SurfaceResult<()> {
        self.webview(label)?.clear_all_browsing_data()?;
        Ok(())
    }

    fn set_bounds(&self, label: &str, bounds: SurfaceBounds) -> SurfaceResult<()> {
        let webview = self.webview(label)?;
        webview.set_position(LogicalPosition::new(bounds.x, bounds.y))?;
        webview.set_size(LogicalSize::new(bounds.width, bounds.height))?;
        Ok(())
    }

    fn set_visible(&self, label: &str, visible: bool) -> SurfaceResult<()> {
        let webview = self.webview(label)?;
        if visible {
            webview.show()?;
        } else {
            webview.hide()?;
        }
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
    profile_id: String,
    profile_ready: AtomicBool,
    notification_ready: AtomicBool,
    persist_profile_ready: Arc<dyn Fn(bool) -> Result<(), String> + Send + Sync>,
    primary_last_url: Mutex<Option<String>>,
    persist_primary_last_url: Arc<dyn Fn(Option<String>) -> Result<(), String> + Send + Sync>,
    max_surfaces: usize,
    surfaces: Mutex<HashMap<SurfaceKey, SurfaceRecord>>,
    known_agents: Mutex<HashMap<String, VecDeque<String>>>,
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
            profile_id,
            profile_ready: AtomicBool::new(profile_ready),
            notification_ready: AtomicBool::new(false),
            persist_profile_ready,
            primary_last_url: Mutex::new(primary_last_url.and_then(|url| safe_primary_url(&url))),
            persist_primary_last_url,
            max_surfaces: MAX_PRODUCTION_SURFACES,
            surfaces: Mutex::new(HashMap::new()),
            known_agents: Mutex::new(HashMap::new()),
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
        if let Err(error) = self.adapter.create(&label) {
            if let Ok(mut surfaces) = self.surfaces.lock() {
                surfaces.remove(&key);
            }
            return Err(native_callback_error(
                "create Desktop WebSurface",
                error,
                true,
            ));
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
        self.adapter.create(&cleanup_label).map_err(|error| {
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

        fn create(&self, label: &str) -> SurfaceResult<()> {
            self.state.lock().unwrap().labels.insert(label.to_owned());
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

        fn evaluate(&self, _label: &str, _script: &str) -> SurfaceResult<String> {
            Ok(self.state.lock().unwrap().evaluation_result.clone())
        }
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
