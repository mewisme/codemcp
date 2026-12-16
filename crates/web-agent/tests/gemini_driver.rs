//! The Gemini Web adapter + driver against a controlled fixture site (a TEST DOUBLE copied from the live signed-in
//! page; only the confirmation prompt for write actions is an UNVERIFIED guess, see `src/sites/gemini/selectors.rs`)
//! in the Camoufox (CODEMCP_CAMOUFOX_EXE). When it is not set the tests print SKIPPED and pass.
#![allow(missing_docs)]

#[path = "support/backend.rs"]
mod backend;
#[path = "support/site_fixture.rs"]
mod site_fixture;
#[path = "support/web_env.rs"]
mod web_env;

use codemcp_web_agent::sites::gemini::Gemini;
use codemcp_web_agent::{
    ConnectorStatus, Driver, ErrorCode, Phase, PreflightOptions, SiteAdapter, Tab, TurnState,
    preflight_with,
};
use serde_json::json;
use site_fixture::Site;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use web_env::{Env, TOKEN, code, request};

const SITE: Site = Site {
    page: include_str!("fixtures/gemini_mock.html"),
    page_paths: &["/app"],
    auth: None,
};

fn make(origin: &str) -> Arc<dyn SiteAdapter> {
    Arc::new(Gemini::for_test_origin(origin))
}

