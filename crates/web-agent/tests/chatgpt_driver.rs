//! The ChatGPT Web driver against a controlled fixture site (a TEST DOUBLE imitating the DOM contract) in the
//! machine's own headless Chrome/Edge. When no browser is installed the tests print SKIPPED and pass.
#![allow(missing_docs)]

#[path = "support/chatgpt_fixture.rs"]
mod fixture;

use codemcp_browser::{
    AdapterId, BoxFut, Config, CurrentGeneration, Manager, OpenSpec, detect_executable,
};
use codemcp_web_agent::sites::chatgpt::ChatGpt;
use codemcp_web_agent::{
    ConnectorStatus, Driver, DriverError, DriverOptions, ErrorCode, Key, Phase, PreflightOptions,
    SessionTab, SiteAdapter, Tab, TabError, TurnRequest, TurnState, preflight_with,
};
use fixture::Fixture;
use serde_json::json;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const OWNER: &str = "agent-test";
const TOKEN: &str = "TOKEN-1234-ABCD";

struct Env {
    mgr: Manager,
    fx: Fixture,
    id: String,
    tab: Arc<SessionTab>,
}

async fn env(tag: &str) -> Option<Env> {
    env_with(tag, true).await
}

async fn env_with(tag: &str, fenced: bool) -> Option<Env> {
    let exe = detect_executable(None).or_else(|| {
        println!("SKIPPED: no Chrome/Edge/Chromium installed");
        None
    })?;
    let root = std::env::temp_dir().join(format!("cm-chatgpt-{tag}-{}", std::process::id()));
    let mut cfg = Config::new(root);
    cfg.settings.backend = AdapterId::External;
    cfg.settings.external_enabled = true;
    cfg.settings.external_executable = Some(exe);
    cfg.settings.headless = true;
    let cur = Arc::new(AtomicU64::new(1));
    let current: CurrentGeneration = Arc::new(move || Some(cur.load(Ordering::SeqCst)));
    let mgr = Manager::new(cfg, current, None);
    let fx = Fixture::start();
    let info = mgr
        .open(OpenSpec {
            owner: OWNER,
            workspace: "ws1:test",
            generation: Some(1),
            window_id: "w1",
            adapter: AdapterId::External,
            provider: Some("chatgpt-test"),
            auth_profile: None,
            task_id: None,
            allowed_origins: fenced.then(|| vec![fx.origin.clone()]),
            url: None,
        })
        .await
        .expect("open a browser session");
    let tab = Arc::new(SessionTab::new(
        mgr.clone(),
        OWNER,
        Some(1),
        info.id.clone(),
    ));
    Some(Env {
        mgr,
        fx,
        id: info.id,
        tab,
    })
}

impl Env {
    fn site(&self) -> Arc<ChatGpt> {
        Arc::new(ChatGpt::for_test_origin(&self.fx.origin))
    }

    fn options(&self) -> DriverOptions {
        DriverOptions {
            surface_timeout: Duration::from_secs(6),
            submit_timeout: Duration::from_secs(2),
            completion_proof_timeout: Duration::from_secs(2),
            stable_final_for: Duration::from_millis(300),
            poll_interval: Duration::from_millis(50),
            mention_menu_wait: Duration::from_millis(250),
            turn_timeout: Duration::from_secs(30),
            ..DriverOptions::default()
        }
    }

    async fn restart(&self) -> Arc<Driver> {
        self.reset().await;
        self.driver()
    }

    fn driver(&self) -> Arc<Driver> {
        Arc::new(Driver::new(self.tab.clone(), self.site(), self.options()).unwrap())
    }

    /// Leaves the fixture page so the next navigation to it is a real load (a same-URL navigation can be read as
    /// "already loaded" before the new document commits; production tabs always start from a blank page).
    async fn reset(&self) {
        self.tab
            .navigate(&format!("{}/blank", self.fx.origin))
            .await
            .unwrap();
    }

    async fn done(self) {
        self.mgr.shutdown().await;
    }
}

