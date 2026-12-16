//! The Gemini Web backend beside ChatGPT Web: both are the same generic web backend with their own site profile.
//! Each is optional (off by default, enabling needs the terms acknowledgement), and Gemini's scope
//! ceiling is read-only because Google asks the person to confirm writes and the driver never clicks a confirmation.
//! Real gateway and real MCP pipeline; the ChatGPT driver is the scripted test double of the other managed tests.
#![allow(missing_docs, clippy::await_holding_lock)]

mod common;
mod managed_support;

use managed_support::*;
use serde_json::{Value, json};

async fn backend(h: &Harness, id: &str) -> Value {
    let s = h.ipc("managed.status", json!({})).await;
    s["backends"]
        .as_array()
        .unwrap()
        .iter()
        .find(|b| b["id"] == id)
        .unwrap_or_else(|| panic!("backend {id} is not registered: {s}"))
        .clone()
}

fn gate_texts(b: &Value) -> String {
    b["readiness"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|i| i["detail"].as_str())
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn gemini_registers_after_chatgpt_off_by_default_with_its_terms() {
    let h = harness(Opts::new(
        "ws-register",
        ScriptedSeam::new().seams(fast_policy()),
    ))
    .await;
    let s = h.ipc("managed.status", json!({})).await;
    let ids: Vec<&str> = s["backends"]
        .as_array()
        .unwrap()
        .iter()
        .map(|b| b["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["chatgpt-web", "gemini-web", "model-api"]);
    {
        let (id, family, ceiling) = ("gemini-web", "gemini", json!(["read"]));
        let b = backend(&h, id).await;
        assert_eq!(
            (b["family"].as_str(), b["kind"].as_str()),
            (Some(family), Some("web"))
        );
        assert_eq!(b["enabled"], false, "{id} must be off by default");
        assert_eq!(
            b["terms"],
            json!({"grade": "prohibited", "needsAcknowledge": true}),
            "{id}"
        );
        assert_eq!(b["scopeCeiling"], ceiling, "{id}");
        assert_eq!(b["config"]["connectorName"], "CodeMCP", "{id}");
        assert!(b["config"]["termsAcknowledgedMs"].is_null(), "{id}");
    }
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn enabling_needs_the_acknowledgement_and_shows_the_terms_line() {
    let h = harness(Opts::new(
        "ws-ack",
        ScriptedSeam::new().seams(fast_policy()),
    ))
    .await;
    {
        let (id, host, owner) = ("gemini-web", "gemini.google.com", "Google");
        let r = h
            .win
            .request(
                "managed.configure",
                json!({"backend": id, "patch": {"enabled": true}}),
            )
            .await;
        let err = r
            .error
            .unwrap_or_else(|| panic!("{id} enabled without acknowledgement"));
        let msg = err.message.to_string();
        assert!(msg.contains("acknowledgeTerms"), "{msg}");
        assert!(
            msg.contains(&format!(
                "automate {host}, which {owner}'s terms do not permit"
            )),
            "{msg}"
        );
        assert_eq!(backend(&h, id).await["enabled"], false, "{id} stayed off");
        assert!(
            gate_texts(&backend(&h, id).await).contains("off"),
            "{}",
            backend(&h, id).await
        );

        let r = h
            .win
            .request(
                "managed.configure",
                json!({"backend": id, "patch": {"enabled": true, "acknowledgeTerms": true}}),
            )
            .await;
        assert!(r.error.is_none(), "{:?}", r.error);
        let b = backend(&h, id).await;
        assert_eq!(b["enabled"], true, "{id}");
        assert!(b["config"]["termsAcknowledgedMs"].is_number(), "{id}");
    }
    // The settings of one backend never leak into another.
    assert_eq!(
        backend(&h, "chatgpt-web").await["config"]["connectorName"],
        "PC"
    );
    {
        let id = "gemini-web";
        assert!(
            h.dir
                .join("managed")
                .join("backends")
                .join(format!("{id}.json"))
                .exists(),
            "{id}"
        );
    }
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_write_spawn_is_never_routed_to_gemini_and_is_refused_when_named() {
    let seam = ScriptedSeam::new();
    let h = harness(Opts::new("ws-ceiling", seam.seams(fast_policy()))).await;
    let r = h
        .win
        .request(
            "managed.configure",
            json!({"backend": "gemini-web", "patch": {"enabled": true, "acknowledgeTerms": true}}),
        )
        .await;
    assert!(r.error.is_none(), "{:?}", r.error);
    let mcp = h.local_mcp().init().await;

    // Named: the ceiling is read, so a spawn that writes is refused before anything starts.
    let r = mcp
        .call(
            "agent_spawn",
            json!({"provider": "gemini-web", "automation": "unattended", "prompt": "change a.txt", "scopes": ["write"]}),
        )
        .await;
    assert!(is_error(&r), "{}", text(&r));
    assert!(
        text(&r).contains("cannot take the write scope"),
        "{}",
        text(&r)
    );
    assert_eq!(seam.count(), 0);

    // Unnamed: the write spawn goes to the backend whose ceiling covers it (ChatGPT Web here), never to Gemini.
    let r = mcp
        .call(
            "agent_spawn",
            json!({"automation": "unattended", "prompt": "change a.txt", "scopes": ["write"]}),
        )
        .await;
    assert!(!is_error(&r), "{}", text(&r));
    assert_eq!(structured(&r)["provider"], "chatgpt-web");

    // With ChatGPT Web off and only Gemini on, nothing can take the write spawn.
    let r = h
        .win
        .request(
            "managed.configure",
            json!({"backend": "chatgpt-web", "patch": {"enabled": false}}),
        )
        .await;
    assert!(r.error.is_none(), "{:?}", r.error);
    let r = mcp
        .call(
            "agent_spawn",
            json!({"automation": "unattended", "prompt": "change b.txt", "scopes": ["write"]}),
        )
        .await;
    assert!(is_error(&r), "{}", text(&r));
    assert!(
        text(&r).contains("no enabled managed agent backend can take the requested scopes"),
        "{}",
        text(&r)
    );
    h.shutdown().await;
}

/// The account's own picker is read by the readiness probe, shown to the caller of `agent_fanout`, checked at spawn,
/// and what the caller picked reaches the page's pickers through the turn request.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_spawn_picks_a_model_and_effort_from_the_catalog_the_probe_read() {
    use codemcp_web_agent::{Catalog, CatalogEffort, CatalogModel};
    let seam = ScriptedSeam::new();
    let model = |id: &str, aliases: &[&str], selected: bool, locked: bool| CatalogModel {
        id: id.to_owned(),
        label: id.to_owned(),
        aliases: aliases.iter().map(|a| (*a).to_owned()).collect(),
        selected,
        locked,
        ..CatalogModel::default()
    };
    let effort = |id: &str, locked: bool| CatalogEffort {
        id: id.to_owned(),
        label: id.to_owned(),
        locked,
        ..CatalogEffort::default()
    };
    seam.report.lock().unwrap().catalog = Some(Catalog {
        models: vec![
            model("fast", &[], false, false),
            model("deep", &["neon"], true, false),
            model("ultra", &[], false, true),
        ],
        efforts: vec![
            effort("low", false),
            effort("high", false),
            effort("max", true),
        ],
    });
    let h = harness(Opts::new("ws-catalog", seam.seams(fast_policy()))).await;
    let mcp = h.local_mcp().init().await;

    // Nothing is known before the first probe: the spawn is not refused on a guess.
    h.ipc("managed.check", json!({})).await;
    let fanout = mcp.call("agent_fanout", json!({})).await;
    let backends = structured(&fanout)["capacity"]["backends"]
        .as_array()
        .unwrap()
        .clone();
    let chatgpt = backends.iter().find(|b| b["id"] == "chatgpt-web").unwrap();
    let ids: Vec<&str> = chatgpt["catalog"]["models"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["fast", "deep", "ultra"], "{chatgpt}");
    assert_eq!(chatgpt["catalog"]["models"][2]["locked"], true);
    assert!(backends.iter().find(|b| b["id"] == "model-api").unwrap()["catalog"].is_null());

    // A choice the account does not offer, or one it shows locked, is refused with the list and starts nothing.
    for (extra, expect) in [
        (json!({"model": "hydrogen"}), "fast, deep, ultra"),
        (json!({"model": "ultra"}), "locked"),
        (json!({"effort": "extreme"}), "low, high, max"),
        (json!({"effort": "max"}), "locked"),
    ] {
        let mut args = json!({"backend": "chatgpt-web", "automation": "unattended", "prompt": "x"});
        args.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        let r = mcp.call("agent_spawn", args).await;
        assert!(is_error(&r), "{}", text(&r));
        assert!(text(&r).contains(expect), "{}", text(&r));
    }
    assert_eq!(seam.count(), 0);

    // A listed choice (by alias) passes and reaches the turn request.
    let r = mcp
        .call(
            "agent_spawn",
            json!({"backend": "chatgpt-web", "automation": "unattended", "prompt": "x", "model": "neon", "effort": "high"}),
        )
        .await;
    assert!(!is_error(&r), "{}", text(&r));
    let req = seam
        .launch(0)
        .await
        .request
        .lock()
        .unwrap()
        .clone()
        .unwrap();
    assert_eq!(
        (req.model.as_str(), req.reasoning_effort.as_str()),
        ("neon", "high")
    );
    h.shutdown().await;
}

/// State left by the removed Claude Web backend must not break startup, must not appear as a backend, and its files
/// stay where the owner left them.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn state_of_the_removed_claude_web_backend_is_ignored_and_left_in_place() {
    let dir = common::temp_state_dir("ws-old-claude");
    let backends = dir.join("managed").join("backends");
    std::fs::create_dir_all(&backends).unwrap();
    let old = backends.join("claude-web.json");
    std::fs::write(&old, r#"{"enabled": true, "connectorName": "Old"}"#).unwrap();
    let profile = dir
        .join("coordination")
        .join("browser-profiles")
        .join("auth")
        .join("claude-web");
    std::fs::create_dir_all(&profile).unwrap();
    std::fs::write(profile.join("keep.txt"), "profile").unwrap();
    std::fs::write(
        dir.join("accounts.json"),
        r#"{"records":[{"provider":"claude-web","status":"connected_verified","lastVerifiedAt":1}]}"#,
    )
    .unwrap();
    let h = harness_in(
        dir,
        Opts::new("ws-old-claude", ScriptedSeam::new().seams(fast_policy())),
    )
    .await;
    let s = h.ipc("managed.status", json!({})).await;
    let ids: Vec<&str> = s["backends"]
        .as_array()
        .unwrap()
        .iter()
        .map(|b| b["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["chatgpt-web", "gemini-web", "model-api"]);
    let list = h.ipc("accounts.list", json!({})).await;
    let accounts: Vec<&str> = list["providers"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["id"].as_str().or(p["provider"].as_str()).unwrap())
        .collect();
    assert_eq!(accounts, ["chatgpt-web", "gemini-web"]);
    let mcp = h.local_mcp().init().await;
    let r = mcp
        .call(
            "agent_spawn",
            json!({"backend": "claude-web", "prompt": "x", "automation": "unattended"}),
        )
        .await;
    assert!(
        is_error(&r),
        "claude-web is an unknown backend: {}",
        text(&r)
    );
    assert!(old.exists() && profile.join("keep.txt").exists());
    h.shutdown().await;
}
