use std::{
    collections::{HashMap, HashSet},
    sync::{Barrier, Mutex},
};

use super::*;

const RUNTIME_A: &str = "inst_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const RUNTIME_B: &str = "inst_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const PROFILE: &str = "profile_aaaaaaaaaaaaaaaa";
const SURFACE: &str = "surface_aaaaaaaaaaaaaaaa";

#[test]
fn debug_surface_owner_requires_workspace_and_no_agent_identity() {
    let mut request = SurfaceCreateRequest {
        surface_id: SURFACE.to_owned(),
        owner: "debug_session".to_owned(),
        agent_id: String::new(),
        workspace_id: "ws_debug".to_owned(),
    };
    assert!(validate_surface_owner(&request).is_ok());
    request.workspace_id.clear();
    assert!(validate_surface_owner(&request).is_err());
    request.workspace_id = "ws_debug".to_owned();
    request.agent_id = "agent_1111111111111111".to_owned();
    assert!(validate_surface_owner(&request).is_err());
    request.agent_id.clear();
    request.owner = "script_session".to_owned();
    assert!(validate_surface_owner(&request).is_err());
}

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
fn overlay_parking_checks_actual_client_overlap_not_exact_offscreen_coordinates() {
    let viewport = tauri::PhysicalSize::new(1800, 1000);
    let parked = parked_surface_bounds();
    assert!(!native_bounds_intersect_client(
        surface_rect(parked),
        viewport,
        1.0
    ));
    assert!(!native_bounds_intersect_client(
        surface_rect(parked),
        viewport,
        1.5
    ));

    // A WebView2 controller may report a slightly different parked position.
    // It must stay live if it cannot cover a popover or dialog.
    let shifted = SurfaceBounds {
        x: -1040.0,
        y: -808.0,
        ..parked
    };
    assert!(native_bounds_differ(parked, surface_rect(shifted), 1.5));
    assert!(!native_bounds_intersect_client(
        surface_rect(shifted),
        viewport,
        1.5
    ));

    let escaped = SurfaceBounds {
        x: -950.0,
        y: 64.0,
        ..parked
    };
    assert!(native_bounds_intersect_client(
        surface_rect(escaped),
        viewport,
        1.0
    ));
    assert!(native_bounds_intersect_client(
        surface_rect(escaped),
        viewport,
        1.5
    ));
    let right = SurfaceBounds {
        x: 1799.0,
        y: 100.0,
        width: 50.0,
        height: 50.0,
    };
    assert!(native_bounds_intersect_client(
        surface_rect(right),
        viewport,
        1.0
    ));
    assert!(!native_bounds_intersect_client(
        surface_rect(SurfaceBounds { x: 1800.0, ..right }),
        viewport,
        1.0
    ));
    assert!(native_bounds_intersect_client(
        surface_rect(right),
        viewport,
        0.0
    ));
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
    // Runtime-valued bounds, not constant assertions, prove the parked child
    // has an actual usable layout viewport outside the app client area.
    let parked = parked_surface_bounds();
    assert!(parked.width >= 640.0);
    assert!(parked.height >= 480.0);
    assert!(parked.x + parked.width < 0.0);
    assert!(parked.y + parked.height < 0.0);
    assert_eq!(parked.width, BACKGROUND_SURFACE_WIDTH);
    assert_eq!(parked.height, BACKGROUND_SURFACE_HEIGHT);
}

