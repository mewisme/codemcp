//! Managed ChatGPT Web agents end to end with the REAL driver and a REAL headless browser against a local fixture page
//! (a labelled test double imitating the ChatGPT DOM contract). The gateway, MCP dispatcher, HubBackend, manager,
//! runtime and driver are the production code; the scripted "model" reads the message the driver typed into the page
//! and makes real MCP calls through a second ingress. On Camoufox (provider profile) when CODEMCP_CAMOUFOX_EXE is set, else on the machine's Chrome/Edge; SKIPPED (and passing) when neither exists.
#![allow(missing_docs, clippy::await_holding_lock)]

mod common;
mod managed_support;

#[path = "../../web-agent/tests/support/chatgpt_fixture.rs"]
mod fixture;

use codemcp_web_agent::DriverOptions;
use fixture::Fixture;
use managed_support::*;
use serde_json::json;
use std::time::Duration;

async fn flow(
    name: &'static str,
    script: serde_json::Value,
    extra: serde_json::Value,
) -> Option<(Harness, Fixture, Mcp)> {
    // Camoufox when CODEMCP_CAMOUFOX_EXE names it (the provider profile path), else the machine's Chrome/Edge.
    let camoufox = std::env::var("CODEMCP_CAMOUFOX_EXE").ok();
    if camoufox.is_none() && codemcp_browser::detect_executable(None).is_none() {
        println!(
            "SKIPPED: no Camoufox (CODEMCP_CAMOUFOX_EXE) and no Chrome/Edge/Chromium installed"
        );
        return None;
    }
    let fx = Fixture::start();
    let mut script = script;
    script["connector"] = json!("PC");
    fx.set(script);
    let mut opts = DriverOptions::default();
    // Windows CI browser startup can exceed the default 20-second claim window.
    let mut policy = fast_policy();
    policy.claim_deadline = Duration::from_secs(90);
    policy.absolute_ceiling = Duration::from_secs(180);
    opts.surface_timeout = Duration::from_secs(8);
    opts.submit_timeout = Duration::from_secs(3);
    let seams = codemcp_gateway::managed::Seams {
        chatgpt: codemcp_gateway::managed::backends::web::Seams {
            driver_origin: Some(fx.origin.clone()),
            driver_options: Some(opts),
            ..Default::default()
        },
        policy: Some(policy),
        ..Default::default()
    };
    let mut configure =
        json!({"adapter": if camoufox.is_some() { "camoufox" } else { "installed" }});
    if let (Some(c), Some(e)) = (configure.as_object_mut(), extra.as_object()) {
        c.extend(e.clone());
    }
    let mut o = Opts::new(name, seams);
    o.configure = configure;
    let h = harness(o).await;
    if let Some(exe) = camoufox {
        let r = h
            .win
            .request(
                "browser.configure",
                json!({"backend": "camoufox", "camoufoxExecutable": exe, "headless": true, "allowPrivateNetwork": true}),
            )
            .await;
        assert!(r.error.is_none(), "{:?}", r.error);
    }
    let parent = h.local_mcp().init().await;
    Some((h, fx, parent))
}

