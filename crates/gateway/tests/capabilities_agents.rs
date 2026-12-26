//! Upstream tools against the two restrictions that are not permission modes: a planning session, and the authority of
//! a managed agent. The window and the agent's driver are the labelled doubles of `managed_support`; the upstream is
//! the scripted HTTP fake.
#![allow(missing_docs, clippy::await_holding_lock)]

mod common;
mod managed_support;

use codemcp_upstream::testing::{FakeHttp, Scenario};
use managed_support::*;
use serde_json::{Value, json};

struct Rig {
    h: Harness,
    seam: ScriptedSeam,
    fake: FakeHttp,
}

async fn rig(name: &'static str) -> Rig {
    let seam = ScriptedSeam::new();
    let h = harness(Opts::new(name, seam.seams(fast_policy()))).await;
    let fake = FakeHttp::start(Scenario::Modern).await.unwrap();
    let definition = json!({"transport": "streamableHttp", "url": fake.url});
    let config = json!({"schemaVersion": 1, "servers": {"fake": definition, "other": definition}});
    h.ipc(
        "capabilities.sync",
        json!({"seq": 1, "trusted": true, "roots": [], "problems": [], "files": [
            {"scope": "global", "path": "mcp.json", "content": config.to_string(), "digest": "sha256:0"}]}),
    )
    .await;
    for alias in ["fake", "other"] {
        let snap = h.ipc("capabilities.snapshot", json!({})).await;
        let digest = snap["servers"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["alias"] == alias)
            .unwrap()["digest"]
            .clone();
        h.ipc(
            "capabilities.trust",
            json!({"alias": alias, "digest": digest, "trust": true}),
        )
        .await;
        let view = h.ipc("capabilities.connect", json!({"alias": alias})).await;
        assert_eq!(view["health"], "ready", "{view}");
    }
    Rig { h, seam, fake }
}

fn calls(fake: &FakeHttp) -> usize {
    fake.methods().iter().filter(|m| *m == "tools/call").count()
}

fn refused(r: &Value) -> bool {
    is_error(r) || r["error"].is_object()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_planning_session_cannot_use_an_effectful_upstream_tool() {
    let r = rig("cap-plan").await;
    let planner = r.h.local_mcp().init().await;
    let other = r.h.local_mcp().init().await;
    assert!(!is_error(&planner.call("plan_mode_enter", json!({})).await));
    let denied = planner.call("mcp__fake_echo", json!({})).await;
    assert!(
        refused(&denied) && denied.to_string().contains("plan mode"),
        "{denied}"
    );
    assert_eq!(calls(&r.fake), 0);
    let allowed = other.call("mcp__fake_echo", json!({})).await;
    assert!(!refused(&allowed), "{allowed}");
    r.h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_managed_agent_has_only_the_upstream_servers_it_was_delegated() {
    let r = rig("cap-child").await;
    let owner = r.h.local_mcp().init().await;
    let (unknown, _) = spawn_agent(
        &owner,
        "task",
        json!({"scopes": ["read", "network"], "capabilities": ["nosuch"]}),
    )
    .await;
    assert!(refused(&unknown), "{unknown}");

    let child = spawn_and_claim(
        &r.h,
        &r.seam,
        &owner,
        0,
        json!({"scopes": ["read", "network"], "capabilities": ["fake"]}),
    )
    .await;
    let shown =
        r.h.log
            .prompts
            .lock()
            .unwrap()
            .iter()
            .rfind(|p| p["tool"] == "agent_spawn")
            .map(|p| p["summary"].to_string())
            .unwrap();
    assert!(
        shown.contains("MCP servers delegated") && shown.contains("fake"),
        "{shown}"
    );
    let allowed = child.mcp.call("mcp__fake_echo", json!({})).await;
    assert!(!refused(&allowed), "{allowed}");
    let denied = child.mcp.call("mcp__other_echo", json!({})).await;
    assert!(refused(&denied), "{denied}");
    assert_eq!(calls(&r.fake), 1);

    let plain = spawn_and_claim(
        &r.h,
        &r.seam,
        &owner,
        1,
        json!({"scopes": ["read", "network"]}),
    )
    .await;
    let denied = plain.mcp.call("mcp__fake_echo", json!({})).await;
    assert!(refused(&denied), "{denied}");
    assert_eq!(calls(&r.fake), 1);
    r.h.shutdown().await;
}
