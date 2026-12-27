//! `wait` through the real gateway: the workspace as something to wait for, what each action takes, and how a wait ends.
#![allow(missing_docs)]

use crate::common::{Client, cfg, eventually, ok_responder, open_call, start_with, temp_state_dir};
use crate::support::{Mcp, is_error, structured, text};
use codemcp_coordinator::State;
use codemcp_gateway::run::{Running, StartOptions};
use codemcp_mcp::McpMode;
use serde_json::{Value, json};
use std::path::Path;
use std::time::{Duration, Instant};

struct Rig {
    g: Running,
    a: Client,
    b: Client,
    m: Mcp,
}

fn mcp(dir: &Path) -> Mcp {
    let v: Value =
        serde_json::from_slice(&std::fs::read(dir.join("mcp-endpoint.json")).unwrap()).unwrap();
    Mcp::new(
        v["url"].as_str().unwrap(),
        Some(v["token"].as_str().unwrap().to_owned()),
    )
}

/// Two windows; the first one is active.
async fn rig(name: &str, deadline: Duration, mode: McpMode) -> Rig {
    let dir = temp_state_dir(name);
    let mut c = cfg(&dir);
    c.transfer_deadline = deadline;
    c.mcp_mode = Some(mode);
    let g = start_with(c, StartOptions::default()).await.unwrap();
    let a = Client::connect(&dir, "wa", ok_responder()).await;
    let b = Client::connect(&dir, "wb", ok_responder()).await;
    a.register("/proj/a").await;
    b.register("/proj/b").await;
    a.activate().await;
    let m = mcp(&dir);
    Rig { g, a, b, m }
}

impl Rig {
    fn generation(&self) -> i64 {
        self.g.hub.lease().unwrap().generation
    }
    async fn wait(&self, generation: i64, ms: u64) -> Value {
        let r = self
            .m
            .call(
                "wait",
                json!({"action": "workspace", "generation": generation, "timeoutMs": ms}),
            )
            .await;
        assert!(!is_error(&r), "{}", text(&r));
        structured(&r).clone()
    }
    /// Waits long, does `then` once the call waits, and expects the answer because of it.
    async fn woken<F: Future<Output = ()>>(&self, generation: i64, then: F) -> Value {
        let begun = Instant::now();
        let (v, ()) = tokio::join!(self.wait(generation, 25_000), async {
            tokio::time::sleep(Duration::from_millis(200)).await;
            then.await;
        });
        assert!(begun.elapsed() < Duration::from_secs(10), "not woken: {v}");
        v
    }
    async fn end(self) {
        self.a.close();
        self.b.close();
        self.g.shutdown().await;
    }
}

const LONG: Duration = Duration::from_secs(60);