/// The text of the n-th message the page received. The wait is bound by the agent, not by a clock chosen for an idle machine:
/// browser start-up alone can take tens of seconds on a loaded one. It ends when the message arrives, when the agent reaches
/// a final state without having sent it (reported with that state), or at the runtime's own ceiling for an attempt.
async fn typed(h: &Harness, fx: &Fixture, id: &str, n: usize) -> String {
    let ceiling = std::time::Instant::now() + Duration::from_secs(170);
    let mut next_check = std::time::Instant::now();
    loop {
        let s = fx.sends();
        if s.len() >= n {
            return s[n - 1]["text"].as_str().unwrap_or("").to_owned();
        }
        if std::time::Instant::now() >= next_check {
            let v = h.managed_get(id).await;
            let state = v["state"].as_str().unwrap_or("");
            let finished = [
                "completed",
                "partial",
                "blocked",
                "cancelled",
                "failed",
                "interrupted",
            ];
            assert!(
                !finished.contains(&state) || fx.sends().len() >= n,
                "the agent reached '{state}' without the page receiving message {n}: {v}"
            );
            next_check = std::time::Instant::now() + Duration::from_millis(500);
        }
        assert!(
            std::time::Instant::now() < ceiling,
            "the page never received message {n} within the runtime's own ceiling"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_real_driver_runs_a_managed_agent_end_to_end_and_the_tab_is_released() {
    let Some((h, fx, parent)) = flow("mf-happy", json!({"gen_ms": 6000}), json!({})).await else {
        return;
    };
    let (r, id) = spawn_agent(&parent, "Summarise the module", json!({"scopes": ["read"]})).await;
    // A hang is reported with what the gateway was doing, not left as a silent timeout of the whole run.
    let watched = (h.running.hub.clone(), id.clone());
    let watchdog = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(280)).await;
        eprintln!(
            "WATCHDOG: sessions={:?}",
            watched
                .0
                .browser
                .summaries()
                .iter()
                .map(|x| (x.id.clone(), x.status, x.tab_ids.clone()))
                .collect::<Vec<_>>()
        );
        eprintln!("WATCHDOG: agent={}", watched.1);
        std::process::exit(3);
    });
    assert!(!is_error(&r), "{}", text(&r));
    // The Temporary Chat received exactly one message: connector chip, bootstrap, task.
    let message = typed(&h, &fx, &id, 1).await;

    assert_eq!(fx.sends().len(), 1);
    assert_eq!(
        fx.sends()[0]["chips"],
        1,
        "the connector mention was retained"
    );
    let (bid, token) = read_bootstrap(&message);
    assert_eq!(bid, id);
    assert!(message.contains("Summarise the module"));
    assert_eq!(h.running.hub.browser.count(), 1, "one tab for the attempt");

    let child = h
        .ingress_as("tunnel:child", "openai-tunnel")
        .await
        .init()
        .await;
    let c = child
        .call("agent_claim", json!({"agentId": id, "claimToken": token}))
        .await;
    assert!(!is_error(&c), "{}", text(&c));
    assert!(!is_error(&child.call("workspace_info", json!({})).await));
    assert!(!is_error(
        &child.call("read_file", json!({"path": "src/lib.rs"})).await
    ));
    let read = h
        .log
        .exec
        .lock()
        .unwrap()
        .iter()
        .find(|p| p["tool"] == "read_file")
        .cloned()
        .unwrap();
    assert_eq!(read["agentId"], id.as_str());
    // The first attempt may have been retried before it sent anything (a browser that was slow to start); the call is bound to
    // whichever attempt sent the message the model read.
    let current = h.managed_get(&id).await["attemptGeneration"].clone();
    assert_eq!(read["attemptGeneration"], current);
    assert!(current.as_i64().is_some_and(|g| g >= 1));
    assert!(!is_error(
        &child
            .call("agent_reasoning", json!({"text": "reading"}))
            .await
    ));
    assert!(!is_error(
        &child
            .call("agent_checkpoint", json!({"text": "read lib.rs"}))
            .await
    ));
    let body = "# Done\nthe full report ".repeat(200);
    let r = child
        .call(
            "agent_complete",
            json!({"status": "completed", "summary": "ok", "resultMarkdown": body}),
        )
        .await;
    assert!(!is_error(&r), "{}", text(&r));

    // The parent gets the child-attested report in full; the page's own words are not the result.
    let w = parent
        .call("agent_wait", json!({"agentId": id, "timeoutMs": 20000}))
        .await;
    assert_eq!(structured(&w)["resultMarkdown"], body);
    assert_eq!(structured(&w)["provenance"], "child-attested");
    let v = h.wait_state(&id, &["idle"]).await;
    assert_eq!(
        v["claimedVia"]["via"].as_str().unwrap().split(',').next(),
        Some("openai-tunnel")
    );
    assert_eq!(fx.sends().len(), 1, "never resent");

    // Releasing the agent closes its tab and only its tab.
    let r = parent.call("agent_cancel", json!({"agentId": id})).await;
    assert_eq!(structured(&r)["attemptExited"], true, "{}", text(&r));
    until(|| h.running.hub.browser.count() == 0, "the tab is released").await;
    watchdog.abort();
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn nothing_is_sent_without_a_sign_in_or_the_connector() {
    for (name, script, config, needle) in [
        (
            "mf-signin",
            json!({"auth": false}),
            json!({}),
            "not signed in",
        ),
        (
            "mf-noconn",
            json!({"connected": false}),
            json!({}),
            "connector \"PC\" was not found",
        ),
        (
            "mf-wrongname",
            json!({}),
            json!({"connectorName": "Elsewhere"}),
            "connector \"Elsewhere\" was not found",
        ),
    ] {
        let Some((h, fx, parent)) = flow(name, script, config).await else {
            return;
        };
        let (r, _) = spawn_agent(&parent, "never sent", json!({})).await;
        assert!(is_error(&r), "{name}");
        assert!(text(&r).contains(needle), "{name}: {}", text(&r));
        assert!(fx.sends().is_empty(), "{name}: nothing was typed or sent");
        assert_eq!(fx.clicks(), 0);
        until(
            || h.running.hub.browser.count() == 0,
            "the preflight tab is closed",
        )
        .await;
        h.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_ambiguous_send_is_never_resent_and_a_page_answer_alone_completes_nothing() {
    let Some((h, fx, parent)) = flow("mf-ambiguous", json!({"ignore_send": true}), json!({})).await
    else {
        return;
    };
    let (_, id) = spawn_agent(&parent, "does not send", json!({})).await;
    let v = h.wait_state(&id, &["failed"]).await;
    assert_eq!(v["statusReason"], "submission_ambiguous");
    assert_eq!(fx.clicks(), 1, "Send was activated once and never again");
    until(|| h.running.hub.browser.count() == 0, "the tab is released").await;
    h.shutdown().await;

    let Some((h, fx, parent)) = flow(
        "mf-nocomp",
        json!({"gen_ms": 300, "answer": "All done, trust me"}),
        json!({}),
    )
    .await
    else {
        return;
    };
    let (_, id) = spawn_agent(&parent, "answers but never completes", json!({})).await;
    let v = h.wait_state(&id, &["failed"]).await;
    assert_eq!(v["result"], serde_json::Value::Null);
    assert_eq!(v["lastVisibleReply"]["untrusted"], true);
    assert!(
        v["lastVisibleReply"]["text"]
            .as_str()
            .unwrap()
            .contains("trust me")
    );
    assert_eq!(
        fx.sends().len(),
        2,
        "retried once in a NEW Temporary Chat, then failed"
    );
    let second = typed(&h, &fx, &id, 2).await;
    assert!(second.contains("unknown"), "recovery text: {second}");
    until(
        || h.running.hub.browser.count() == 0,
        "every tab is released",
    )
    .await;
    h.shutdown().await;
}
