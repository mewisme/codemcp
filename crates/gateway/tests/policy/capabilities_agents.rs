//! Upstream tools against the two restrictions that are not permission modes: a planning session, and the authority of
//! a subagent run, with the agent definitions that instruct and narrow one. The window and the model are the labelled
//! doubles of `support`; the upstream is the scripted HTTP fake.
#![allow(missing_docs, clippy::await_holding_lock)]

use crate::common::eventually;
use crate::support::*;
use codemcp_upstream::testing::{FakeHttp, Scenario};
use serde_json::{Value, json};

struct Rig {
    h: Harness,
    api: Double,
    fake: FakeHttp,
}

async fn rig(name: &'static str) -> Rig {
    let h = harness(name).await;
    let api = Double::start(vec![Reply::Hang, Reply::Hang]).await;
    let all = ["read", "write", "execute", "network"];
    enable_subagents(&h, &[("alpha", &api, KEY_A)], &all).await;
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
    Rig { h, api, fake }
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

/// The summary the owner saw of the last start.
fn asked(h: &Harness) -> String {
    h.log
        .prompts
        .lock()
        .unwrap()
        .iter()
        .rfind(|p| p["tool"] == "subagent_start")
        .map(|p| p["summary"].to_string())
        .unwrap()
}

fn asks(h: &Harness) -> usize {
    h.log.prompts.lock().unwrap().len()
}

impl Rig {
    /// Starts a run and returns its id and what the model was sent. Any run before it is ended first.
    async fn run(&self, owner: &Mcp, extra: Value) -> (String, Seen) {
        let before = self.api.chats().len();
        let (r, id) = start_run(owner, "The task itself", extra).await;
        assert!(!is_error(&r), "{}", text(&r));
        eventually(|| self.api.chats().len() > before, "the model was asked").await;
        (id, self.api.chats()[before].clone())
    }

    async fn call_as(&self, id: &str, tool: &str, args: Value) -> Result<(), String> {
        self.h.running.hub.subagents.call_as(id, tool, args).await
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_run_has_only_the_upstream_servers_it_was_delegated() {
    let r = rig("cap-child").await;
    let owner = r.h.local_mcp().init().await;
    let (unknown, _) = start_run(
        &owner,
        "task",
        json!({"scopes": ["read", "network"], "capabilities": ["nosuch"]}),
    )
    .await;
    assert!(refused(&unknown), "{unknown}");
    assert_eq!(asks(&r.h), 0, "nobody was asked");

    let (id, seen) = r
        .run(
            &owner,
            json!({"scopes": ["read", "network"], "capabilities": ["fake"]}),
        )
        .await;
    let shown = asked(&r.h);
    assert!(
        shown.contains("MCP servers delegated") && shown.contains("fake"),
        "{shown}"
    );
    let tools = offered(&seen);
    assert!(tools.contains(&"mcp__fake_echo".to_owned()), "{tools:?}");
    assert!(!tools.contains(&"mcp__other_echo".to_owned()), "{tools:?}");
    r.call_as(&id, "mcp__fake_echo", json!({})).await.unwrap();
    let e = r.call_as(&id, "mcp__other_echo", json!({})).await;
    assert!(e.unwrap_err().contains("not delegated"));
    assert_eq!(calls(&r.fake), 1);
    owner.call("subagent_cancel", json!({"runId": id})).await;
    r.h.wait_end(&id).await;

    let (id, seen) = r.run(&owner, json!({"scopes": ["read", "network"]})).await;
    assert!(!offered(&seen).iter().any(|t| t.starts_with("mcp__")));
    assert!(r.call_as(&id, "mcp__fake_echo", json!({})).await.is_err());
    assert_eq!(calls(&r.fake), 1);
    r.h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_agent_definition_instructs_and_only_narrows_the_run() {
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
            // `backend` is still read, so that files of earlier releases load, and has no effect.
            file("agents/reviewer.json", json!({"schemaVersion": 1, "description": "d", "backend": "chatgpt-web",
                "prompt": "Review as a skeptic.", "scopes": ["read", "network"], "profile": "narrow"})),
            file("profiles/narrow.json", json!({"schemaVersion": 1, "description": "d",
                "include": ["read_file", "write_file", "mcp__fake_echo"]}))]}),
    )
    .await;
    for extra in [
        json!({"agent": "nosuch"}),
        json!({"agent": "reviewer", "scopes": ["write"]}),
    ] {
        let (refusal, _) = start_run(&owner, "task", extra.clone()).await;
        assert!(refused(&refusal), "{extra}: {refusal}");
    }
    assert_eq!(asks(&r.h), 0, "nobody was asked");

    let (id, seen) = r
        .run(
            &owner,
            json!({"agent": "reviewer", "scopes": ["read", "write", "network"],
                "capabilities": ["fake", "other"]}),
        )
        .await;
    let shown = asked(&r.h);
    assert!(
        shown.contains("Review as a skeptic.") && shown.contains("The task itself"),
        "{shown}"
    );
    assert!(
        shown.contains("Tool scopes: read, network\""),
        "the definition is the upper bound: {shown}"
    );
    let sent = seen.body["messages"].to_string();
    assert!(
        sent.contains("Review as a skeptic.") && sent.contains("The task itself"),
        "{sent}"
    );
    assert_eq!(seen.body["model"], "test-model");
    let view = r.h.run(&id).await;
    assert_eq!(view["scopes"], json!(["read", "network"]));
    assert_eq!(view["route"]["endpoint"], "alpha", "{view}");

    let mut tools = offered(&seen);
    tools.sort();
    // A profile never hides `workspace_info`; no run is offered `approval_wait`.
    assert_eq!(
        tools,
        [
            "mcp__fake_echo",
            "read_file",
            "report_result",
            "workspace_info"
        ]
    );
    r.call_as(&id, "mcp__fake_echo", json!({})).await.unwrap();
    for (tool, args) in [
        ("mcp__other_echo", json!({})),
        ("list_files", json!({})),
        ("write_file", json!({"path": "a.txt", "content": "x"})),
    ] {
        assert!(r.call_as(&id, tool, args).await.is_err(), "{tool}");
    }
    assert_eq!(calls(&r.fake), 1);
    assert_eq!(asks(&r.h), 2, "the start and the one allowed call");
    r.h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_rules_and_skills_of_a_definition_are_what_the_run_is_given() {
    let r = rig("cap-given").await;
    let owner = r.h.local_mcp().init().await;
    let file = |path: &str, content: String| json!({"scope": "global", "path": path, "content": content, "digest": "sha256:0"});
    let agent = |skills: &[&str], rules: &[&str]| {
        json!({"schemaVersion": 1, "description": "d", "prompt": "Write docs.",
            "scopes": ["read"], "skills": skills, "rules": rules})
        .to_string()
    };
    r.h.ipc(
        "capabilities.sync",
        json!({"seq": 2, "trusted": true, "roots": [], "problems": [], "files": [
            file("rules/style.md", "---\n---\nBe brief.".into()),
            file("rules/local.md", "---\n---\nLocal only.".into()),
            file("agents/writer.json", agent(&["doc-a"], &["style"])),
            file("agents/noskill.json", agent(&["nope"], &[])),
            file("agents/norule.json", agent(&[], &["nope"]))]}),
    )
    .await;
    for (name, missing) in [("noskill", "skill"), ("norule", "rule")] {
        let (refusal, _) = start_run(&owner, "task", json!({"agent": name})).await;
        assert!(
            refused(&refusal) && refusal.to_string().contains(&format!("a {missing} this")),
            "{refusal}"
        );
    }
    assert_eq!(asks(&r.h), 0, "nobody was asked");

    // A caller cannot name profiles itself: that is how the bound would be lifted.
    let (forged, _) = start_run(&owner, "task", json!({"agent": "writer", "profiles": []})).await;
    assert!(refused(&forged), "{forged}");

    let (id, seen) = r.run(&owner, json!({"agent": "writer"})).await;
    for text in [asked(&r.h), seen.body["messages"].to_string()] {
        assert!(
            text.contains("Be brief.") && text.contains("doc-a"),
            "{text}"
        );
        assert!(!text.contains("Local only."), "{text}");
    }
    let before = r.h.log.exec.lock().unwrap().len();
    assert!(
        r.call_as(&id, "skill_read", json!({"name": "deploy"}))
            .await
            .is_err()
    );
    assert_eq!(r.h.log.exec.lock().unwrap().len(), before);
    r.call_as(&id, "skill_read", json!({"name": "doc-a"}))
        .await
        .unwrap();
    // The window is told what to leave out of the answers.
    for tool in ["skill_list", "project_context"] {
        r.call_as(&id, tool, json!({})).await.unwrap();
        let sent = r.h.log.exec.lock().unwrap().last().unwrap().clone();
        assert_eq!(
            sent["contextFilter"],
            json!({"skills": [["doc-a"]], "excludedRules": ["local"]}),
            "{sent}"
        );
    }
    r.h.shutdown().await;
}