#[test]
fn shell_parking_confirmation_fails_closed_when_native_host_cannot_confirm() {
    let adapter = FakeAdapter::supported();
    let host = DesktopSurfaceHost::new(
        adapter.clone(),
        PROFILE.to_owned(),
        true,
        Arc::new(|_| Ok(())),
    )
    .unwrap();
    assert!(host.ensure_local_route_parked().is_ok());
    adapter.state.lock().unwrap().fail_parking_confirmation = true;
    let error = host.ensure_local_route_parked().unwrap_err();
    assert!(error.message.contains("verify Desktop WebSurface parking"));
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
    let host =
        DesktopSurfaceHost::new(adapter, PROFILE.to_owned(), true, Arc::new(|_| Ok(()))).unwrap();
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
    assert!(handler
        .handle(
            SCREENSHOT_CHUNK,
            Some(
                json!({"surface_id":"surface_bbbbbbbbbbbbbbbb","capture_id":capture_id,"offset":0})
            )
        )
        .await
        .is_err());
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

#[tokio::test]
async fn screenshot_transfer_capacity_ttl_and_runtime_release_stay_bounded() {
    let host = DesktopSurfaceHost::new(
        FakeAdapter::supported(),
        PROFILE.to_owned(),
        true,
        Arc::new(|_| Ok(())),
    )
    .unwrap();
    let callbacks = host.callback_handler(RUNTIME_A.to_owned()).unwrap();
    callbacks
        .handle(
            SURFACE_CREATE_CALLBACK,
            Some(json!({"surface_id":SURFACE,"owner":"launcher_primary"})),
        )
        .await
        .unwrap();

    let mut ids = Vec::new();
    for _ in 0..SCREENSHOT_MAX_TRANSFERS {
        let opened = callbacks
            .handle(SCREENSHOT_OPEN, Some(json!({"surface_id":SURFACE})))
            .await
            .unwrap()
            .unwrap();
        ids.push(opened["capture_id"].as_str().unwrap().to_owned());
    }
    let full = callbacks
        .handle(SCREENSHOT_OPEN, Some(json!({"surface_id":SURFACE})))
        .await
        .unwrap_err();
    assert_eq!(full.code, ErrorCode::Unavailable);

    let invalid_offset = callbacks
        .handle(
            SCREENSHOT_CHUNK,
            Some(json!({"surface_id":SURFACE,"capture_id":ids[0],"offset":1})),
        )
        .await
        .unwrap_err();
    assert_eq!(invalid_offset.code, ErrorCode::InvalidArgument);

    // An expired transfer is dropped before capacity is checked, with no sleep.
    host.screenshots
        .lock()
        .unwrap()
        .get_mut(&ids[0])
        .unwrap()
        .expires = Instant::now() - Duration::from_secs(1);
    let replacement = callbacks
        .handle(SCREENSHOT_OPEN, Some(json!({"surface_id":SURFACE})))
        .await
        .unwrap()
        .unwrap();
    assert!(replacement["capture_id"].is_string());
    assert!(callbacks
        .handle(
            SCREENSHOT_CHUNK,
            Some(json!({"surface_id":SURFACE,"capture_id":ids[0],"offset":0})),
        )
        .await
        .is_err());

    host.release_runtime(RUNTIME_A);
    assert!(host.screenshots.lock().unwrap().is_empty());
}

#[tokio::test]
async fn slash_prompt_service_is_primary_only_and_json_quotes_expansions() {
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
            Some(json!({"surface_id":SURFACE,"owner":"launcher_primary"})),
        )
        .await
        .unwrap();
    let child_id = "surface_bbbbbbbbbbbbbbbb";
    callbacks
        .handle(
            SURFACE_CREATE_CALLBACK,
            Some(json!({
                "surface_id":child_id,
                "owner":"managed_agent",
                "agent_id":"agent_aaaaaaaaaaaaaaaa",
                "workspace_id":"ws_test"
            })),
        )
        .await
        .unwrap();

    adapter.state.lock().unwrap().evaluation_result = "true".to_owned();
    host.set_local_slash_prompt_names(RUNTIME_A, SURFACE, vec!["test.prompt".to_owned()])
        .unwrap();
    let setup = adapter
        .state
        .lock()
        .unwrap()
        .evaluated_scripts
        .last()
        .unwrap()
        .clone();
    assert!(setup.contains("location.origin !== 'https://chatgpt.com'"));
    assert!(setup.contains("__codemcpSlashPromptBridge"));
    assert!(host
        .set_local_slash_prompt_names(RUNTIME_A, child_id, vec!["test.prompt".to_owned()])
        .is_err());
    assert!(host
        .set_local_slash_prompt_names(RUNTIME_A, SURFACE, vec!["invalid name".to_owned()])
        .is_err());

    let expanded = "Line one\nQuote: \"value\"";
    assert!(host
        .apply_local_slash_prompt(RUNTIME_A, SURFACE, "test.prompt", expanded)
        .unwrap());
    let script = adapter
        .state
        .lock()
        .unwrap()
        .evaluated_scripts
        .last()
        .unwrap()
        .clone();
    assert!(script.contains(&serde_json::to_string(expanded).unwrap()));
    assert!(script.contains("location.origin === 'https://chatgpt.com'"));
    assert!(!script.contains(".submit("));
    assert!(host
        .apply_local_slash_prompt(RUNTIME_A, child_id, "test.prompt", expanded)
        .is_err());
    assert!(host
        .apply_local_slash_prompt(RUNTIME_A, SURFACE, "test.prompt", &"A".repeat(65537))
        .is_err());

    adapter.state.lock().unwrap().evaluation_result = "\"test.prompt\"".to_owned();
    assert_eq!(
        host.take_local_slash_prompt(RUNTIME_A, SURFACE).unwrap(),
        Some("test.prompt".to_owned())
    );
    assert!(host.take_local_slash_prompt(RUNTIME_A, child_id).is_err());
}

#[tokio::test]
async fn selected_prompt_inserts_only_into_primary_without_submitting() {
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
    let child_id = "surface_bbbbbbbbbbbbbbbb";
    callbacks
        .handle(
            SURFACE_CREATE_CALLBACK,
            Some(json!({
                "surface_id": child_id,
                "owner": "managed_agent",
                "agent_id": "agent_aaaaaaaaaaaaaaaa",
                "workspace_id": "ws_test"
            })),
        )
        .await
        .unwrap();

    adapter.state.lock().unwrap().evaluation_result = "true".to_owned();
    let content = "Line one\n\"quoted\"";
    assert!(host
        .insert_local_prompt_text(RUNTIME_A, SURFACE, content)
        .unwrap());
    let script = adapter
        .state
        .lock()
        .unwrap()
        .evaluated_scripts
        .last()
        .unwrap()
        .clone();
    assert!(script.contains("location.origin !== 'https://chatgpt.com'"));
    assert!(script.contains(&serde_json::to_string(content).unwrap()));
    assert!(script.contains("?.inject("));
    assert!(!script.contains(".submit("));
    assert!(host
        .insert_local_prompt_text(RUNTIME_A, child_id, content)
        .is_err());
    assert!(host
        .insert_local_prompt_text("other-runtime", SURFACE, content)
        .is_err());
    assert!(host
        .insert_local_prompt_text(RUNTIME_A, SURFACE, " ")
        .is_err());
    assert!(host
        .insert_local_prompt_text(RUNTIME_A, SURFACE, &"x".repeat(65537))
        .is_err());
}

