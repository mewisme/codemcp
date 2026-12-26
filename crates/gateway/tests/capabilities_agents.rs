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

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_agent_definition_instructs_and_only_narrows_the_agent() {
    let r = rig("cap-definition").await;
    let owner = r.h.local_mcp().init().await;
    let servers = json!({"schemaVersion": 1, "servers": {
        "fake": {"transport": "streamableHttp", "url": r.fake.url},
        "other": {"transport": "streamableHttp", "url": r.fake.url}}});
    let file = |path: &str, content: Value| json!({"scope": "global", "path": path, "content": content.to_string(), "digest": "sha256:0"});
    r.h.ipc(
        "capabilities.sync",
        json!({"seq": 2, "trusted": true, "roots": [], "problems": [], "files": [
            file("mcp.json", servers),
            file("agents/reviewer.json", json!({"schemaVersion": 1, "description": "d",
                "prompt": "Review as a skeptic.", "scopes": ["read", "network"], "profile": "narrow"})),
            file("profiles/narrow.json", json!({"schemaVersion": 1, "description": "d",
                "include": ["read_file", "write_file", "mcp__fake_echo"]}))]}),
    )
    .await;
    let (unknown, _) = spawn_agent(&owner, "task", json!({"agent": "nosuch"})).await;
    assert!(refused(&unknown), "{unknown}");
    let (none, _) = spawn_agent(
        &owner,
        "task",
        json!({"agent": "reviewer", "scopes": ["write"]}),
    )
    .await;
    assert!(refused(&none), "{none}");

    let child = spawn_and_claim(
        &r.h,
        &r.seam,
        &owner,
        0,
        json!({"agent": "reviewer", "scopes": ["read", "write", "network"],
            "capabilities": ["fake", "other"]}),
    )
    .await;
    let asked =
        r.h.log
            .prompts
            .lock()
            .unwrap()
            .iter()
            .rfind(|p| p["tool"] == "agent_spawn")
            .map(ToString::to_string)
            .unwrap();
    assert!(asked.contains("Review as a skeptic."), "{asked}");

    let listed = child.mcp.request("tools/list", json!({})).await.to_string();
    assert!(listed.contains("\"mcp__fake_echo\""), "{listed}");
    for dropped in ["\"mcp__other_echo\"", "\"list_files\"", "\"write_file\""] {
        assert!(!listed.contains(dropped), "{dropped}: {listed}");
    }
    let allowed = child.mcp.call("mcp__fake_echo", json!({})).await;
    assert!(!refused(&allowed), "{allowed}");
    for (tool, args) in [
        ("mcp__other_echo", json!({})),
        ("list_files", json!({})),
        ("write_file", json!({"path": "a.txt", "content": "x"})),
    ] {
        let denied = child.mcp.call(tool, args).await;
        assert!(refused(&denied), "{tool}: {denied}");
    }
    assert_eq!(calls(&r.fake), 1);
    r.h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_agent_definitions_rules_and_skills_are_what_the_agent_is_given() {
    let r = rig("cap-given").await;
    let owner = r.h.local_mcp().init().await;
    let file = |path: &str, content: String| json!({"scope": "global", "path": path, "content": content, "digest": "sha256:0"});
    let agent = |skills: &[&str], rules: &[&str]| {
        json!({"schemaVersion": 1, "description": "d", "prompt": "Write docs.",
            "scopes": ["read"], "profile": "quiet", "skills": skills, "rules": rules})
        .to_string()
    };
    r.h.ipc(
        "capabilities.sync",
        json!({"seq": 2, "trusted": true, "roots": [], "problems": [], "files": [
            file("rules/style.md", "---\n---\nBe brief.".into()),
            file("rules/local.md", "---\n---\nLocal only.".into()),
            file("prompts/review.md", "---\ndescription: d\n---\nReview.".into()),
            file("profiles/quiet.json", json!({"schemaVersion": 1, "description": "d",
                "include": ["*"], "prompts": []}).to_string()),
            file("agents/writer.json", agent(&["doc-a"], &["style"])),
            file("agents/noskill.json", agent(&["nope"], &[])),
            file("agents/norule.json", agent(&[], &["nope"]))]}),
    )
    .await;
    for (name, missing) in [("noskill", "skill"), ("norule", "rule")] {
        let (refusal, _) = spawn_agent(&owner, "task", json!({"agent": name})).await;
        assert!(
            refused(&refusal) && refusal.to_string().contains(&format!("a {missing} this")),
            "{refusal}"
        );
    }

    let child = spawn_and_claim(&r.h, &r.seam, &owner, 0, json!({"agent": "writer"})).await;
    let asked =
        r.h.log
            .prompts
            .lock()
            .unwrap()
            .iter()
            .rfind(|p| p["tool"] == "agent_spawn")
            .map(ToString::to_string)
            .unwrap();
    assert!(
        asked.contains("Be brief.") && asked.contains("doc-a"),
        "{asked}"
    );
    assert!(!asked.contains("Local only."), "{asked}");

    let skills = child.mcp.call("skill_list", json!({})).await.to_string();
    assert!(
        skills.contains("doc-a") && !skills.contains("deploy"),
        "{skills}"
    );
    let other = child
        .mcp
        .call("skill_read", json!({"name": "deploy"}))
        .await;
    assert!(refused(&other), "{other}");
    let context = child
        .mcp
        .call("project_context", json!({}))
        .await
        .to_string();
    assert!(
        context.contains("Be brief.") && !context.contains("Local only."),
        "{context}"
    );

    // The owner's prompts follow the agent's profile too.
    let owned = owner.request("prompts/list", json!({})).await.to_string();
    assert!(owned.contains("user__review"), "{owned}");
    let bound = child
        .mcp
        .request("prompts/list", json!({}))
        .await
        .to_string();
    assert!(!bound.contains("user__review"), "{bound}");
    r.h.shutdown().await;
}