async fn env(tag: &str) -> Option<Env> {
    web_env::env(&format!("gemini-{tag}"), SITE, make).await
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
    // the live page renders the chip as the app's bare name (no `@`)
    assert!(text.starts_with("CodeMCP "), "{text}");
    assert_eq!(sends[0]["chips"], 1, "exactly one app mention");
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
async fn a_missing_or_wrong_app_blocks_the_send_and_never_presses_a_blind_enter() {
    let Some(e) = env("noapp").await else { return };
    e.fx.set(json!({"connected": false}));
    let err = e.restart().await.start(request()).await.unwrap_err();
    assert_eq!(err.code, ErrorCode::ConnectorMismatch);
    assert!(err.to_string().contains("custom app"), "{err}");
    assert_eq!((e.fx.sends().len(), e.fx.clicks()), (0, 0));
    assert_eq!(
        e.fx.unsafe_enters(),
        0,
        "Enter must not be pressed without a list entry"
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
    // Another app highlighted first, or a list-looking element with no listbox semantics: Enter is never pressed.
    for flag in ["wrong_first", "generic_popup"] {
        e.fx.set(json!({ flag: true }));
        let before = e.fx.menu_enters();
        assert_eq!(
            code(e.restart().await.start(request()).await),
            ErrorCode::ConnectorMismatch,
            "{flag}"
        );
        assert_eq!(
            e.fx.menu_enters(),
            before,
            "{flag}: Enter chose a wrong entry"
        );
        assert_eq!(e.fx.unsafe_enters(), 0, "{flag}");
    }
    let left = e
        .tab
        .evaluate("document.querySelector('.ql-editor').textContent")
        .await
        .unwrap();
    assert_eq!(left, json!(""));
    e.done().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_confirmation_prompt_is_detected_and_never_clicked() {
    let Some(e) = env("approval").await else {
        return;
    };
    e.fx.set(json!({"approval": true}));
    let phases = Arc::new(Mutex::new(Vec::new()));
    let p = phases.clone();
    let mut o = e.options();
    o.on_phase = Some(Arc::new(move |ph| p.lock().unwrap().push(ph)));
    let d = Arc::new(Driver::new(e.tab.clone(), e.site(), o).unwrap());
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
        "confirmation not detected: {:?}",
        phases.lock().unwrap()
    );
    tokio::time::sleep(Duration::from_millis(700)).await;
    assert_eq!(
        e.fx.approval_clicks(),
        0,
        "the driver clicked a confirmation"
    );
    e.tab
        .evaluate("document.dispatchEvent(new Event(\"mock-approve\"))")
        .await
        .unwrap();
    let r = run.await.unwrap().expect("turn after the person confirmed");
    assert_eq!(r.state, TurnState::Final);
    assert!(
        phases
            .lock()
            .unwrap()
            .contains(&Phase::ProviderApprovalCleared)
    );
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
    e.fx.set(json!({"challenge": true}));
    assert_eq!(
        code(e.restart().await.start(request()).await),
        ErrorCode::Challenge
    );
    let mut o = e.options();
    o.surface_timeout = Duration::from_secs(2);
    for flag in [json!({"preexisting": true}), json!({"two_composers": true})] {
        e.fx.set(flag.clone());
        e.reset().await;
        let d = Driver::new(e.tab.clone(), e.site(), o.clone()).unwrap();
        assert_eq!(
            code(d.start(request()).await),
            ErrorCode::UiContract,
            "{flag}"
        );
    }
    assert_eq!((e.fx.clicks(), e.fx.sends().len()), (0, 0));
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
    assert_eq!(run.await.unwrap().unwrap_err().code, ErrorCode::Cancelled);
    assert_eq!(d.state(), TurnState::Cancelled);
    assert_eq!(e.fx.stops(), 1, "generation was stopped");
    assert!(e.tab.closed());
    e.done().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn preflight_reports_history_and_never_sends() {
    let Some(e) = env("preflight").await else {
        return;
    };
    let opts = || PreflightOptions {
        surface_timeout: Duration::from_secs(4),
        poll_interval: Duration::from_millis(50),
        mention_menu_wait: Duration::from_millis(250),
        ..PreflightOptions::default()
    };
    e.reset().await;
    let r = preflight_with(e.tab.as_ref(), e.site().as_ref(), "CodeMCP", &opts()).await;
    assert!(r.authenticated && r.surface_ok && r.composer_ok, "{r:?}");
    assert_eq!(r.connector, ConnectorStatus::Verified, "{r:?}");
    assert_eq!(r.privacy, "history_unknown");
    assert!(r.account.is_none(), "no account detail is read");
    let left = e
        .tab
        .evaluate("document.querySelector('.ql-editor').textContent")
        .await
        .unwrap();
    assert_eq!(left, json!(""));

    e.fx.set(json!({"history_off": true}));
    e.reset().await;
    let r = preflight_with(e.tab.as_ref(), e.site().as_ref(), "CodeMCP", &opts()).await;
    assert_eq!(r.privacy, "history_off", "{r:?}");

    for (flag, want) in [
        (json!({"connected": false}), ConnectorStatus::NotFound),
        (json!({"wrong_first": true}), ConnectorStatus::NotFound),
        (json!({"auth": false}), ConnectorStatus::Unknown),
        (json!({"challenge": true}), ConnectorStatus::Unknown),
    ] {
        e.fx.set(flag.clone());
        e.reset().await;
        let before = e.fx.menu_enters();
        let r = preflight_with(e.tab.as_ref(), e.site().as_ref(), "CodeMCP", &opts()).await;
        assert_eq!(r.connector, want, "{flag}: {r:?}");
        if flag.get("wrong_first").is_some() {
            assert_eq!(e.fx.menu_enters(), before);
        }
    }
    assert_eq!(e.fx.unsafe_enters(), 0);
    assert_eq!((e.fx.clicks(), e.fx.sends().len()), (0, 0));
    e.done().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn the_model_and_thinking_level_are_selected_and_read_back() {
    let Some(e) = env("controls").await else {
        return;
    };
    let mut r = request();
    // a codename, a title or a slug all name the same row
    r.model = "neon".to_owned();
    r.reasoning_effort = "high".to_owned();
    let out = e.restart().await.start(r).await.expect("turn");
    assert_eq!(out.model, "neon");
    assert_eq!(out.effort, "high");
    let picked = e
        .tab
        .evaluate("document.documentElement.getAttribute('data-picker')")
        .await
        .unwrap();
    assert_eq!(
        picked.as_str().unwrap(),
        r#"{"model":"Thinking","level":"High"}"#
    );
    let label = e
        .tab
        .evaluate("document.getElementById('mode').getAttribute('aria-label')")
        .await
        .unwrap();
    assert!(
        label
            .as_str()
            .unwrap()
            .ends_with("Selected model: Thinking"),
        "{label}"
    );
    let sends_before = e.fx.sends().len();
    for model in ["Nonexistent", "pro-only"] {
        let mut r = request();
        r.model = model.to_owned();
        assert_eq!(
            code(e.restart().await.start(r).await),
            ErrorCode::ModelMismatch,
            "{model}"
        );
    }
    let mut r = request();
    r.reasoning_effort = "ultra".to_owned();
    assert_eq!(
        code(e.restart().await.start(r).await),
        ErrorCode::EffortMismatch
    );
    assert_eq!(
        e.fx.sends().len(),
        sends_before,
        "a refused control never sends"
    );
    e.done().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn preflight_reads_the_account_catalog_without_selecting_or_sending() {
    let Some(e) = env("catalog").await else {
        return;
    };
    let report = preflight_with(
        e.tab.as_ref(),
        e.site().as_ref(),
        "CodeMCP",
        &PreflightOptions::default(),
    )
    .await;
    let cat = report.catalog.expect("the picker was read");
    let ids: Vec<_> = cat.models.iter().map(|m| m.id.as_str()).collect();
    assert_eq!(ids, ["auto", "fast", "thinking", "pro-only"]);
    let thinking = cat.models.iter().find(|m| m.id == "thinking").unwrap();
    assert_eq!(thinking.aliases, ["neon"]);
    assert!(
        cat.models
            .iter()
            .find(|m| m.id == "pro-only")
            .unwrap()
            .locked
    );
    assert!(cat.models.iter().find(|m| m.id == "auto").unwrap().selected);
    let levels: Vec<_> = cat.efforts.iter().map(|x| x.id.as_str()).collect();
    assert_eq!(levels, ["low", "medium", "high"]);
    assert!(cat.efforts.iter().find(|x| x.id == "low").unwrap().selected);
    let picked = e
        .tab
        .evaluate("document.documentElement.getAttribute('data-picker')")
        .await
        .unwrap();
    assert_eq!(
        picked.as_str().unwrap(),
        r#"{"model":"Auto","level":"Low"}"#,
        "reading selects nothing"
    );
    assert_eq!(
        e.tab
            .evaluate("document.getElementById('mode').getAttribute('aria-expanded')")
            .await
            .unwrap(),
        "false"
    );
    assert_eq!((e.fx.clicks(), e.fx.sends().len()), (0, 0));
    e.done().await;
}

#[test]
fn tiers_come_from_the_codename_and_efforts_from_the_shared_ladder() {
    use codemcp_web_agent::{CatalogModel, effort_rank};
    let site = Gemini::new();
    let tier = |aliases: &[&str]| {
        site.model_tier(&CatalogModel {
            aliases: aliases.iter().map(|a| (*a).to_owned()).collect(),
            ..CatalogModel::default()
        })
    };
    assert_eq!(
        (
            tier(&["hydrogen"]),
            tier(&["neon"]),
            tier(&["carbon"]),
            tier(&[])
        ),
        (2, 3, 4, 0)
    );
    let ranks: Vec<u8> = [
        "low",
        "medium",
        "high",
        "extra-high",
        "max",
        "ultra",
        "nonsense",
    ]
    .map(effort_rank)
    .to_vec();
    assert_eq!(ranks, [2, 3, 4, 5, 6, 7, 0]);
}

#[test]
fn identity_and_wording() {
    let site = Gemini::new();
    assert_eq!(site.id(), "gemini-web");
    assert_eq!(site.start_url(), "https://gemini.google.com/app");
    assert_eq!(site.route_prefix("CodeMCP"), "@CodeMCP ");
    assert!(site.connector_hint().contains("chat history"));
    assert!(site.controls("", "").unwrap().script.is_none());
    assert_eq!(site.controls("neon", "high").unwrap().effort_label, "high");
    assert!(site.catalog_script().is_some());
}