#[test]
fn devtools_evaluation_decodes_awaited_json_and_rejects_unresolved_results() {
    let parameters: Value =
        serde_json::from_str(&devtools_evaluation_parameters("(async()=>42)()").unwrap()).unwrap();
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
    assert!(
        parse_devtools_evaluation(r#"{"result":{"type":"object","description":"Promise"}}"#)
            .is_err()
    );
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
    input_events: Vec<(String, String, Value)>,
    fail_parking_confirmation: bool,
    fail_close: bool,
    fail_clear: bool,
    fail_create_after_insert: bool,
}

#[derive(Default, Clone)]
struct AdapterGates {
    create: Option<(Arc<Barrier>, Arc<Barrier>)>,
    navigate: Option<(Arc<Barrier>, Arc<Barrier>)>,
    evaluate: Option<(Arc<Barrier>, Arc<Barrier>)>,
    clear: Option<(Arc<Barrier>, Arc<Barrier>)>,
    current_url: Option<(Arc<Barrier>, Arc<Barrier>)>,
}

struct FakeAdapter {
    supported: bool,
    state: Mutex<FakeAdapterState>,
    gates: Mutex<AdapterGates>,
}

impl FakeAdapter {
    fn supported() -> Arc<Self> {
        Arc::new(Self {
            supported: true,
            state: Mutex::new(FakeAdapterState {
                evaluation_result: r#"{"ok":true}"#.to_owned(),
                ..FakeAdapterState::default()
            }),
            gates: Mutex::new(AdapterGates::default()),
        })
    }

    fn unsupported() -> Arc<Self> {
        Arc::new(Self {
            supported: false,
            state: Mutex::new(FakeAdapterState::default()),
            gates: Mutex::new(AdapterGates::default()),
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
    fn ensure_route_parked(&self) -> SurfaceResult<()> {
        if self.state.lock().unwrap().fail_parking_confirmation {
            return Err(std::io::Error::other("native child placement is unconfirmed").into());
        }
        Ok(())
    }

    fn create(&self, label: &str, primary: bool) -> SurfaceResult<()> {
        if let Some((entered, resume)) = self.gates.lock().unwrap().create.clone() {
            entered.wait();
            resume.wait();
        }
        let mut state = self.state.lock().unwrap();
        state.labels.insert(label.to_owned());
        state.created_surfaces.push((label.to_owned(), primary));
        if state.fail_create_after_insert {
            return Err(io::Error::other("injected failure after native allocation").into());
        }
        Ok(())
    }

    fn close(&self, label: &str) -> SurfaceResult<()> {
        let mut state = self.state.lock().unwrap();
        if state.fail_close {
            return Err(io::Error::other("injected native close failure").into());
        }
        state.labels.remove(label);
        state.closed.push(label.to_owned());
        Ok(())
    }

    fn clear_all_browsing_data(&self, label: &str) -> SurfaceResult<()> {
        if let Some((entered, resume)) = self.gates.lock().unwrap().clear.clone() {
            entered.wait();
            resume.wait();
        }
        let mut state = self.state.lock().unwrap();
        if state.fail_clear {
            return Err(io::Error::other("injected native browsing data clear failure").into());
        }
        state.cleared.push(label.to_owned());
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
        if let Some((entered, resume)) = self.gates.lock().unwrap().navigate.clone() {
            entered.wait();
            resume.wait();
        }
        self.state
            .lock()
            .unwrap()
            .navigations
            .push((label.to_owned(), url.to_string()));
        Ok(())
    }

    fn current_url(&self, label: &str) -> SurfaceResult<Url> {
        if let Some((entered, resume)) = self.gates.lock().unwrap().current_url.clone() {
            entered.wait();
            resume.wait();
        }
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
        if let Some((entered, resume)) = self.gates.lock().unwrap().evaluate.clone() {
            entered.wait();
            resume.wait();
        }
        let mut state = self.state.lock().unwrap();
        state.appearance_events.push("evaluate");
        state.evaluated_scripts.push(script.to_owned());
        Ok(state.evaluation_result.clone())
    }

    fn devtools(&self, label: &str, method: &str, params: &str) -> SurfaceResult<String> {
        match method {
            "Input.dispatchKeyEvent" | "Input.insertText" => {
                let parsed: Value = serde_json::from_str(params)?;
                self.state.lock().unwrap().input_events.push((
                    label.to_owned(),
                    method.to_owned(),
                    parsed,
                ));
                Ok("{}".to_owned())
            }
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

    fn set_canvas_transparent(&self, label: &str, enabled: bool, theme: &str) -> SurfaceResult<()> {
        let mut state = self.state.lock().unwrap();
        state.appearance_events.push("native_background");
        state
            .canvas_backdrops
            .push((label.to_owned(), enabled, theme.to_owned()));
        Ok(())
    }
}

fn primary_create_request(surface_id: &str) -> SurfaceCreateRequest {
    SurfaceCreateRequest {
        surface_id: surface_id.to_owned(),
        owner: "launcher_primary".to_owned(),
        agent_id: String::new(),
        workspace_id: String::new(),
    }
}

fn await_surface_phase(
    host: &DesktopSurfaceHost,
    runtime_id: &str,
    surface_id: &str,
    expected: SurfacePhase,
) {
    let key = SurfaceKey {
        runtime_id: runtime_id.to_owned(),
        surface_id: surface_id.to_owned(),
    };
    let deadline = Instant::now() + Duration::from_secs(4);
    loop {
        if host
            .surfaces
            .lock()
            .unwrap()
            .get(&key)
            .is_some_and(|record| record.phase == expected)
        {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "surface did not reach {expected:?}"
        );
        std::thread::yield_now();
    }
}

#[test]
fn in_flight_native_create_cannot_outlive_runtime_release() {
    let adapter = FakeAdapter::supported();
    let entered = Arc::new(Barrier::new(2));
    let resume = Arc::new(Barrier::new(2));
    adapter.gates.lock().unwrap().create = Some((entered.clone(), resume.clone()));
    let host = DesktopSurfaceHost::new(
        adapter.clone(),
        PROFILE.to_owned(),
        true,
        Arc::new(|_| Ok(())),
    )
    .unwrap();
    let creating = host.clone();
    let create = std::thread::spawn(move || {
        creating.create_surface(RUNTIME_A, primary_create_request(SURFACE))
    });
    entered.wait();
    await_surface_phase(&host, RUNTIME_A, SURFACE, SurfacePhase::Creating);
    assert!(
        host.create_surface(RUNTIME_A, primary_create_request(SURFACE))
            .is_err(),
        "duplicate creation must not acknowledge a missing native controller"
    );
    let releasing = host.clone();
    let release = std::thread::spawn(move || releasing.release_runtime(RUNTIME_A));
    await_surface_phase(&host, RUNTIME_A, SURFACE, SurfacePhase::Closing);

    assert!(host
        .navigate_surface(
            RUNTIME_A,
            SurfaceNavigateRequest {
                surface_id: SURFACE.to_owned(),
                url: PRIMARY_HOME_URL.to_owned()
            }
        )
        .is_err());
    assert!(host
        .create_surface(
            RUNTIME_A,
            primary_create_request("surface_bbbbbbbbbbbbbbbb")
        )
        .is_err());
    resume.wait();
    let result = create.join().unwrap();
    assert!(
        result.is_err(),
        "create acknowledged a surface retired during allocation"
    );
    release.join().unwrap();
    assert!(host.owned_surface_ids(RUNTIME_A).is_empty());
    let state = adapter.state.lock().unwrap();
    assert!(
        state.labels.is_empty(),
        "late native WebView leaked after release"
    );
    assert_eq!(state.created_surfaces.len(), 1);
    assert_eq!(state.closed.len(), 1);
}

#[test]
fn host_shutdown_cleans_delayed_create_and_rejects_later_callbacks() {
    let adapter = FakeAdapter::supported();
    let entered = Arc::new(Barrier::new(2));
    let resume = Arc::new(Barrier::new(2));
    adapter.gates.lock().unwrap().create = Some((entered.clone(), resume.clone()));
    let host = DesktopSurfaceHost::new(
        adapter.clone(),
        PROFILE.to_owned(),
        true,
        Arc::new(|_| Ok(())),
    )
    .unwrap();
    let creating = host.clone();
    let create = std::thread::spawn(move || {
        creating.create_surface(RUNTIME_A, primary_create_request(SURFACE))
    });
    entered.wait();
    let closing = host.clone();
    let release = std::thread::spawn(move || closing.release_all());
    await_surface_phase(&host, RUNTIME_A, SURFACE, SurfacePhase::Closing);
    assert!(host
        .create_surface(
            RUNTIME_B,
            primary_create_request("surface_bbbbbbbbbbbbbbbb")
        )
        .is_err());
    resume.wait();
    assert!(create.join().unwrap().is_err());
    release.join().unwrap();
    assert!(adapter.state.lock().unwrap().labels.is_empty());
    assert!(host.owned_surface_ids(RUNTIME_A).is_empty());
}

#[test]
fn logout_cleanup_does_not_permanently_close_the_desktop_host() {
    let adapter = FakeAdapter::supported();
    let host = DesktopSurfaceHost::new(
        adapter.clone(),
        PROFILE.to_owned(),
        true,
        Arc::new(|_| Ok(())),
    )
    .unwrap();
    host.create_surface(RUNTIME_A, primary_create_request(SURFACE))
        .unwrap();
    host.release_for_logout().unwrap();
    assert!(adapter.state.lock().unwrap().labels.is_empty());
    host.create_surface(
        RUNTIME_A,
        primary_create_request("surface_bbbbbbbbbbbbbbbb"),
    )
    .unwrap();
    assert_eq!(adapter.state.lock().unwrap().labels.len(), 1);
}

#[test]
fn blocked_navigation_cannot_dispatch_evaluation_after_close_or_recreation() {
    let adapter = FakeAdapter::supported();
    let host = DesktopSurfaceHost::new(
        adapter.clone(),
        PROFILE.to_owned(),
        true,
        Arc::new(|_| Ok(())),
    )
    .unwrap();
    host.create_surface(RUNTIME_A, primary_create_request(SURFACE))
        .unwrap();
    let entered = Arc::new(Barrier::new(2));
    let resume = Arc::new(Barrier::new(2));
    adapter.gates.lock().unwrap().navigate = Some((entered.clone(), resume.clone()));

    let navigating = host.clone();
    let nav = std::thread::spawn(move || {
        navigating.navigate_surface(
            RUNTIME_A,
            SurfaceNavigateRequest {
                surface_id: SURFACE.to_owned(),
                url: "https://chatgpt.com/c/before-close".to_owned(),
            },
        )
    });
    entered.wait();
    let closing = host.clone();
    let close = std::thread::spawn(move || {
        closing.close_surface(
            RUNTIME_A,
            SurfaceCloseRequest {
                surface_id: SURFACE.to_owned(),
            },
        )
    });
    await_surface_phase(&host, RUNTIME_A, SURFACE, SurfacePhase::Closing);
    assert!(host
        .evaluate_surface(
            RUNTIME_A,
            SurfaceEvaluateRequest {
                surface_id: SURFACE.to_owned(),
                expression: "({late:true})".to_owned()
            }
        )
        .is_err());
    assert!(host
        .create_surface(RUNTIME_A, primary_create_request(SURFACE))
        .is_err());
    resume.wait();
    assert!(
        nav.join().unwrap().is_err(),
        "navigation acknowledged a closing surface"
    );
    close.join().unwrap().unwrap();
    assert!(
        host.create_surface(RUNTIME_A, primary_create_request(SURFACE))
            .is_err(),
        "closed ID was recycled without a wire-level generation token"
    );
    let newer = "surface_bbbbbbbbbbbbbbbb";
    host.create_surface(RUNTIME_A, primary_create_request(newer))
        .unwrap();
    assert!(host
        .evaluate_surface(
            RUNTIME_A,
            SurfaceEvaluateRequest {
                surface_id: SURFACE.to_owned(),
                expression: "({stale:true})".to_owned()
            }
        )
        .is_err());
    let state = adapter.state.lock().unwrap();
    assert!(
        state.evaluated_scripts.is_empty(),
        "stale evaluate reached a native controller"
    );
    assert_eq!(state.navigations.len(), 1);
    assert!(state
        .labels
        .contains(&surface_label(RUNTIME_A, newer).unwrap()));
    assert!(!state
        .labels
        .contains(&surface_label(RUNTIME_A, SURFACE).unwrap()));
}

#[test]
fn evaluation_in_flight_is_fenced_by_runtime_shutdown() {
    let adapter = FakeAdapter::supported();
    let host = DesktopSurfaceHost::new(
        adapter.clone(),
        PROFILE.to_owned(),
        true,
        Arc::new(|_| Ok(())),
    )
    .unwrap();
    host.create_surface(RUNTIME_A, primary_create_request(SURFACE))
        .unwrap();
    let entered = Arc::new(Barrier::new(2));
    let resume = Arc::new(Barrier::new(2));
    adapter.gates.lock().unwrap().evaluate = Some((entered.clone(), resume.clone()));
    let evaluating = host.clone();
    let eval = std::thread::spawn(move || {
        evaluating.evaluate_surface(
            RUNTIME_A,
            SurfaceEvaluateRequest {
                surface_id: SURFACE.to_owned(),
                expression: "({before_release:true})".to_owned(),
            },
        )
    });
    entered.wait();
    let releasing = host.clone();
    let release = std::thread::spawn(move || releasing.release_runtime(RUNTIME_A));
    await_surface_phase(&host, RUNTIME_A, SURFACE, SurfacePhase::Closing);
    resume.wait();
    assert!(
        eval.join().unwrap().is_err(),
        "evaluation acknowledged a retired runtime"
    );
    release.join().unwrap();
    assert!(adapter.state.lock().unwrap().labels.is_empty());
}

#[test]
fn native_close_failure_preserves_retryable_closing_record() {
    let adapter = FakeAdapter::supported();
    let host = DesktopSurfaceHost::new(
        adapter.clone(),
        PROFILE.to_owned(),
        true,
        Arc::new(|_| Ok(())),
    )
    .unwrap();
    host.create_surface(RUNTIME_A, primary_create_request(SURFACE))
        .unwrap();
    adapter.state.lock().unwrap().fail_close = true;
    let request = || SurfaceCloseRequest {
        surface_id: SURFACE.to_owned(),
    };
    assert!(host.close_surface(RUNTIME_A, request()).is_err());
    await_surface_phase(&host, RUNTIME_A, SURFACE, SurfacePhase::Closing);
    assert!(host
        .navigate_surface(
            RUNTIME_A,
            SurfaceNavigateRequest {
                surface_id: SURFACE.to_owned(),
                url: PRIMARY_HOME_URL.to_owned()
            }
        )
        .is_err());
    adapter.state.lock().unwrap().fail_close = false;
    host.close_surface(RUNTIME_A, request()).unwrap();
    assert!(host.owned_surface_ids(RUNTIME_A).is_empty());
    assert!(adapter.state.lock().unwrap().labels.is_empty());
}

#[test]
fn partial_native_create_failure_cleans_controller_before_retry() {
    let adapter = FakeAdapter::supported();
    let host = DesktopSurfaceHost::new(
        adapter.clone(),
        PROFILE.to_owned(),
        true,
        Arc::new(|_| Ok(())),
    )
    .unwrap();
    adapter.state.lock().unwrap().fail_create_after_insert = true;
    assert!(host
        .create_surface(RUNTIME_A, primary_create_request(SURFACE))
        .is_err());
    assert!(host.owned_surface_ids(RUNTIME_A).is_empty());
    assert!(adapter.state.lock().unwrap().labels.is_empty());
    adapter.state.lock().unwrap().fail_create_after_insert = false;
    host.create_surface(RUNTIME_A, primary_create_request(SURFACE))
        .unwrap();
    assert!(adapter
        .state
        .lock()
        .unwrap()
        .labels
        .contains(&surface_label(RUNTIME_A, SURFACE).unwrap()));
}

#[tokio::test]
async fn staged_client_callback_lease_fences_old_session_after_same_runtime_rebind() {
    let adapter = FakeAdapter::supported();
    let host = DesktopSurfaceHost::new(
        adapter.clone(),
        PROFILE.to_owned(),
        true,
        Arc::new(|_| Ok(())),
    )
    .unwrap();
    let (old, old_lease) = host.staged_callback_handler(RUNTIME_A.to_owned()).unwrap();
    let create = || json!({"surface_id": SURFACE, "owner": "launcher_primary"});
    let available = host.native_callback_workers.available_permits();
    assert!(old
        .handle(SURFACE_CREATE_CALLBACK, Some(create()))
        .await
        .is_err());
    assert_eq!(
        host.native_callback_workers.available_permits(),
        available,
        "pre-cutover callback must be rejected before acquiring a native worker permit"
    );
    old_lease.activate();
    old.handle(SURFACE_CREATE_CALLBACK, Some(create()))
        .await
        .unwrap();
    assert_eq!(adapter.state.lock().unwrap().labels.len(), 1);

    let (replacement, new_lease) = host.staged_callback_handler(RUNTIME_A.to_owned()).unwrap();
    old_lease.deactivate();
    new_lease.activate();
    assert!(old
        .handle(SURFACE_CLOSE_CALLBACK, Some(json!({"surface_id": SURFACE})))
        .await
        .is_err());
    replacement
        .handle(SURFACE_CREATE_CALLBACK, Some(create()))
        .await
        .unwrap();
    assert_eq!(
        adapter.state.lock().unwrap().labels.len(),
        1,
        "same-incarnation reconnect must not tear down the existing WebView"
    );
    replacement
        .handle(SURFACE_FOCUS_CALLBACK, Some(json!({"surface_id": SURFACE})))
        .await
        .unwrap();

    new_lease.deactivate();
    host.replace_runtime_incarnation(RUNTIME_A);
    let (new_run, new_run_lease) = host.staged_callback_handler(RUNTIME_A.to_owned()).unwrap();
    new_run_lease.activate();
    assert!(replacement
        .handle(
            SURFACE_NAVIGATE_CALLBACK,
            Some(json!({"surface_id": SURFACE, "url": PRIMARY_HOME_URL}))
        )
        .await
        .is_err());
    new_run
        .handle(SURFACE_CREATE_CALLBACK, Some(create()))
        .await
        .unwrap();
    assert_eq!(
        adapter.state.lock().unwrap().labels.len(),
        1,
        "new verified runtime incarnation can reclaim its native surface label"
    );
    assert_eq!(adapter.state.lock().unwrap().created_surfaces.len(), 2);
}

#[test]
fn runtime_reselection_after_release_accepts_a_new_verified_callback_lease() {
    let adapter = FakeAdapter::supported();
    let host = DesktopSurfaceHost::new(
        adapter.clone(),
        PROFILE.to_owned(),
        true,
        Arc::new(|_| Ok(())),
    )
    .unwrap();
    host.create_surface(RUNTIME_A, primary_create_request(SURFACE))
        .unwrap();
    host.release_runtime(RUNTIME_A);
    assert!(host
        .create_surface(RUNTIME_A, primary_create_request(SURFACE))
        .is_err());
    host.activate_runtime(RUNTIME_A);
    host.create_surface(RUNTIME_A, primary_create_request(SURFACE))
        .unwrap();
    assert_eq!(adapter.state.lock().unwrap().labels.len(), 1);
}

#[test]
fn profile_logout_fences_native_callback_creation_until_clear_finishes() {
    let adapter = FakeAdapter::supported();
    let host = DesktopSurfaceHost::new(
        adapter.clone(),
        PROFILE.to_owned(),
        true,
        Arc::new(|_| Ok(())),
    )
    .unwrap();
    host.create_surface(RUNTIME_A, primary_create_request(SURFACE))
        .unwrap();
    let entered = Arc::new(Barrier::new(2));
    let resume = Arc::new(Barrier::new(2));
    adapter.gates.lock().unwrap().clear = Some((entered.clone(), resume.clone()));
    let owner = host.clone();
    let worker = std::thread::spawn(move || {
        owner.logout_profile(ProfileLogoutRequest {
            profile_id: PROFILE.to_owned(),
        })
    });
    entered.wait();
    assert!(host.logout_in_progress.load(Ordering::SeqCst));
    assert!(host
        .create_surface(
            RUNTIME_A,
            primary_create_request("surface_bbbbbbbbbbbbbbbb")
        )
        .is_err());
    assert!(
        host.logout_profile(ProfileLogoutRequest {
            profile_id: PROFILE.to_owned(),
        })
        .is_err(),
        "concurrent logout must not create a second cleanup worker"
    );
    assert!(host.focus_local_surface(RUNTIME_A, SURFACE).is_err());
    resume.wait();
    worker.join().unwrap().unwrap();
    adapter.gates.lock().unwrap().clear = None;
    assert!(!host.profile_cleanup_required.load(Ordering::SeqCst));
    host.create_surface(
        RUNTIME_A,
        primary_create_request("surface_bbbbbbbbbbbbbbbb"),
    )
    .unwrap();
    assert_eq!(adapter.state.lock().unwrap().labels.len(), 1);
}

#[test]
fn incomplete_profile_cleanup_quarantines_host_until_retry_succeeds() {
    let adapter = FakeAdapter::supported();
    let host = DesktopSurfaceHost::new(
        adapter.clone(),
        PROFILE.to_owned(),
        true,
        Arc::new(|_| Ok(())),
    )
    .unwrap();
    host.create_surface(RUNTIME_A, primary_create_request(SURFACE))
        .unwrap();
    adapter.state.lock().unwrap().fail_clear = true;
    let request = || ProfileLogoutRequest {
        profile_id: PROFILE.to_owned(),
    };
    assert!(host.logout_profile(request()).is_err());
    assert!(!host.logout_in_progress.load(Ordering::SeqCst));
    assert!(host.profile_cleanup_required.load(Ordering::SeqCst));
    assert!(
        !host.profile_ready.load(Ordering::SeqCst),
        "failed native clear must not retain authenticated-ready status"
    );
    assert!(host
        .create_surface(
            RUNTIME_A,
            primary_create_request("surface_bbbbbbbbbbbbbbbb")
        )
        .is_err());
    adapter.state.lock().unwrap().fail_clear = false;
    host.logout_profile(request()).unwrap();
    assert!(!host.profile_cleanup_required.load(Ordering::SeqCst));
    host.create_surface(
        RUNTIME_A,
        primary_create_request("surface_bbbbbbbbbbbbbbbb"),
    )
    .unwrap();
}

#[test]
fn failed_existing_surface_close_blocks_profile_cleanup_until_retry() {
    let adapter = FakeAdapter::supported();
    let host = DesktopSurfaceHost::new(
        adapter.clone(),
        PROFILE.to_owned(),
        true,
        Arc::new(|_| Ok(())),
    )
    .unwrap();
    host.create_surface(RUNTIME_A, primary_create_request(SURFACE))
        .unwrap();
    adapter.state.lock().unwrap().fail_close = true;
    let request = || ProfileLogoutRequest {
        profile_id: PROFILE.to_owned(),
    };
    assert!(host.logout_profile(request()).is_err());
    assert!(host.profile_cleanup_required.load(Ordering::SeqCst));
    assert!(adapter.state.lock().unwrap().cleared.is_empty());
    adapter.state.lock().unwrap().fail_close = false;
    host.logout_profile(request()).unwrap();
    assert!(adapter.state.lock().unwrap().labels.is_empty());
}

#[test]
fn partially_created_profile_cleanup_surface_is_closed_and_can_retry() {
    let adapter = FakeAdapter::supported();
    let host = DesktopSurfaceHost::new(
        adapter.clone(),
        PROFILE.to_owned(),
        true,
        Arc::new(|_| Ok(())),
    )
    .unwrap();
    let request = || ProfileLogoutRequest {
        profile_id: PROFILE.to_owned(),
    };
    adapter.state.lock().unwrap().fail_create_after_insert = true;
    assert!(host.logout_profile(request()).is_err());
    assert!(host.profile_cleanup_required.load(Ordering::SeqCst));
    assert!(!host.profile_ready.load(Ordering::SeqCst));
    assert!(
        adapter.state.lock().unwrap().labels.is_empty(),
        "partial native cleanup controller should be closed after factory error"
    );
    adapter.state.lock().unwrap().fail_create_after_insert = false;
    host.logout_profile(request()).unwrap();
    assert!(!host.profile_cleanup_required.load(Ordering::SeqCst));
    assert!(adapter.state.lock().unwrap().labels.is_empty());
}

#[test]
fn in_flight_native_url_snapshot_cannot_restore_path_after_logout() {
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
    host.create_surface(RUNTIME_A, primary_create_request(SURFACE))
        .unwrap();
    adapter.state.lock().unwrap().navigations.push((
        surface_label(RUNTIME_A, SURFACE).unwrap(),
        "https://chatgpt.com/c/private-session?token=private".to_owned(),
    ));
    let entered = Arc::new(Barrier::new(2));
    let resume = Arc::new(Barrier::new(2));
    adapter.gates.lock().unwrap().current_url = Some((entered.clone(), resume.clone()));
    let snapshot_host = host.clone();
    let snapshot = std::thread::spawn(move || snapshot_host.snapshot_primary_url());
    entered.wait();
    let logout_host = host.clone();
    let (done_tx, done_rx) = std::sync::mpsc::channel();
    let logout = std::thread::spawn(move || {
        let result = logout_host.logout_profile(ProfileLogoutRequest {
            profile_id: PROFILE.to_owned(),
        });
        done_tx.send(result).unwrap();
    });
    let first = done_rx.recv_timeout(Duration::from_secs(3)).unwrap();
    assert!(first.is_err(),
        "a native URL snapshot in progress must make logout retryable instead of blocking the UI thread");
    resume.wait();
    snapshot.join().unwrap();
    logout.join().unwrap();
    adapter.gates.lock().unwrap().current_url = None;
    host.logout_profile(ProfileLogoutRequest {
        profile_id: PROFILE.to_owned(),
    })
    .unwrap();
    assert!(
        saved.lock().unwrap().is_none(),
        "logout must clear the path even after an in-flight native URL snapshot"
    );
    assert!(host.primary_last_url.lock().unwrap().is_none());
    assert!(adapter.state.lock().unwrap().labels.is_empty());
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

#[tokio::test]
async fn native_keyboard_callbacks_are_scoped_and_cdp_methods_are_fixed() {
    let adapter = FakeAdapter::supported();
    let host = DesktopSurfaceHost::new(
        adapter.clone(),
        PROFILE.to_owned(),
        true,
        Arc::new(|_| Ok(())),
    )
    .unwrap();
    let callback = host.callback_handler(RUNTIME_A.to_owned()).unwrap();
    callback
        .handle(
            SURFACE_CREATE_CALLBACK,
            Some(json!({
                "surface_id": SURFACE, "owner": "managed_agent",
                "agent_id": "agent_0123456789abcdef", "workspace_id": "ws_test",
            })),
        )
        .await
        .unwrap();

    for key in ["@", " ", "\u{1b}", "ArrowLeft", "ArrowRight"] {
        callback
            .handle(
                SURFACE_KEY_CALLBACK,
                Some(json!({"surface_id":SURFACE,"key":key})),
            )
            .await
            .unwrap();
    }
    callback
        .handle(
            SURFACE_INSERT_TEXT_CALLBACK,
            Some(json!({"surface_id":SURFACE,"text":"WSL"})),
        )
        .await
        .unwrap();

    let events = adapter.state.lock().unwrap().input_events.clone();
    assert_eq!(events.len(), 13);
    let native_label = host.surface_label(RUNTIME_A, SURFACE).unwrap();
    assert!(events.iter().all(|(label, _, _)| label == &native_label));
    assert_eq!(events[0].1, "Input.dispatchKeyEvent");
    assert_eq!(events[0].2["type"], "keyDown");
    assert_eq!(events[0].2["key"], "@");
    assert_eq!(events[1].2["type"], "char");
    assert_eq!(events[1].2["text"], "@");
    assert_eq!(events[1].2["unmodifiedText"], "2");
    assert_eq!(events[1].2["windowsVirtualKeyCode"], 64);
    assert_eq!(events[1].2["nativeVirtualKeyCode"], 64);
    assert_eq!(events[0].2["windowsVirtualKeyCode"], 50);
    assert_eq!(events[0].2["nativeVirtualKeyCode"], 50);
    assert_eq!(events[2].2["type"], "keyUp");
    assert_eq!(events[4].2["type"], "char");
    assert_eq!(events[4].2["text"], " ");
    assert_eq!(events[4].2["unmodifiedText"], " ");
    assert_eq!(events[4].2["windowsVirtualKeyCode"], 32);
    assert_eq!(events[6].2["type"], "keyDown");
    assert_eq!(events[6].2["key"], "Escape");
    assert_eq!(events[7].2["type"], "keyUp");
    assert_eq!(events[8].2["key"], "ArrowLeft");
    assert_eq!(events[8].2["windowsVirtualKeyCode"], 37);
    assert_eq!(events[8].2["type"], "keyDown");
    assert_eq!(events[9].2["type"], "keyUp");
    assert_eq!(events[10].2["key"], "ArrowRight");
    assert_eq!(events[10].2["windowsVirtualKeyCode"], 39);
    assert_eq!(events[10].2["type"], "keyDown");
    assert_eq!(events[11].2["type"], "keyUp");
    assert_eq!(events[12].1, "Input.insertText");
    assert_eq!(events[12].2["text"], "WSL");

    let previous = events.len();
    for invalid in [
        json!({"surface_id":SURFACE,"key":"Enter"}),
        json!({"surface_id":SURFACE,"key":"@","method":"Runtime.evaluate"}),
        json!({"surface_id":"surface_bbbbbbbbbbbbbbbb","key":"@"}),
    ] {
        assert!(callback
            .handle(SURFACE_KEY_CALLBACK, Some(invalid))
            .await
            .is_err());
    }
    let wrong_runtime = host.callback_handler(RUNTIME_B.to_owned()).unwrap();
    assert!(wrong_runtime
        .handle(
            SURFACE_INSERT_TEXT_CALLBACK,
            Some(json!({"surface_id":SURFACE,"text":"WSL"}))
        )
        .await
        .is_err());
    assert!(callback
        .handle(
            SURFACE_INSERT_TEXT_CALLBACK,
            Some(json!({"surface_id":SURFACE,"text":"X".repeat(4097)}))
        )
        .await
        .is_err());
    assert_eq!(adapter.state.lock().unwrap().input_events.len(), previous);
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
    assert_eq!(capabilities.max_surfaces, MAX_SURFACES);
    assert!(capabilities.surface.navigate);
    assert!(capabilities.surface.evaluate);
    assert!(capabilities.surface.close);
    assert!(capabilities.surface.focus);
    assert!(capabilities.surface.keyboard);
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
    assert!(!capabilities.surface.keyboard);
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
async fn configured_agent_capacity_can_exceed_eight_surfaces_with_a_primary() {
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
            Some(json!({
                "surface_id": "surface_ffffffffffffffff",
                "owner": "launcher_primary"
            })),
        )
        .await
        .unwrap();
    for index in 0..20 {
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
    assert_eq!(adapter.state.lock().unwrap().labels.len(), 21);
    host.release_runtime(RUNTIME_A);
    assert!(adapter.state.lock().unwrap().labels.is_empty());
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
    for index in 0..MAX_SURFACES {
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
    assert_eq!(adapter.state.lock().unwrap().labels.len(), MAX_SURFACES);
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
#[tokio::test]
async fn callback_allowlist_and_runtime_ownership_remain_strict() {
    let adapter = FakeAdapter::supported();
    let host = DesktopSurfaceHost::new(
        adapter.clone(),
        PROFILE.to_owned(),
        true,
        Arc::new(|_| Ok(())),
    )
    .unwrap();
    let owner = host.callback_handler(RUNTIME_A.to_owned()).unwrap();
    let foreign = host.callback_handler(RUNTIME_B.to_owned()).unwrap();

    for name in [
        "surface.create.extra",
        "surface.download",
        "profile.cookie.read",
    ] {
        let error = owner.handle(name, Some(json!({}))).await.unwrap_err();
        assert_eq!(error.code, ErrorCode::Unsupported, "{name}");
        assert!(!error.retryable);
    }
    let unknown_field = owner
        .handle(
            SURFACE_CREATE_CALLBACK,
            Some(json!({
                "surface_id": SURFACE,
                "owner": "launcher_primary",
                "unexpected": true
            })),
        )
        .await
        .unwrap_err();
    assert_eq!(unknown_field.code, ErrorCode::InvalidArgument);
    let inconsistent_owner = owner
        .handle(
            SURFACE_CREATE_CALLBACK,
            Some(json!({
                "surface_id": SURFACE,
                "owner": "managed_agent"
            })),
        )
        .await
        .unwrap_err();
    assert_eq!(inconsistent_owner.code, ErrorCode::InvalidArgument);

    let created = owner
        .handle(
            SURFACE_CREATE_CALLBACK,
            Some(json!({ "surface_id": SURFACE, "owner": "launcher_primary" })),
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(created, json!({ "created": true }));
    let foreign_error = foreign
        .handle(
            SURFACE_FOCUS_CALLBACK,
            Some(json!({ "surface_id": SURFACE })),
        )
        .await
        .unwrap_err();
    assert_eq!(foreign_error.code, ErrorCode::NotFound);
    let unknown_action_field = owner
        .handle(
            SURFACE_VISIBILITY_CALLBACK,
            Some(json!({ "surface_id": SURFACE, "visible": true, "unknown": 1 })),
        )
        .await
        .unwrap_err();
    assert_eq!(unknown_action_field.code, ErrorCode::InvalidArgument);
    assert_eq!(adapter.state.lock().unwrap().focused.len(), 0);
}