fn request() -> TurnRequest {
    TurnRequest {
        bootstrap: format!("Bootstrap line with {TOKEN}\nsecond line"),
        prompt: "Do the delegated task.\n\nWith two paragraphs.".to_owned(),
        workspace_id: "ws1:test".to_owned(),
        connector_name: "CodeMCP".to_owned(),
        connector_app_id: Some("app://asdk_app_test".to_owned()),
        require_connector: true,
        ..TurnRequest::default()
    }
}

fn code(r: Result<impl std::fmt::Debug, DriverError>) -> ErrorCode {
    r.expect_err("expected a driver error").code
}

#[tokio::test(flavor = "multi_thread")]
async fn normal_turn_with_tool_then_follow_up() {
    let Some(e) = env("normal").await else { return };
    e.fx.set(json!({"tool": true}));
    let phases = Arc::new(Mutex::new(Vec::new()));
    let p = phases.clone();
    let mut o = e.options();
    o.on_phase = Some(Arc::new(move |ph| p.lock().unwrap().push(ph)));
    let d = Driver::new(e.tab.clone(), e.site(), o).unwrap();
    assert_eq!(d.state(), TurnState::Preparing);
    let r = d.start(request()).await.expect("turn");
    assert_eq!(r.state, TurnState::Final);
    assert!(r.text.starts_with("mock answer"), "{}", r.text);
    assert!(r.tool_observed);
    assert_eq!(r.connector, "CodeMCP");
    assert_eq!(d.state(), TurnState::Final);
    let seen = phases.lock().unwrap().clone();
    assert_eq!(
        seen,
        vec![
            Phase::SurfaceReady,
            Phase::ConnectorVerified,
            Phase::Submitted,
            Phase::Generating,
            Phase::ToolActive,
            Phase::FinalObserved
        ]
    );
    let sends = e.fx.sends();
    assert_eq!(sends.len(), 1);
    let text = sends[0]["text"].as_str().unwrap();
    assert_eq!(text.matches(TOKEN).count(), 1, "{text}");
    assert!(text.starts_with("CodeMCP "), "{text}");
    assert!(
        !text.contains('@'),
        "the chip shows the display name without @: {text}"
    );
    assert!(text.contains("With two paragraphs."));
    assert_eq!(sends[0]["chips"], 1, "exactly one connector mention chip");

    let r2 = d.follow_up("And one more thing").await.expect("follow-up");
    assert_eq!(r2.state, TurnState::Final);
    assert!(r2.text.ends_with("#4"), "{}", r2.text);
    let sends = e.fx.sends();
    assert_eq!(sends.len(), 2);
    assert!(
        sends[1]["text"]
            .as_str()
            .unwrap()
            .contains("And one more thing")
    );
    assert_eq!(sends[1]["chips"], 1);
    e.done().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn missing_connector_blocks_the_send() {
    let Some(e) = env("noconn").await else { return };
    e.fx.set(json!({"connected": false}));
    let err = e.restart().await.start(request()).await.unwrap_err();
    assert_eq!(err.code, ErrorCode::ConnectorMismatch);
    assert!(err.to_string().contains("Settings > Connectors"), "{err}");
    assert_eq!((e.fx.sends().len(), e.fx.clicks()), (0, 0));
    assert_eq!(
        e.fx.unsafe_enters(),
        0,
        "Enter must not be pressed without a menu entry"
    );
    for flag in ["double_chip", "chip_dropped"] {
        e.fx.set(json!({ flag: true }));
        assert_eq!(
            code(e.restart().await.start(request()).await),
            ErrorCode::ConnectorMismatch,
            "{flag}"
        );
        assert_eq!((e.fx.clicks(), e.fx.sends().len()), (0, 0), "{flag}");
    }
    // A highlighted entry that is not the configured connector never gets Enter; neither does a wrong app id.
    e.fx.set(json!({"wrong_first": true}));
    let before = e.fx.menu_enters();
    assert_eq!(
        code(e.restart().await.start(request()).await),
        ErrorCode::ConnectorMismatch
    );
    assert_eq!(
        e.fx.menu_enters(),
        before,
        "Enter must not choose a wrong highlighted entry"
    );
    e.fx.set(json!({}));
    let mut wrong_id = request();
    wrong_id.connector_app_id = Some("app://asdk_app_other".to_owned());
    let before = e.fx.menu_enters();
    e.reset().await;
    assert_eq!(
        code(e.driver().start(wrong_id).await),
        ErrorCode::ConnectorMismatch
    );
    assert_eq!(
        e.fx.menu_enters(),
        before,
        "Enter must not choose an entry with another app id"
    );
    assert_eq!((e.fx.clicks(), e.fx.sends().len()), (0, 0));
    // The composer is left empty after a refusal.
    let left = e
        .tab
        .evaluate("document.getElementById('prompt-textarea').textContent")
        .await
        .unwrap();
    assert_eq!(left, json!(""));
    e.done().await;
}

/// A tab that types the old way: script-synthesised insertion and no real key press. The live site does not create
/// the connector chip that way, so the driver must refuse and send nothing.
struct LegacyTab(Arc<SessionTab>);

impl Tab for LegacyTab {
    fn navigate<'a>(&'a self, url: &'a str) -> BoxFut<'a, Result<(), TabError>> {
        self.0.navigate(url)
    }
    fn evaluate<'a>(
        &'a self,
        expression: &'a str,
    ) -> BoxFut<'a, Result<serde_json::Value, TabError>> {
        self.0.evaluate(expression)
    }
    fn insert_text<'a>(&'a self, text: &'a str) -> BoxFut<'a, Result<(), TabError>> {
        Box::pin(async move {
            let js = format!(
                "document.execCommand('insertText', false, {})",
                serde_json::to_string(text).unwrap()
            );
            self.0.evaluate(&js).await.map(|_| ())
        })
    }
    fn press_key(&self, _key: Key) -> BoxFut<'_, Result<(), TabError>> {
        Box::pin(async { Ok(()) })
    }
    fn closed(&self) -> bool {
        self.0.closed()
    }
    fn wait_closed(&self) -> BoxFut<'_, ()> {
        self.0.wait_closed()
    }
    fn close(&self) -> BoxFut<'_, ()> {
        self.0.close()
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn plain_text_insertion_never_counts_as_a_connector() {
    let Some(e) = env("legacy").await else { return };
    let mut o = e.options();
    o.require_menu_probe = false;
    let d = Driver::new(Arc::new(LegacyTab(e.tab.clone())), e.site(), o).unwrap();
    assert_eq!(code(d.start(request()).await), ErrorCode::ConnectorMismatch);
    assert_eq!((e.fx.clicks(), e.fx.sends().len()), (0, 0));
    e.done().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn authentication_failures_are_specific() {
    let Some(e) = env("auth").await else { return };
    e.fx.set(json!({"auth": false}));
    let err = e.restart().await.start(request()).await.unwrap_err();
    assert_eq!(err.code, ErrorCode::Authentication);
    assert!(err.to_string().contains("sign in"), "{err}");
    e.fx.set(json!({"alert": "expired"}));
    assert_eq!(
        code(e.restart().await.start(request()).await),
        ErrorCode::Authentication
    );
    assert_eq!(e.fx.clicks(), 0);
    e.done().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn rate_limit_challenge_and_dirty_surfaces() {
    let Some(e) = env("surface").await else {
        return;
    };
    e.fx.set(json!({"alert": "rate"}));
    assert_eq!(
        code(e.restart().await.start(request()).await),
        ErrorCode::RateLimited
    );
    e.fx.set(json!({"challenge": true}));
    let err = e.restart().await.start(request()).await.unwrap_err();
    assert_eq!(err.code, ErrorCode::Challenge);
    e.fx.set(json!({"preexisting": true}));
    assert_eq!(
        code(e.restart().await.start(request()).await),
        ErrorCode::UiContract
    );
    let mut o = e.options();
    o.surface_timeout = Duration::from_secs(2);
    e.fx.set(json!({"two_composers": true}));
    e.reset().await;
    let d = Driver::new(e.tab.clone(), e.site(), o).unwrap();
    assert_eq!(code(d.start(request()).await), ErrorCode::UiContract);
    assert_eq!(e.fx.clicks(), 0);
    e.done().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn onboarding_dialog_is_dismissed() {
    let Some(e) = env("onboard").await else {
        return;
    };
    e.fx.set(json!({"onboarding": true}));
    let r = e.restart().await.start(request()).await.expect("turn");
    assert_eq!(r.state, TurnState::Final);
    assert_eq!(e.fx.sends().len(), 1);
    e.done().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn ignored_send_is_ambiguous_and_never_resent() {
    let Some(e) = env("ambiguous").await else {
        return;
    };
    e.fx.set(json!({"ignore_send": true}));
    let err = e.restart().await.start(request()).await.unwrap_err();
    assert_eq!(err.code, ErrorCode::SubmissionAmbiguous);
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!(e.fx.clicks(), 1, "Send must be clicked exactly once");
    assert_eq!(e.fx.sends().len(), 0);
    e.done().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn completion_and_upstream_failures() {
    let Some(e) = env("completion").await else {
        return;
    };
    e.fx.set(json!({"no_completion": true}));
    let mut o = e.options();
    o.completion_proof_timeout = Duration::from_secs(1);
    let d = Driver::new(e.tab.clone(), e.site(), o).unwrap();
    assert_eq!(
        code(d.start(request()).await),
        ErrorCode::CompletionAmbiguous
    );
    e.done().await;

    let Some(e) = env("upstream").await else {
        return;
    };
    e.fx.set(json!({"upstream_error": true}));
    assert_eq!(
        code(e.restart().await.start(request()).await),
        ErrorCode::Upstream
    );
    e.done().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn cancel_mid_generation_stops_and_closes_the_tab() {
    let Some(e) = env("cancel").await else { return };
    e.fx.set(json!({"forever": true}));
    let d = e.driver();
    let run = {
        let d = d.clone();
        tokio::spawn(async move { d.start(request()).await })
    };
    for _ in 0..400 {
        if e.fx.sends().len() == 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    if e.fx.sends().len() != 1 {
        d.cancel().await;
        panic!("not generating before cancel: {:?}", run.await.unwrap());
    }
    d.cancel().await;
    let err = run.await.unwrap().unwrap_err();
    assert_eq!(err.code, ErrorCode::Cancelled);
    assert_eq!(d.state(), TurnState::Cancelled);
    assert_eq!(e.fx.stops(), 1, "generation was stopped");
    assert!(e.tab.closed());
    assert_eq!(e.mgr.count(), 0);
    assert!(!e.mgr.is_alive(&e.id));
    assert_eq!(e.fx.sends().len(), 1);
    e.done().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn preflight_never_sends() {
    let Some(e) = env("preflight").await else {
        return;
    };
    let opts = || PreflightOptions {
        surface_timeout: Duration::from_secs(4),
        poll_interval: Duration::from_millis(50),
        connector_app_id: Some("app://asdk_app_test".to_owned()),
        mention_menu_wait: Duration::from_millis(250),
        ..PreflightOptions::default()
    };
    e.reset().await;
    let r = preflight_with(e.tab.as_ref(), e.site().as_ref(), "CodeMCP", &opts()).await;
    assert!(r.authenticated && r.surface_ok && r.composer_ok, "{r:?}");
    assert_eq!(r.connector, ConnectorStatus::Verified, "{r:?}");
    // The owner may type the app id with or without the `app://` prefix.
    e.reset().await;
    let mut bare = opts();
    bare.connector_app_id = Some("asdk_app_test".to_owned());
    let r2 = preflight_with(e.tab.as_ref(), e.site().as_ref(), "CodeMCP", &bare).await;
    assert_eq!(r2.connector, ConnectorStatus::Verified, "{r2:?}");
    assert_eq!(r.account.as_ref().unwrap().email, "test@example.com");
    let attrs = &r.mention_attrs[0];
    assert!(
        attrs
            .attributes
            .iter()
            .any(|a| a == "app-mention-display-name")
    );
    assert!(
        attrs.matched_on.iter().any(|a| a == "app-mention-path"),
        "{attrs:?}"
    );
    // the composer was cleared again
    let left = e
        .tab
        .evaluate("document.getElementById('prompt-textarea').textContent")
        .await
        .unwrap();
    assert_eq!(left, json!(""));

    e.fx.set(json!({"connected": false}));
    e.reset().await;
    let r = preflight_with(e.tab.as_ref(), e.site().as_ref(), "CodeMCP", &opts()).await;
    assert_eq!(r.connector, ConnectorStatus::NotFound, "{r:?}");
    assert!(r.authenticated);
    assert_eq!(e.fx.unsafe_enters(), 0);

    e.fx.set(json!({"wrong_first": true}));
    e.reset().await;
    let before = e.fx.menu_enters();
    let r = preflight_with(e.tab.as_ref(), e.site().as_ref(), "CodeMCP", &opts()).await;
    assert_eq!(r.connector, ConnectorStatus::NotFound, "{r:?}");
    assert_eq!(
        e.fx.menu_enters(),
        before,
        "Enter must not choose a wrong highlighted entry"
    );

    e.fx.set(json!({"auth": false}));
    e.reset().await;
    let r = preflight_with(e.tab.as_ref(), e.site().as_ref(), "CodeMCP", &opts()).await;
    assert!(!r.authenticated && r.account.is_none(), "{r:?}");
    assert_eq!(r.connector, ConnectorStatus::Unknown);

    e.fx.set(json!({"challenge": true}));
    e.reset().await;
    let r = preflight_with(e.tab.as_ref(), e.site().as_ref(), "CodeMCP", &opts()).await;
    assert!(r.challenge);
    assert_eq!(r.connector, ConnectorStatus::Unknown);

    assert_eq!(
        (e.fx.clicks(), e.fx.sends().len()),
        (0, 0),
        "preflight must never press Send"
    );
    e.done().await;
}

#[test]
fn error_codes_carry_actionable_messages() {
    let site = ChatGpt::new();
    assert!(
        ErrorCode::Authentication
            .advice(&site)
            .contains("Backends page of the CodeMCP Control Center")
    );
    assert!(
        ErrorCode::ConnectorMismatch
            .advice(&site)
            .contains("Settings > Connectors")
    );
    assert_eq!(
        ErrorCode::SubmissionAmbiguous.as_str(),
        "submission_ambiguous"
    );
    let e = DriverError::actionable(&site, ErrorCode::Challenge, "Temporary Chat")
        .with_site(site.label());
    assert!(
        e.to_string().starts_with("ChatGPT Web Temporary Chat: "),
        "{e}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_floating_element_that_merely_starts_with_the_connector_name_never_gets_enter() {
    let Some(e) = env("genericpopup").await else {
        return;
    };
    e.fx.set(json!({"generic_popup": true}));
    let before = e.fx.menu_enters();
    assert_eq!(
        code(e.restart().await.start(request()).await),
        ErrorCode::ConnectorMismatch
    );
    assert_eq!(
        e.fx.menu_enters(),
        before,
        "Enter needs a verified highlighted [data-mention-section-id] entry"
    );
    assert_eq!(e.fx.unsafe_enters(), 0);
    assert_eq!((e.fx.clicks(), e.fx.sends().len()), (0, 0));
}

#[test]
fn the_turn_request_debug_output_never_contains_the_bootstrap() {
    let r = TurnRequest {
        bootstrap: "claim token SECRET-CLAIM-1234".to_owned(),
        prompt: "task".to_owned(),
        ..TurnRequest::default()
    };
    let shown = format!("{r:?}");
    assert!(!shown.contains("SECRET-CLAIM-1234"), "{shown}");
    assert!(shown.contains("task"));
}
