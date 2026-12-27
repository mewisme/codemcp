//! Managed ChatGPT Web agents through the REAL gateway: MCP dispatcher, HubBackend, manager, runtime. Only "driver +
//! tab" is a labelled double here (`ScriptedSeam`: it stands for the Temporary Chat; the real driver and browser are
//! covered by `managed_flow.rs`). A scripted "model" reads the submitted bootstrap and performs REAL MCP calls through a
//! second ingress with its own principal.
#![allow(missing_docs, clippy::await_holding_lock)]

use crate::common::*;
use crate::managed_support::*;
use codemcp_web_agent::ErrorCode as DriverCode;
use serde_json::{Value, json};
use std::sync::atomic::Ordering;
use std::time::Duration;

async fn setup(name: &'static str) -> (Harness, ScriptedSeam, Mcp) {
    let seam = ScriptedSeam::new();
    let h = harness(Opts::new(name, seam.seams(fast_policy()))).await;
    let parent = h.local_mcp().init().await;
    (h, seam, parent)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_full_turn_claims_works_completes_and_follows_up_in_the_same_chat() {
    let (h, seam, parent) = setup("m-full").await;
    let c = spawn_and_claim(&h, &seam, &parent, 0, json!({})).await;
    // The bootstrap went out once and carries the identity and the one-time token (the parent never sees the token).
    let boot = c.launch.bootstrap().unwrap();
    assert!(boot.contains("agent_claim") && boot.contains("agent_complete"));
    assert_eq!(seam.count(), 1);

    // The claimed child works through the connector: the host sees the agent and attempt on the envelope.
    let r = c.mcp.call("workspace_info", json!({})).await;
    assert!(!is_error(&r), "{}", text(&r));
    let r = c.mcp.call("read_file", json!({"path": "src/a.rs"})).await;
    assert!(!is_error(&r), "{}", text(&r));
    {
        let exec = h.log.exec.lock().unwrap();
        let read = exec.iter().find(|p| p["tool"] == "read_file").unwrap();
        assert_eq!(read["agentId"], c.id.as_str());
        assert_eq!(read["attemptGeneration"], 1);
        assert_eq!(read["callerId"], "tunnel:child");
    }
    assert!(!is_error(
        &c.mcp
            .call("agent_reasoning", json!({"text": "reading the module"}))
            .await
    ));
    assert!(!is_error(
        &c.mcp
            .call("agent_checkpoint", json!({"text": "read a.rs"}))
            .await
    ));
    let body = "# Report\n".to_owned() + &"line of the report\n".repeat(400);
    let done =
        json!({"status": "completed", "summary": "module summarised", "resultMarkdown": body});
    let r = c.mcp.call("agent_complete", done.clone()).await;
    assert!(!is_error(&r), "{}", text(&r));
    // An identical repeat is idempotent; a different one is a conflict.
    let again = c.mcp.call("agent_complete", done.clone()).await;
    assert!(!is_error(&again), "{}", text(&again));
    let other = json!({"status": "completed", "summary": "module summarised", "resultMarkdown": "different"});
    assert!(is_error(&c.mcp.call("agent_complete", other).await));
    // A final answer on the page after the completion changes nothing.
    c.launch.final_answer();

    let w = parent
        .call("agent_poll", json!({"agentIds": [c.id], "timeoutMs": 5000}))
        .await;
    assert!(!is_error(&w), "{}", text(&w));
    assert_eq!(structured(&w)["allDone"], true);
    let s = structured(&w)["agents"][0].clone();
    assert_eq!(s["status"], "completed");
    assert_eq!(s["resultMarkdown"], body);
    assert_eq!(s["provenance"], "child-attested");
    assert_eq!(s["result"]["provenance"], "child-attested");
    assert!(text(&w).contains("CHILD-ATTESTED"));
    let v = h.wait_state(&c.id, &["idle"]).await;
    // an identical agent_complete retry that lands after the drain is still answered idempotently
    let late = c.mcp.call("agent_complete", done.clone()).await;
    assert!(!is_error(&late), "{}", text(&late));
    assert!(is_error(
        &c.mcp.call("read_file", json!({"path": "src/a.rs"})).await
    ));
    assert_eq!(v["progress"]["hasCheckpoint"], true);
    assert!(
        v["claimedVia"]["via"]
            .as_str()
            .unwrap()
            .contains("openai-tunnel")
    );
    assert!(v["journal"]["facts"].as_u64().unwrap() >= 2);

    // A follow-up continues the SAME chat: same attempt, no new claim, no new launch.
    let r = parent
        .call(
            "agent_send",
            json!({"agentId": c.id, "message": "now the tests"}),
        )
        .await;
    assert!(!is_error(&r), "{}", text(&r));
    until(
        || c.launch.followups.lock().unwrap().len() == 1,
        "the follow-up reaches the chat",
    )
    .await;
    assert_eq!(seam.count(), 1);
    let second =
        json!({"status": "partial", "summary": "tests half done", "resultMarkdown": "half"});
    assert!(!is_error(&c.mcp.call("agent_complete", second).await));
    c.launch.final_answer();
    let w = parent
        .call("agent_poll", json!({"agentIds": [c.id], "timeoutMs": 5000}))
        .await;
    assert_eq!(structured(&w)["agents"][0]["status"], "partial");
    let history = structured(&w)["agents"][0]["resultHistory"]
        .as_array()
        .unwrap()
        .clone();
    assert_eq!(history.len(), 1);
    assert_eq!(history[0]["resultMarkdown"], body);

    // Cancelling fences first, then ends the attempt and says so.
    let r = parent.call("agent_cancel", json!({"agentId": c.id})).await;
    assert!(!is_error(&r), "{}", text(&r));
    assert_eq!(structured(&r)["state"], "cancelled");
    assert_eq!(structured(&r)["attemptExited"], true);
    assert!(c.launch.cancelled.load(Ordering::SeqCst));
    assert!(is_error(
        &c.mcp.call("read_file", json!({"path": "src/a.rs"})).await
    ));
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn claims_that_are_not_the_one_child_session_fail_with_one_generic_message() {
    let (h, seam, parent) = setup("m-claims").await;
    let (r, id) = spawn_agent(&parent, "Task one", json!({})).await;
    assert!(!is_error(&r));
    let launch = seam.launch(0).await;
    let (_, token) = launch.credentials();
    let child = h
        .ingress_as("tunnel:child", "openai-tunnel")
        .await
        .init()
        .await;
    let args = |i: &str, t: &str| json!({"agentId": i, "claimToken": t});

    let forged = child.call("agent_claim", args(&id, &"0".repeat(64))).await;
    let unknown = child
        .call("agent_claim", args("magent-0000000000000000", &token))
        .await;
    let from_parent = parent.call("agent_claim", args(&id, &token)).await;
    for r in [&forged, &unknown, &from_parent] {
        assert!(is_error(r));
        assert!(text(r).ends_with("claim rejected"), "{}", text(r));
    }
    // A stateless request has no session to bind.
    let stateless = h.ingress_as("tunnel:child", "openai-tunnel").await;
    let r = stateless.call("agent_claim", args(&id, &token)).await;
    assert!(is_error(&r));
    assert!(text(&r).contains("no MCP session"));
    // The right session id under another principal is not a session at all.
    let other = h.ingress_as("tunnel:other", "openai-tunnel").await;
    let r = other
        .call_in(
            child.session.as_deref().unwrap(),
            "agent_claim",
            args(&id, &token),
        )
        .await;
    assert!(is_error(&r));
    // None of that consumed the claim: the real child still gets it, exactly once.
    let ok = child.call("agent_claim", args(&id, &token)).await;
    assert!(!is_error(&ok), "{}", text(&ok));
    assert_eq!(structured(&ok)["agentId"], id.as_str());
    assert_eq!(
        structured(&ok)["scopes"],
        json!(["read"]),
        "the default delegation is read only"
    );
    let replay_other_session = h
        .ingress_as("tunnel:child", "openai-tunnel")
        .await
        .init()
        .await;
    assert!(
        text(
            &replay_other_session
                .call("agent_claim", args(&id, &token))
                .await
        )
        .ends_with("claim rejected")
    );
    assert!(is_error(
        &child.call("agent_claim", args(&id, &token)).await
    ));

    // A session that is bound cannot claim a second agent.
    let (_, id2) = spawn_agent(&parent, "Task two", json!({})).await;
    let l2 = seam.launch(1).await;
    let (_, t2) = l2.credentials();
    assert!(is_error(&child.call("agent_claim", args(&id2, &t2)).await));
    // The private reasons are in the audit trail only.
    let audit = h.ipc("audit.list", json!({"limit": 100})).await.to_string();
    assert!(
        audit.contains("claim_rejected:wrong_secret")
            && audit.contains("claim_rejected:parent_session")
    );
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_child_whose_connection_changes_proves_itself_with_the_claim_secret() {
    let (h, seam, parent) = setup("m-rebind").await;
    let (_, id) = spawn_agent(&parent, "Task one", json!({})).await;
    let launch = seam.launch(0).await;
    let (_, token) = launch.credentials();
    let first = h
        .ingress_as("tunnel:child", "openai-tunnel")
        .await
        .init()
        .await;
    let claim = first
        .call("agent_claim", json!({"agentId": id, "claimToken": token}))
        .await;
    assert!(!is_error(&claim), "{}", text(&claim));
    let done = json!({"status": "completed", "summary": "done", "resultMarkdown": "ok"});
    let with = |t: &str| {
        let mut v = done.clone();
        v["agentId"] = json!(id);
        v["claimToken"] = json!(t);
        v
    };
    // A new connection without the proof, or with a wrong one, is nobody's child.
    let second = h
        .ingress_as("tunnel:child", "openai-tunnel")
        .await
        .init()
        .await;
    let r = second.call("agent_complete", done.clone()).await;
    assert!(is_error(&r), "{}", text(&r));
    let r = second.call("agent_complete", with(&"0".repeat(64))).await;
    assert!(is_error(&r), "{}", text(&r));
    // With the secret it takes over the claimed attempt and completes it.
    let r = second.call("agent_complete", with(&token)).await;
    assert!(!is_error(&r), "{}", text(&r));
    assert_eq!(structured(&r)["recorded"], true);
    // The connection that claimed is over: it no longer acts for the agent.
    let r = first
        .call("agent_reasoning", json!({"text": "still here"}))
        .await;
    assert!(is_error(&r), "{}", text(&r));
    // Another agent's attempt cannot be taken with this agent's secret.
    let (_, other_id) = spawn_agent(&parent, "Task two", json!({})).await;
    let _ = seam.launch(1).await;
    let third = h
        .ingress_as("tunnel:child", "openai-tunnel")
        .await
        .init()
        .await;
    let mut v = done.clone();
    v["agentId"] = json!(other_id);
    v["claimToken"] = json!(token);
    assert!(is_error(&third.call("agent_complete", v).await));
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_expired_claim_is_rejected_and_a_stalled_claim_is_retried_in_a_new_chat() {
    let seam = ScriptedSeam::new();
    let mut policy = fast_policy();
    // Long enough that the replacement attempt's own claim is made well inside its deadline on a loaded runner.
    policy.claim_deadline = Duration::from_millis(3000);
    let h = harness(Opts::new("m-expired", seam.seams(policy))).await;
    let parent = h.local_mcp().init().await;
    let (_, id) = spawn_agent(&parent, "Never claimed", json!({})).await;
    let first = seam.launch(0).await;
    let (_, old_token) = first.credentials();
    // The deadline passes without a claim: the attempt is fenced and replaced in a NEW chat.
    let second = seam.launch(1).await;
    assert!(first.cancelled.load(Ordering::SeqCst));
    let (id2, new_token) = second.credentials();
    assert_eq!((id2.as_str(), old_token != new_token), (id.as_str(), true));
    let child = h
        .ingress_as("tunnel:child", "openai-tunnel")
        .await
        .init()
        .await;
    let r = child
        .call(
            "agent_claim",
            json!({"agentId": id, "claimToken": old_token}),
        )
        .await;
    assert!(text(&r).ends_with("claim rejected"));
    let r = child
        .call(
            "agent_claim",
            json!({"agentId": id, "claimToken": new_token}),
        )
        .await;
    assert!(!is_error(&r), "{}", text(&r));
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_child_can_only_do_what_its_scopes_and_the_table_allow_and_only_in_its_workspace() {
    let (h, seam, parent) = setup("m-scope").await;
    let c = spawn_and_claim(&h, &seam, &parent, 0, json!({"scopes": ["read"]})).await;
    assert!(!is_error(
        &c.mcp.call("read_file", json!({"path": "a.rs"})).await
    ));
    let before = h.log.exec.lock().unwrap().len();
    h.log.prompts.lock().unwrap().clear();
    for (tool, args) in [
        ("write_file", json!({"path": "x.rs", "content": "x"})),
        ("run_command", json!({"command": "ls"})),
        (
            "agent_spawn",
            json!({"provider": "chatgpt-web", "prompt": "more", "automation": "unattended"}),
        ),
        ("agent_get", json!({"agentId": c.id})),
        ("agent_list", json!({})),
        ("memory_save", json!({"text": "remember"})),
        ("browser_open", json!({})),
        (
            "review_assist",
            json!({"reviewId": "r1", "provider": "chatgpt-web"}),
        ),
        (
            "agent_claim",
            json!({"agentId": c.id, "claimToken": "x".repeat(32)}),
        ),
        (
            "resource_read",
            json!({"uri": format!("codemcp://agents/{}/result", c.id)}),
        ),
    ] {
        let r = c.mcp.call(tool, args).await;
        assert!(
            is_error(&r),
            "{tool} must be refused for a read-scoped child"
        );
    }
    assert_eq!(
        h.log.exec.lock().unwrap().len(),
        before,
        "refused before any dispatch"
    );
    assert!(
        h.log.prompts.lock().unwrap().is_empty(),
        "nothing asked the owner"
    );

    // Full Control skips prompts, never the claim or the scopes.
    let r = h
        .win
        .request(
            "policy.set",
            json!({"mode": "full_control", "confirmed": true}),
        )
        .await;
    assert!(r.error.is_none(), "{:?}", r.error);
    assert!(is_error(
        &c.mcp
            .call("write_file", json!({"path": "x.rs", "content": "x"}))
            .await
    ));
    let stranger = h
        .ingress_as("tunnel:stranger", "openai-tunnel")
        .await
        .init()
        .await;
    let r = stranger
        .call(
            "agent_complete",
            json!({"status": "completed", "summary": "forged", "resultMarkdown": "x"}),
        )
        .await;
    assert!(is_error(&r));
    assert!(text(&r).contains("after agent_claim"));
    assert_eq!(h.managed_get(&c.id).await["result"], Value::Null);

    // A handoff to another workspace ends the child's authority; nothing it asks afterwards reaches any host.
    let (r2, _log2) = window(std::sync::Arc::new(std::sync::atomic::AtomicBool::new(
        true,
    )));
    let wb = Client::connect(&h.dir, "wb", r2).await;
    wb.register("/proj/b").await;
    let a = wb.activate().await;
    assert!(a.error.is_none(), "{:?}", a.error);
    let v = h.wait_state(&c.id, &["interrupted"]).await;
    assert_eq!(v["statusReason"], "workspace_changed");
    let before = h.log.exec.lock().unwrap().len();
    h.log.prompts.lock().unwrap().clear();
    assert!(is_error(
        &c.mcp.call("read_file", json!({"path": "a.rs"})).await
    ));
    assert_eq!(h.log.exec.lock().unwrap().len(), before);
    // The tab is closed right after the state change, not atomically with it.
    for _ in 0..500 {
        if c.launch.cancelled.load(Ordering::SeqCst) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(
        c.launch.cancelled.load(Ordering::SeqCst),
        "its tab was closed"
    );
    wb.close();
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_agent_lives_through_a_handoff_that_only_waits_and_ends_with_one_that_completes() {
    let (h, seam, parent) = setup("m-handoff").await;
    let c = spawn_and_claim(&h, &seam, &parent, 0, json!({})).await;
    let working = h.managed_get(&c.id).await["state"].clone();
    let hub = h.running.hub.clone();
    let (finish, call) = open_call(&hub, "op-handoff", "t").await;
    let next = |id: &'static str| {
        let dir = h.dir.clone();
        async move {
            let w = Client::connect(&dir, id, ok_responder()).await;
            w.register("/proj/b").await;
            assert_eq!(w.activate().await.payload["result"], "waiting");
            // The sweep that ends what is no longer held runs twice a second.
            tokio::time::sleep(Duration::from_millis(1300)).await;
            w
        }
    };

    let wb = next("wb").await;
    assert_eq!(h.managed_get(&c.id).await["state"], working);
    // Alive, but nothing new is admitted for it.
    let before = h.log.exec.lock().unwrap().len();
    let r = c.mcp.call("read_file", json!({"path": "a.rs"})).await;
    assert!(is_error(&r), "{}", text(&r));
    assert_eq!(h.log.exec.lock().unwrap().len(), before);
    // The other window closes: the first workspace is active again, with its agent.
    wb.close();
    eventually(
        || hub.lease().unwrap().state == codemcp_coordinator::State::Active,
        "the handoff to be aborted",
    )
    .await;
    let r = c.mcp.call("read_file", json!({"path": "a.rs"})).await;
    assert!(!is_error(&r), "{}", text(&r));

    let _wc = next("wc").await;
    assert_eq!(h.managed_get(&c.id).await["state"], working);
    finish.notify_one();
    assert!(call.await.unwrap().is_ok());
    let v = h.wait_state(&c.id, &["interrupted"]).await;
    assert_eq!(v["statusReason"], "workspace_changed");
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_claim_guard_asks_in_the_auto_modes_but_not_in_full_control() {
    let (h, seam, parent) = setup("m-guard").await;
    let (r, _id) = spawn_agent(&parent, "Summarise the module", json!({})).await;
    assert!(!is_error(&r), "{}", text(&r));
    // The agent now waits for its claim: a session bound to no agent has the owner's rights.
    let _launch = seam.launch(0).await;
    let write = json!({"path": "x.rs", "content": "x"});

    let set = |mode: &'static str| {
        let win = &h.win;
        async move {
            let r = win
                .request("policy.set", json!({"mode": mode, "confirmed": true}))
                .await;
            assert!(r.error.is_none(), "{:?}", r.error);
        }
    };
    set("trusted_workspace").await;
    h.log.prompts.lock().unwrap().clear();
    let r = parent.call("write_file", write.clone()).await;
    assert!(!is_error(&r), "{}", text(&r));
    assert_eq!(
        h.log.prompts.lock().unwrap().len(),
        1,
        "an auto mode still asks while an agent waits for its claim"
    );

    set("full_control").await;
    h.log.prompts.lock().unwrap().clear();
    let r = parent.call("write_file", write).await;
    assert!(!is_error(&r), "{}", text(&r));
    assert!(
        h.log.prompts.lock().unwrap().is_empty(),
        "Full Control asks nothing, claim window or not"
    );
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_read_only_child_reads_only_the_resource_families_its_own_tools_allow() {
    let (h, seam, parent) = setup("m-resources").await;
    let c = spawn_and_claim(&h, &seam, &parent, 0, json!({"scopes": ["read"]})).await;
    let denied = [
        "codemcp://agents".to_owned(),
        format!("codemcp://agents/{}", c.id),
        format!("codemcp://agents/{}/result", c.id),
        "codemcp://git/drafts/d1".to_owned(),
        "codemcp://git/plans/p1".to_owned(),
        "codemcp://agents/".to_owned(),
    ];
    // the direct tools behind those families are refused too: no alias is wider than direct delegation
    for (tool, args) in [
        ("agent_list", json!({})),
        ("agent_get", json!({"agentId": c.id})),
        ("git_draft", json!({"action": "show", "draftId": "d1"})),
    ] {
        assert!(is_error(&c.mcp.call(tool, args).await), "{tool}");
    }
    let before = h.log.exec.lock().unwrap().len();
    for uri in &denied {
        let tool = c.mcp.call("resource_read", json!({"uri": uri})).await;
        assert!(is_error(&tool), "tool resource_read {uri}");
        let native = c.mcp.read_resource(uri).await;
        assert!(native.get("error").is_some(), "native resources/read {uri}");
    }
    assert_eq!(
        h.log.exec.lock().unwrap().len(),
        before,
        "refused before any dispatch"
    );

    // families whose tools the child may call keep working, natively and as a tool
    let info = c.mcp.read_resource("codemcp://workspace/info").await;
    assert!(info.get("error").is_none(), "{info}");
    let help = c.mcp.read_resource("codemcp://help/index").await;
    assert!(help.get("error").is_none(), "{help}");
    let tool = c
        .mcp
        .call("resource_read", json!({"uri": "codemcp://help/index"}))
        .await;
    assert!(!is_error(&tool), "{tool}");
    let tools = c
        .mcp
        .call("resource_read", json!({"uri": "codemcp://tools"}))
        .await;
    assert!(!is_error(&tools), "{tools}");
    let status = c
        .mcp
        .call("resource_read", json!({"uri": "codemcp://git/status"}))
        .await;
    assert!(!is_error(&status), "{status}");
    assert!(h.log.exec.lock().unwrap().len() > before);

    // the owning (non-child) session still reads the agent resources: the policy binds the child only
    let owner = parent
        .call("resource_read", json!({"uri": "codemcp://agents"}))
        .await;
    assert!(!is_error(&owner), "{owner}");
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn effectful_child_calls_ask_the_owner_with_the_agent_on_the_prompt() {
    let (h, seam, parent) = setup("m-approve").await;
    let c = spawn_and_claim(&h, &seam, &parent, 0, json!({"scopes": ["read", "write"]})).await;
    h.log.prompts.lock().unwrap().clear();
    let r = c
        .mcp
        .call(
            "write_file",
            json!({"path": "src/new.rs", "content": "fn main() {}"}),
        )
        .await;
    assert!(!is_error(&r), "{}", text(&r));
    let p = h.log.prompts.lock().unwrap().clone();
    assert_eq!(p.len(), 1);
    assert_eq!(p[0]["agentId"], c.id.as_str());
    assert_eq!(p[0]["attempt"], 1);
    // A denial is a denial: nothing runs and the agent lives on.
    h.allow.store(false, Ordering::SeqCst);
    let before = h.log.count("write_file");
    assert!(is_error(
        &c.mcp
            .call("write_file", json!({"path": "src/two.rs", "content": "x"}))
            .await
    ));
    assert_eq!(h.log.count("write_file"), before);
    // The server noted what changed (path metadata only, never the content).
    let v = h.managed_get(&c.id).await;
    let facts = v["journal"]["recent"].to_string();
    assert!(facts.contains("src/new.rs") && !facts.contains("fn main"));
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_page_that_says_done_completes_nothing_and_is_retried_then_failed() {
    let (h, seam, parent) = setup("m-nocomp").await;
    let c = spawn_and_claim(&h, &seam, &parent, 0, json!({})).await;
    c.launch.final_answer();
    // No agent_complete within the grace: the attempt ends, the old session loses everything, a new chat starts.
    let second = seam.launch(1).await;
    assert!(is_error(
        &c.mcp.call("read_file", json!({"path": "a.rs"})).await
    ));
    let boot = second.bootstrap().unwrap();
    assert!(
        boot.contains("unknown"),
        "recovery text says earlier effects are unknown: {boot}"
    );
    second.final_answer();
    let v = h.wait_state(&c.id, &["failed"]).await;
    assert_eq!(
        v["result"],
        Value::Null,
        "the page's words are never a result"
    );
    assert_eq!(v["lastVisibleReply"]["untrusted"], true);
    assert!(
        v["lastVisibleReply"]["text"]
            .as_str()
            .unwrap()
            .contains("trust me")
    );
    let g = parent.call("agent_get", json!({"agentId": c.id})).await;
    assert_ne!(structured(&g)["status"], "completed");
    assert!(structured(&g).get("resultMarkdown").is_none());
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn driver_failures_map_to_retry_or_failure_and_an_ambiguous_send_is_never_resent() {
    let (h, seam, parent) = setup("m-fail").await;
    let (_, a) = spawn_agent(&parent, "ambiguous", json!({})).await;
    seam.launch(0)
        .await
        .fail_with(DriverCode::SubmissionAmbiguous);
    let v = h.wait_state(&a, &["failed"]).await;
    assert_eq!(v["statusReason"], "submission_ambiguous");
    assert_eq!(seam.count(), 1, "the prompt was never sent again");

    let (_, b) = spawn_agent(&parent, "signed out", json!({})).await;
    seam.launch(1).await.fail_with(DriverCode::Authentication);
    let v = h.wait_state(&b, &["failed"]).await;
    assert_eq!(v["statusReason"], "authentication");
    assert_eq!(seam.count(), 2, "not retryable");

    let (_, c) = spawn_agent(&parent, "flaky", json!({})).await;
    seam.launch(2).await.fail_with(DriverCode::Upstream);
    let second = seam.launch(3).await;
    assert!(second.bootstrap().unwrap().contains("unknown"));
    second.fail_with(DriverCode::Upstream);
    h.wait_state(&c, &["failed"]).await;
    assert_eq!(seam.count(), 4, "bounded retries");
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_replacement_attempt_gets_the_checkpoint_and_the_journal_as_hints_and_nothing_is_replayed()
 {
    let (h, seam, parent) = setup("m-recover").await;
    let c = spawn_and_claim(&h, &seam, &parent, 0, json!({"scopes": ["read", "write"]})).await;
    assert!(!is_error(
        &c.mcp
            .call("write_file", json!({"path": "src/x.rs", "content": "x"}))
            .await
    ));
    assert!(!is_error(
        &c.mcp
            .call("agent_checkpoint", json!({"text": "step one is done"}))
            .await
    ));
    c.launch.fail_with(DriverCode::Upstream);
    let second = seam.launch(1).await;
    let boot = second.bootstrap().unwrap();
    assert!(boot.contains("step one is done"));
    assert!(boot.contains("src/x.rs"));
    assert!(boot.to_lowercase().contains("advisory"));
    assert_eq!(h.log.count("write_file"), 1, "nothing was replayed");
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn terminal_results_survive_a_restart_and_running_agents_are_interrupted_not_resumed() {
    let seam = ScriptedSeam::new();
    let h = harness(Opts::new("m-restart", seam.seams(fast_policy()))).await;
    let parent = h.local_mcp().init().await;
    let c = spawn_and_claim(&h, &seam, &parent, 0, json!({})).await;
    let done = json!({"status": "completed", "summary": "kept", "resultMarkdown": "# kept result"});
    assert!(!is_error(&c.mcp.call("agent_complete", done).await));
    h.wait_state(&c.id, &["idle"]).await;
    let (_, running) = spawn_agent(&parent, "still working", json!({})).await;
    seam.launch(1).await;
    let dir = h.dir.clone();
    h.shutdown().await;

    let seam2 = ScriptedSeam::new();
    let h2 = harness_in(dir, Opts::new("m-restart", seam2.seams(fast_policy()))).await;
    let kept = h2.managed_get(&c.id).await;
    assert_eq!(kept["state"], "interrupted");
    assert_eq!(kept["result"]["resultMarkdown"], "# kept result");
    assert_eq!(h2.managed_get(&running).await["state"], "interrupted");
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert_eq!(seam2.count(), 0, "nothing was started again");
    h2.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn agents_belong_to_their_principal() {
    let (h, seam, parent) = setup("m-owner").await;
    let c = spawn_and_claim(&h, &seam, &parent, 0, json!({})).await;
    let other = h
        .ingress_as("tunnel:other", "openai-tunnel")
        .await
        .init()
        .await;
    for tool in ["agent_get", "agent_cancel"] {
        let r = other.call(tool, json!({"agentId": c.id})).await;
        assert!(is_error(&r), "{tool}");
        assert!(text(&r).contains("no such agent"));
    }
    let unknown = other
        .call("agent_get", json!({"agentId": "magent-ffffffffffffffff"}))
        .await;
    assert_eq!(
        text(&unknown),
        text(&other.call("agent_get", json!({"agentId": c.id})).await)
    );
    let list = other.call("agent_list", json!({})).await;
    assert!(
        structured(&list)["managedAgents"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    let mine = parent.call("agent_list", json!({})).await;
    assert_eq!(
        structured(&mine)["managedAgents"].as_array().unwrap().len(),
        1
    );
    assert_eq!(structured(&mine)["managedAgents"][0]["id"], c.id.as_str());
    // Tasks: a foreign principal's handle is unknown, the owner's is a working task.
    let t = parent.task_get(&c.id).await;
    assert_eq!(t["result"]["status"], "working", "{t}");
    assert!(other.task_get(&c.id).await.get("error").is_some());
    // A managed agent cannot be revived.
    let r = parent
        .call("agent_revive", json!({"agentId": c.id, "message": "again"}))
        .await;
    assert!(is_error(&r));
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn spawn_is_gated_by_the_opt_in_the_readiness_and_the_provider() {
    let seam = ScriptedSeam::new();
    let h = harness(Opts::new("m-gate", seam.seams(fast_policy()))).await;
    let parent = h.local_mcp().init().await;

    // Interactive tasks are unchanged: they go to the host engine.
    let r = parent
        .call(
            "agent_spawn",
            json!({"provider": "chatgpt-web", "prompt": "you send it"}),
        )
        .await;
    assert!(!is_error(&r), "{}", text(&r));
    assert_eq!(h.log.count("agent_spawn"), 1);
    // A provider that is not a managed backend: an unattended spawn on it is refused before anyone is asked, and it
    // is never shown as an ordinary chat task.
    let prompts_before = h.log.prompts.lock().unwrap().len();
    let r = parent
        .call(
            "agent_spawn",
            json!({"provider": "perplexity-web", "prompt": "alone", "automation": "unattended"}),
        )
        .await;
    assert!(is_error(&r));
    assert!(text(&r).contains("perplexity-web"), "{}", text(&r));
    assert_eq!(h.log.count("agent_spawn"), 1, "nothing reached the host");
    assert_eq!(
        h.log.prompts.lock().unwrap().len(),
        prompts_before,
        "nobody was asked"
    );
    assert_eq!(seam.count(), 0);
    // claude-web is not a backend any more: the spawn is refused as unknown and nothing is started.
    let r = parent
        .call(
            "agent_spawn",
            json!({"provider": "claude-web", "prompt": "alone", "automation": "unattended"}),
        )
        .await;
    assert!(is_error(&r));
    assert!(
        text(&r).contains("\"claude-web\" is not a managed agent backend"),
        "{}",
        text(&r)
    );
    assert_eq!(seam.count(), 0);
    // scopes only make sense for a managed agent.
    let r = parent
        .call(
            "agent_spawn",
            json!({"provider": "chatgpt-web", "prompt": "x", "scopes": ["read"]}),
        )
        .await;
    assert!(is_error(&r));

    // Missing sign-in and a missing connector are named, and nothing is sent.
    seam.report.lock().unwrap().authenticated = false;
    seam.report.lock().unwrap().detail = "ChatGPT is not signed in".into();
    let (r, _) = spawn_agent(&parent, "needs sign-in", json!({})).await;
    assert!(is_error(&r));
    assert!(
        text(&r).to_lowercase().contains("not signed in"),
        "{}",
        text(&r)
    );
    {
        let mut rep = seam.report.lock().unwrap();
        *rep = good_report();
        rep.connector = codemcp_web_agent::ConnectorStatus::NotFound;
    }
    h.ipc("managed.check", json!({})).await;
    let (r, _) = spawn_agent(&parent, "needs connector", json!({})).await;
    assert!(is_error(&r));
    assert!(
        text(&r).contains("connector \"PC\" was not found"),
        "{}",
        text(&r)
    );
    assert_eq!(seam.count(), 0, "nothing was sent anywhere");
    let check = h.ipc("managed.check", json!({})).await;
    assert_eq!(check["ready"], false);
    let ids: Vec<&str> = check["readiness"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["id"].as_str().unwrap())
        .collect();
    assert_eq!(
        ids,
        ["enabled", "storage", "browser", "signedIn", "connector"]
    );

    // Managed agents off: an actionable refusal.
    *seam.report.lock().unwrap() = good_report();
    h.ipc("managed.configure", json!({"enabled": false})).await;
    let (r, _) = spawn_agent(&parent, "off", json!({})).await;
    assert!(is_error(&r));
    assert!(text(&r).contains("Settings > Managed agents"));
    // Enabling needs the acknowledgement.
    let r = h
        .win
        .request("managed.configure", json!({"enabled": true}))
        .await;
    assert!(r.error.is_some());
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_owner_sees_agents_without_secrets_and_a_running_agent_blocks_deactivation() {
    let (h, seam, parent) = setup("m-owner-ui").await;
    let c = spawn_and_claim(&h, &seam, &parent, 0, json!({})).await;
    let (_, token) = c.launch.credentials();
    let status = h.ipc("managed.status", json!({})).await;
    assert_eq!(status["enabled"], true);
    assert_eq!(status["config"]["connectorName"], "PC");
    assert_eq!(status["agents"]["running"], 1);
    assert!(status["limits"]["maxAgents"].is_number());
    let list = h.ipc("agents.managed.list", json!({})).await;
    assert_eq!(list["total"], 1);
    let dump = format!("{}{}", list, h.managed_get(&c.id).await);
    assert!(!dump.contains(&token), "no claim token");
    assert!(
        !dump.contains("Summarise the module\n"),
        "no prompt text beyond the title"
    );
    assert!(!dump.contains("claimHash") && !dump.contains("sessionHash"));

    // The agent is work in progress: it blocks deactivation and shows as a managed_agent operation.
    let b = h.ipc("operations.blockers", json!({})).await;
    assert!(
        b["blockers"]
            .as_array()
            .unwrap()
            .iter()
            .any(|x| x["kind"] == "managed_agent" && x["id"] == c.id.as_str())
    );
    let r = h
        .win
        .request("coordinator.deactivate", json!({"generation": 1}))
        .await;
    assert!(
        r.error.is_some(),
        "deactivation refuses while an agent runs"
    );
    let r = h.ipc("operations.stopEligible", json!({})).await;
    assert!(r["blockers"].as_array().unwrap().is_empty(), "{r}");
    let v = h.managed_get(&c.id).await;
    assert_eq!(v["state"], "cancelled");
    assert!(c.launch.cancelled.load(Ordering::SeqCst));
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn revoking_a_principal_fences_its_children_and_cancel_by_the_owner_works() {
    let (h, seam, parent) = setup("m-revoke").await;
    let c = spawn_and_claim(&h, &seam, &parent, 0, json!({})).await;
    h.running.hub.on_principal_revoked("tunnel:child");
    h.wait_state(&c.id, &["cancelled"]).await;
    assert!(is_error(
        &c.mcp.call("read_file", json!({"path": "a.rs"})).await
    ));

    let (_, id) = spawn_agent(&parent, "second", json!({})).await;
    seam.launch(1).await;
    let r = h.ipc("agents.managed.cancel", json!({"agentId": id})).await;
    assert_eq!(r["confirmed"], true);
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_child_session_owns_no_task_even_when_it_shares_the_parents_principal() {
    let seam = ScriptedSeam::new();
    let h = harness(Opts::new("m-tasks-gate", seam.seams(fast_policy()))).await;
    // ChatGPT is one principal for the whole connector: parent chat and child chat differ only by conversation id.
    let shared = "tunnel:shared";
    let parent = h
        .ingress_as(shared, "openai-tunnel")
        .await
        .with_openai_session("parent-chat");
    let child_mcp = h
        .ingress_as(shared, "openai-tunnel")
        .await
        .with_openai_session("child-chat");
    let c = spawn_and_claim_with(&seam, &parent, child_mcp, 0, json!({})).await;
    let task = format!("{}.1", c.id);

    // the owner session sees its task; the child session gets "unknown task" for every task method
    let own = parent.task_call("tasks/get", &task).await;
    assert!(own.get("error").is_none(), "{own}");
    for method in ["tasks/get", "tasks/update", "tasks/cancel"] {
        let r = c.mcp.task_call(method, &task).await;
        assert!(
            r.to_string().contains("unknown task"),
            "{method} must be unknown to the child: {r}"
        );
    }
    assert_eq!(
        h.managed_get(&c.id).await["state"],
        "working",
        "the child could not cancel itself or its parent"
    );

    // after its authority ended (fenced, then ended) the session is still not an owner session
    let r = h
        .ipc("agents.managed.cancel", json!({"agentId": c.id}))
        .await;
    assert_eq!(r["confirmed"], true);
    for method in ["tasks/get", "tasks/cancel"] {
        let r = c.mcp.task_call(method, &task).await;
        assert!(r.to_string().contains("unknown task"), "{method}: {r}");
    }
    let own = parent.task_call("tasks/get", &task).await;
    assert!(own.get("error").is_none(), "{own}");
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn delegation_defaults_to_read_and_the_prompt_states_what_execute_means() {
    let (h, seam, parent) = setup("m-default-scope").await;
    h.log.prompts.lock().unwrap().clear();
    let c = spawn_and_claim(&h, &seam, &parent, 0, json!({})).await;
    let prompts = h.log.prompts.lock().unwrap().clone();
    let shown = prompts
        .iter()
        .find(|p| p.to_string().contains("AUTONOMOUS"))
        .unwrap_or_else(|| panic!("no spawn prompt in {prompts:?}"))
        .to_string();
    assert!(shown.contains("Tool scopes: read"), "{shown}");
    assert!(
        shown.contains("Execute and network scopes give it your own rights"),
        "{shown}"
    );
    assert!(!is_error(
        &c.mcp.call("read_file", json!({"path": "a.rs"})).await
    ));
    for (tool, args) in [
        ("write_file", json!({"path": "x.rs", "content": "x"})),
        ("run_command", json!({"command": "ls"})),
    ] {
        assert!(
            is_error(&c.mcp.call(tool, args).await),
            "{tool} was never delegated"
        );
    }
    // asking for more is explicit, and the approval text shows it
    h.log.prompts.lock().unwrap().clear();
    let (r, _) = spawn_agent(&parent, "more", json!({"scopes": ["read", "execute"]})).await;
    assert!(!is_error(&r), "{}", text(&r));
    let shown = h.log.prompts.lock().unwrap().clone();
    assert!(
        shown
            .iter()
            .any(|p| p.to_string().contains("Tool scopes: read, execute")),
        "{shown:?}"
    );
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_unavailable_managed_store_refuses_every_call_instead_of_trusting_sessions() {
    let dir = temp_state_dir("m-store-down");
    // a directory where the database file belongs: it can be neither opened nor moved aside
    std::fs::create_dir_all(dir.join("managed-agents.db")).unwrap();
    let seam = ScriptedSeam::new();
    let h = harness_in(dir, Opts::new("m-store-down", seam.seams(fast_policy()))).await;
    let owner = h.local_mcp().init().await;
    let r = owner.call("workspace_info", json!({})).await;
    assert!(is_error(&r), "{}", text(&r));
    assert!(text(&r).contains("managed agent storage"), "{}", text(&r));
    let stranger = h.ingress_as("tunnel:x", "openai-tunnel").await.init().await;
    assert!(is_error(
        &stranger.call("read_file", json!({"path": "a.rs"})).await
    ));
    assert_eq!(h.log.count("read_file"), 0, "nothing reached the host");
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_audit_trail_names_the_managed_agent_behind_a_child_call() {
    let (h, seam, parent) = setup("m-audit-agent").await;
    let c = spawn_and_claim(&h, &seam, &parent, 0, json!({})).await;
    assert!(!is_error(
        &c.mcp.call("read_file", json!({"path": "a.rs"})).await
    ));
    assert!(!is_error(&parent.call("workspace_info", json!({})).await));
    let audit = h.ipc("audit.list", json!({"limit": 100})).await;
    let events = audit["events"].as_array().unwrap().clone();
    let child_read = events
        .iter()
        .find(|e| e["tool"] == "read_file" && e["principal"] == "tunnel:child")
        .unwrap_or_else(|| panic!("no child read in {events:?}"));
    assert_eq!(child_read["agentId"], c.id.as_str());
    assert_eq!(child_read["attempt"], 1);
    let owner_call = events
        .iter()
        .find(|e| e["tool"] == "workspace_info" && e["principal"] != "tunnel:child")
        .unwrap();
    assert!(owner_call["agentId"].is_null(), "{owner_call}");
    assert!(!audit.to_string().contains("claimToken"));
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_page_that_waits_too_long_for_an_approval_ends_the_attempt_with_that_reason() {
    let (h, seam, parent) = setup("m-approval").await;
    let (_, a) = spawn_agent(&parent, "needs a click", json!({})).await;
    let launch = seam.launch(0).await;
    launch.approval_pending();
    let v = h.wait_state(&a, &["failed"]).await;
    assert_eq!(v["statusReason"], "provider_approval_pending");
    assert_eq!(
        seam.count(),
        1,
        "not retried: the person decides, nothing is clicked for them"
    );
    assert!(launch.cancelled.load(std::sync::atomic::Ordering::SeqCst));
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_approval_given_in_time_does_not_end_the_attempt() {
    let (h, seam, parent) = setup("m-approval-ok").await;
    let c = spawn_and_claim(&h, &seam, &parent, 0, json!({})).await;
    c.launch.approval_pending();
    tokio::time::sleep(Duration::from_millis(150)).await;
    c.launch.approval_cleared();
    tokio::time::sleep(Duration::from_millis(600)).await;
    let v = h.managed_get(&c.id).await;
    assert_ne!(v["state"], "failed", "{v}");
    h.shutdown().await;
}