#[tokio::test(flavor = "multi_thread")]
async fn a_change_is_seen_before_during_and_after_the_call() {
    let h = rig("wait-change", LONG, McpMode::Direct).await;
    let first = h.generation();

    // Nothing happens: the call ends by itself and names the next one.
    let v = h.wait(first, 50).await;
    assert_eq!(
        (&v["status"], &v["state"]),
        (&json!("waiting"), &json!("active"))
    );
    assert_eq!(v["next"]["tool"], "wait");
    assert_eq!(v["next"]["arguments"]["generation"], first);
    assert!(v.get("generation").is_none());

    // During the call.
    let v = h
        .woken(first, async {
            h.b.activate().await;
        })
        .await;
    let second = h.generation();
    assert_eq!(
        (&v["status"], &v["generation"]),
        (&json!("changed"), &json!(second))
    );
    assert!(v.get("next").is_none());

    // Before the call: it is not missed.
    let v = h.wait(first, 25_000).await;
    assert_eq!(
        (&v["status"], &v["generation"]),
        (&json!("changed"), &json!(second))
    );
    // The caller that knows the new one waits for the change after it.
    assert_eq!(h.wait(second, 50).await["status"], "waiting");
    h.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_handoff_that_waits_is_waited_for_until_it_completes_or_is_aborted() {
    let h = rig("wait-handoff", LONG, McpMode::Direct).await;
    let first = h.generation();
    let (finish, call) = open_call(&h.g.hub, "op-1", "t").await;
    assert_eq!(h.b.activate().await.payload["result"], "waiting");
    let v = h.wait(first, 50).await;
    assert_eq!(
        (&v["status"], &v["state"]),
        (&json!("waiting"), &json!("transferring"))
    );

    // The other window leaves: the workspace the caller knows stays.
    let Rig { g, a, b, m } = h;
    let args = json!({"action": "workspace", "generation": first, "timeoutMs": 25_000});
    let (r, ()) = tokio::join!(m.call("wait", args.clone()), async {
        tokio::time::sleep(Duration::from_millis(200)).await;
        b.close();
    });
    assert_eq!(structured(&r)["status"], "unchanged", "{r}");
    assert_eq!(structured(&r)["generation"], first);

    let state = g.hub.cfg.state_dir.clone();
    let b = Client::connect(&state, "wc", ok_responder()).await;
    b.register("/proj/b").await;
    assert_eq!(b.activate().await.payload["result"], "waiting");
    let h = Rig { g, a, b, m };
    let v = h
        .woken(first, async {
            finish.notify_one();
        })
        .await;
    assert_eq!(v["status"], "changed", "{v}");
    assert!(call.await.unwrap().is_ok());
    h.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_blocked_workspace_and_none_at_all_are_told_and_can_be_waited_on() {
    let h = rig("wait-blocked", Duration::from_millis(600), McpMode::Direct).await;
    let first = h.generation();
    let (finish, call) = open_call(&h.g.hub, "op-1", "t").await;
    let v = h
        .woken(first, async {
            h.b.activate().await;
        })
        .await;
    assert_eq!(
        (&v["status"], &v["state"]),
        (&json!("waiting"), &json!("blocked"))
    );
    assert_eq!(h.g.hub.lease().unwrap().state, State::Blocked);
    assert_eq!(h.wait(first, 50).await["state"], "blocked");

    finish.notify_one();
    call.await.unwrap().unwrap();
    let v = h
        .woken(first, async {
            h.a.request("coordinator.reconcile", json!({"acknowledged": true}))
                .await;
        })
        .await;
    assert_eq!(
        (&v["status"], &v["state"]),
        (&json!("waiting"), &json!("none"))
    );
    let v = h
        .woken(first, async {
            h.b.activate().await;
        })
        .await;
    assert_eq!(
        (&v["status"], &v["generation"]),
        (&json!("changed"), &json!(h.generation()))
    );
    h.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_wrong_action_or_argument_says_what_is_wrong() {
    let h = rig("wait-args", LONG, McpMode::Direct).await;
    for (args, says) in [
        (json!({}), "action"),
        (json!({"action": "run"}), "is not one of"),
        (json!({"action": "workspace"}), "needs `generation`"),
        (
            json!({"action": "workspace", "generation": 1, "approvalId": "ask-1"}),
            "`approvalId` does not belong to action `workspace`",
        ),
        (
            json!({"action": "approval", "generation": 1}),
            "`generation` does not belong to action `approval`",
        ),
        (
            json!({"action": "workspace", "generation": 1, "timeoutMs": 60_000}),
            "maximum of 25000",
        ),
    ] {
        let r = h.m.call("wait", args.clone()).await;
        assert!(r.to_string().contains(says), "{args}: {r}");
        assert!(
            r.get("error").is_some() || is_error(&r),
            "{args} was accepted: {r}"
        );
    }
    // The former name is gone, not an alias.
    let r = h.m.call("approval_wait", json!({})).await;
    assert!(r.get("error").is_some() || is_error(&r), "{r}");
    h.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn cancelling_the_request_ends_the_wait_at_once() {
    let h = rig("wait-cancel", LONG, McpMode::Direct).await;
    let m = mcp(&h.g.hub.cfg.state_dir).init().await;
    let args = json!({"action": "workspace", "generation": h.generation(), "timeoutMs": 25_000});
    let begun = Instant::now();
    // The first call of a client has request id 2.
    let (r, cancelled) = tokio::join!(m.call("wait", args), async {
        tokio::time::sleep(Duration::from_millis(300)).await;
        m.notify("notifications/cancelled", json!({"requestId": 2}))
            .await
    });
    assert!(cancelled);
    assert!(begun.elapsed() < Duration::from_secs(10));
    assert!(r.to_string().contains("ancelled"), "{r}");
    h.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn code_mode_reaches_it_through_execute() {
    let h = rig("wait-code", LONG, McpMode::Code).await;
    let args = |generation: i64, ms: u64| json!({"action": "call", "tool": "wait", "args": {"action": "workspace", "generation": generation, "timeoutMs": ms}});
    let first = h.generation();
    let r = h.m.call("execute", args(first, 50)).await;
    let v = structured(&r);
    assert_eq!(v["status"], "waiting", "{r}");
    assert_eq!(v["next"]["tool"], "execute");
    assert_eq!(v["next"]["arguments"], args(first, 50));
    h.b.activate().await;
    let r = h.m.call("execute", args(first, 25_000)).await;
    assert_eq!(structured(&r)["status"], "changed", "{r}");
    eventually(|| h.generation() > first, "the new activation").await;
    h.end().await;
}
