//! The Claude Web adapter + driver against a controlled fixture site (a TEST DOUBLE built from a read-only inspection
//! of claude.ai) in the machine's own headless Chrome/Edge. When no browser is installed the tests print SKIPPED and
//! pass. The fixture's turn markup is an UNVERIFIED guess (see `src/sites/claude/selectors.rs`).
#![allow(missing_docs)]

#[path = "support/backend.rs"]
mod backend;
#[path = "support/site_fixture.rs"]
mod site_fixture;
#[path = "support/web_env.rs"]
mod web_env;

use codemcp_web_agent::sites::claude::Claude;
use codemcp_web_agent::{
    ConnectorStatus, DriverError, ErrorCode, Phase, PreflightOptions, SiteAdapter, Tab, TurnState,
    preflight_with,
};
use serde_json::json;
use site_fixture::Site;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use web_env::{Env, TOKEN, code, request};

const SITE: Site = Site {
    page: include_str!("fixtures/claude_mock.html"),
    page_paths: &["/new"],
    auth: Some(("/api/organizations", r#"[{"uuid":"org-1"}]"#)),
};

fn make(origin: &str) -> Arc<dyn SiteAdapter> {
    Arc::new(Claude::for_test_origin(origin))
}

async fn env(tag: &str) -> Option<Env> {
    web_env::env(&format!("claude-{tag}"), SITE, make).await
}

#[tokio::test(flavor = "multi_thread")]
async fn normal_turn_with_tool_then_follow_up_without_toggling_anything() {
    let Some(e) = env("normal").await else { return };
    e.fx.set(json!({"tool": true}));
    let phases = Arc::new(Mutex::new(Vec::new()));
    let p = phases.clone();
    let mut o = e.options();
    o.on_phase = Some(Arc::new(move |ph| p.lock().unwrap().push(ph)));
    let d = codemcp_web_agent::Driver::new(e.tab.clone(), e.site(), o).unwrap();
    let r = d.start(request()).await.expect("turn");
    assert_eq!(r.state, TurnState::Final);
    assert!(r.text.starts_with("mock answer"), "{}", r.text);
    assert!(r.tool_observed);
    assert_eq!(r.connector, "CodeMCP");
    assert_eq!(
        phases.lock().unwrap().clone(),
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
    assert_eq!(sends.len(), 1, "exactly one send");
    let text = sends[0]["text"].as_str().unwrap();
    assert_eq!(text.matches(TOKEN).count(), 1, "{text}");
    assert!(text.contains("With two paragraphs."));
    assert_eq!(
        e.fx.row_clicks(),
        0,
        "a connector row or toggle was clicked"
    );
    assert_eq!(e.fx.approval_clicks(), 0);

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
    assert_eq!(e.fx.row_clicks(), 0);
    e.done().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_connector_that_is_not_switched_on_is_refused_and_never_enabled() {
    let Some(e) = env("disabled").await else {
        return;
    };
    // Not enabled, enabled-state unreadable, needs attention, absent, duplicated: nothing may be sent or toggled.
    for (flag, v) in [
        ("enabled", json!(false)),
        ("state_unknown", json!(true)),
        ("attention", json!(true)),
        ("connected", json!(false)),
        ("duplicate", json!(true)),
    ] {
        e.fx.set(json!({ flag: v }));
        let err = e.restart().await.start(request()).await.unwrap_err();
        assert_eq!(err.code, ErrorCode::ConnectorMismatch, "{flag}: {err}");
        assert!(err.to_string().contains("Settings > Connectors"), "{err}");
        assert_eq!((e.fx.clicks(), e.fx.sends().len()), (0, 0), "{flag}");
        assert_eq!(
            e.fx.row_clicks(),
            0,
            "{flag}: the adapter must never enable the connector"
        );
    }
    let left = e
        .tab
        .evaluate("document.getElementById('chat-input').textContent")
        .await
        .unwrap();
    assert_eq!(left, json!(""));
    e.done().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_row_whose_state_is_only_the_check_glyph_reads_as_on() {
    let Some(e) = env("glyph").await else { return };
    let opts = PreflightOptions {
        surface_timeout: Duration::from_secs(4),
        poll_interval: Duration::from_millis(50),
        ..PreflightOptions::default()
    };
    e.fx.set(json!({"glyph_state": true}));
    e.reset().await;
    let r = preflight_with(e.tab.as_ref(), e.site().as_ref(), "CodeMCP", &opts).await;
    assert_eq!(r.connector, ConnectorStatus::Verified, "{r:?}");
    e.fx.set(json!({"glyph_state": true, "enabled": false}));
    e.reset().await;
    let r = preflight_with(e.tab.as_ref(), e.site().as_ref(), "CodeMCP", &opts).await;
    assert_ne!(r.connector, ConnectorStatus::Verified, "{r:?}");
    assert_eq!(e.fx.row_clicks(), 0);
    e.done().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_visible_permission_prompt_is_detected_and_never_clicked() {
    let Some(e) = env("approval").await else {
        return;
    };
    e.fx.set(json!({"approval": true}));
    let phases = Arc::new(Mutex::new(Vec::new()));
    let p = phases.clone();
    let mut o = e.options();
    o.on_phase = Some(Arc::new(move |ph| p.lock().unwrap().push(ph)));
    let d = Arc::new(codemcp_web_agent::Driver::new(e.tab.clone(), e.site(), o).unwrap());
    let run = {
        let d = d.clone();
        tokio::spawn(async move { d.start(request()).await })
    };
    let mut seen = false;
    for _ in 0..200 {
        if phases
            .lock()
            .unwrap()
            .contains(&Phase::ProviderApprovalPending)
        {
            seen = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(
        seen,
        "approval prompt not detected: {:?}",
        phases.lock().unwrap()
    );
    // Give the driver time to (wrongly) click: it must not.
    tokio::time::sleep(Duration::from_millis(700)).await;
    assert_eq!(
        e.fx.approval_clicks(),
        0,
        "the driver clicked a permission prompt"
    );
    // The person decides on the page; the turn then completes.
    e.tab
        .evaluate("document.dispatchEvent(new Event(\"mock-approve\"))")
        .await
        .unwrap();
    let r = run.await.unwrap().expect("turn after approval");
    assert_eq!(r.state, TurnState::Final);
    let seen = phases.lock().unwrap().clone();
    assert!(seen.contains(&Phase::ProviderApprovalCleared), "{seen:?}");
    assert_eq!(e.fx.approval_clicks(), 0);
    assert_eq!(e.fx.sends().len(), 1);
    e.done().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn authentication_challenge_and_surface_failures_are_specific() {
    let Some(e) = env("surface").await else {
        return;
    };
    e.fx.set(json!({"auth": false}));
    let err = e.restart().await.start(request()).await.unwrap_err();
    assert_eq!(err.code, ErrorCode::Authentication);
    assert!(err.to_string().contains("sign in"), "{err}");
    e.fx.set(json!({"alert": "expired"}));
    assert_eq!(
        code(e.restart().await.start(request()).await),
        ErrorCode::Authentication
    );
    e.fx.set(json!({"alert": "rate"}));
    assert_eq!(
        code(e.restart().await.start(request()).await),
        ErrorCode::RateLimited
    );
    // A challenge is reported, never solved.
    e.fx.set(json!({"challenge": true}));
    assert_eq!(
        code(e.restart().await.start(request()).await),
        ErrorCode::Challenge
    );
    // A chat that is not incognito, one with old turns and two composers are not a fresh surface.
    let mut o = e.options();
    o.surface_timeout = Duration::from_secs(2);
    for flag in [
        json!({"incognito": false}),
        json!({"preexisting": true}),
        json!({"two_composers": true}),
    ] {
        e.fx.set(flag.clone());
        e.reset().await;
        let d = codemcp_web_agent::Driver::new(e.tab.clone(), e.site(), o.clone()).unwrap();
        assert_eq!(
            code(d.start(request()).await),
            ErrorCode::UiContract,
            "{flag}"
        );
    }
    assert_eq!(
        (e.fx.clicks(), e.fx.sends().len(), e.fx.row_clicks()),
        (0, 0, 0)
    );
    e.done().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn ignored_send_is_ambiguous_and_never_resent() {
    let Some(e) = env("ambiguous").await else {
        return;
    };
    e.fx.set(json!({"ignore_send": true}));
    let err: DriverError = e.restart().await.start(request()).await.unwrap_err();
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
    let d = codemcp_web_agent::Driver::new(e.tab.clone(), e.site(), o).unwrap();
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
    assert_eq!(e.fx.sends().len(), 1);
    e.done().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn preflight_reads_state_reports_privacy_and_never_sends() {
    let Some(e) = env("preflight").await else {
        return;
    };
    let opts = || PreflightOptions {
        surface_timeout: Duration::from_secs(4),
        poll_interval: Duration::from_millis(50),
        ..PreflightOptions::default()
    };
    e.reset().await;
    let r = preflight_with(e.tab.as_ref(), e.site().as_ref(), "CodeMCP", &opts()).await;
    assert!(r.authenticated && r.surface_ok && r.composer_ok, "{r:?}");
    assert_eq!(r.connector, ConnectorStatus::Verified, "{r:?}");
    assert_eq!(r.privacy, "incognito");
    assert!(r.account.is_none(), "no account detail is read");
    let left = e
        .tab
        .evaluate("document.getElementById('chat-input').textContent")
        .await
        .unwrap();
    assert_eq!(left, json!(""));
    // The + menu is closed again.
    let open = e
        .tab
        .evaluate("document.querySelectorAll('[role=menu]').length")
        .await
        .unwrap();
    assert_eq!(open, json!(0));

    for (flag, want) in [
        (json!({"enabled": false}), ConnectorStatus::NotFound),
        (json!({"connected": false}), ConnectorStatus::NotFound),
        (json!({"duplicate": true}), ConnectorStatus::Ambiguous),
        (json!({"auth": false}), ConnectorStatus::Unknown),
        (json!({"challenge": true}), ConnectorStatus::Unknown),
    ] {
        e.fx.set(flag.clone());
        e.reset().await;
        let r = preflight_with(e.tab.as_ref(), e.site().as_ref(), "CodeMCP", &opts()).await;
        assert_eq!(r.connector, want, "{flag}: {r:?}");
        if flag.get("challenge").is_some() {
            assert!(r.challenge);
        }
    }
    e.fx.set(json!({"approval_visible": true}));
    assert_eq!(
        (e.fx.clicks(), e.fx.sends().len(), e.fx.row_clicks()),
        (0, 0, 0)
    );
    e.done().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_requested_effort_the_site_does_not_have_is_refused_before_anything_happens() {
    let Some(e) = env("effort").await else { return };
    let mut r = request();
    r.reasoning_effort = "turbo".to_owned();
    assert_eq!(
        code(e.restart().await.start(r).await),
        ErrorCode::EffortMismatch
    );
    assert_eq!((e.fx.clicks(), e.fx.sends().len()), (0, 0));
    e.done().await;
}

#[test]
fn identity_and_wording() {
    let site = Claude::new();
    assert_eq!(site.id(), "claude-web");
    assert_eq!(site.start_url(), "https://claude.ai/new?incognito");
    assert_eq!(site.route_prefix("CodeMCP"), "");
    assert!(site.connector_hint().contains("Always allow"));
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
}
