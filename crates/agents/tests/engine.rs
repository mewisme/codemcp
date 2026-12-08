//! Engine behaviour with a SCRIPTED BACKEND (a labelled test double whose behaviour is chosen by the prompt). The real
//! backend is exercised by `tests/real_codex.rs` (opt-in, needs an installed and logged-in `codex`).
#![allow(missing_docs)]

use codemcp_agents::*;
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};
use tokio::sync::Notify;

struct Scripted {
    calls: AtomicUsize,
    current: AtomicUsize,
    peak: AtomicUsize,
    log: Mutex<Vec<(String, Option<String>)>>,
}

impl Scripted {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            calls: AtomicUsize::new(0),
            current: AtomicUsize::new(0),
            peak: AtomicUsize::new(0),
            log: Mutex::default(),
        })
    }
}

struct Handle(Arc<Scripted>);

impl AgentBackend for Handle {
    fn id(&self) -> &'static str {
        "codex"
    }
    fn ready(&self) -> BoxFuture<Readiness> {
        Box::pin(async {
            Readiness {
                ready: true,
                detail: "scripted".into(),
            }
        })
    }
    fn run_turn(
        &self,
        req: TurnRequest,
        activity: ActivitySink,
        cancel: Arc<Notify>,
    ) -> BoxFuture<TurnOutcome> {
        let me = Arc::clone(&self.0);
        Box::pin(async move {
            me.calls.fetch_add(1, Ordering::SeqCst);
            let now = me.current.fetch_add(1, Ordering::SeqCst) + 1;
            me.peak.fetch_max(now, Ordering::SeqCst);
            let user = req.prompt.rsplit("\n\n").next().unwrap_or("").to_owned();
            me.log
                .lock()
                .unwrap()
                .push((user.clone(), req.session.clone()));
            activity("message", &format!("turn for {user}"));
            let sleep_ms: u64 = user
                .strip_prefix("sleep:")
                .and_then(|s| s.split(|c: char| !c.is_ascii_digit()).next())
                .and_then(|s| s.parse().ok())
                .unwrap_or(10);
            let out = tokio::select! {
                () = cancel.notified() => TurnOutcome::Cancelled,
                () = tokio::time::sleep(Duration::from_millis(sleep_ms.min(req.timeout.as_millis() as u64))) => {
                    if sleep_ms as u128 >= req.timeout.as_millis() { TurnOutcome::TimedOut }
                    else if user.contains("fail") { TurnOutcome::Failed("scripted failure".into()) }
                    else { TurnOutcome::Done { message: format!("done: {user}"), session: if user.contains("nosession") { None } else { Some("s-1".into()) } } }
                }
            };
            me.current.fetch_sub(1, Ordering::SeqCst);
            out
        })
    }
}

fn dir(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!(
        "cm-agents-{name}-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&d).unwrap();
    d
}

struct Rig {
    engine: Engine,
    backend: Arc<Scripted>,
    path: PathBuf,
    dir: PathBuf,
}

fn rig_with(name: &str, tweak: impl FnOnce(&mut Config)) -> Rig {
    let d = dir(name);
    let backend = Scripted::new();
    let mut cfg = Config::new(
        vec![Arc::new(Handle(Arc::clone(&backend)))],
        d.join("scratch"),
    );
    tweak(&mut cfg);
    let path = d.join("agents.sqlite");
    let engine = Engine::open(&path, "ws1:AAA", cfg, tokio::runtime::Handle::current()).unwrap();
    engine.bind(1, vec![d.join("root")]);
    Rig {
        engine,
        backend,
        path,
        dir: d,
    }
}
fn rig(name: &str) -> Rig {
    rig_with(name, |_| {})
}

async fn until(f: impl Fn() -> bool, what: &str) {
    let end = Instant::now() + Duration::from_secs(10);
    while Instant::now() < end {
        if f() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("timed out waiting for {what}");
}

fn state(r: &Rig, p: &str, id: &str) -> String {
    r.engine.get(p, id, false).unwrap()["state"]
        .as_str()
        .unwrap()
        .to_owned()
}
async fn wait_state(r: &Rig, p: &str, id: &str, want: &str) {
    let end = Instant::now() + Duration::from_secs(10);
    while Instant::now() < end {
        if state(r, p, id) == want {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("agent {id} is {} not {want}", state(r, p, id));
}
fn id_of(v: &Value) -> String {
    v["agentId"].as_str().unwrap().to_owned()
}
fn spawn(r: &Rig, p: &str, prompt: &str) -> String {
    id_of(&r.engine.spawn(p, &json!({"prompt": prompt})).unwrap())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn spawn_runs_to_idle_and_follow_ups_resume_the_session_in_order() {
    let r = rig("flow");
    let a = spawn(&r, "alice", "first task");
    wait_state(&r, "alice", &a, "idle").await;
    let g = r.engine.get("alice", &a, true).unwrap();
    assert_eq!(
        (
            g["result"].as_str(),
            g["status"].as_str(),
            g["turnCount"].as_i64()
        ),
        (Some("done: first task"), Some("completed"), Some(1))
    );
    assert!(
        g.get("controller").is_none() && g.get("sessionRef").is_none(),
        "internals are not exposed"
    );
    assert!(!g["activity"].as_array().unwrap().is_empty());
    // two follow-ups while the first is still running are delivered in order, each resuming the session
    r.engine
        .send("alice", &a, "sleep:150 second", None)
        .unwrap();
    r.engine.send("alice", &a, "third", None).unwrap();
    wait_state(&r, "alice", &a, "idle").await;
    until(|| r.backend.log.lock().unwrap().len() == 3, "three turns").await;
    let log = r.backend.log.lock().unwrap().clone();
    assert_eq!(
        log.iter().map(|(p, _)| p.as_str()).collect::<Vec<_>>(),
        ["first task", "sleep:150 second", "third"]
    );
    assert_eq!(log[0].1, None);
    assert_eq!(log[1].1.as_deref(), Some("s-1"));
    assert_eq!(log[2].1.as_deref(), Some("s-1"));
    assert_eq!(
        r.engine.get("alice", &a, false).unwrap()["result"],
        "done: third"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn other_principals_cannot_see_message_or_cancel_an_agent() {
    let r = rig("owner");
    let a = spawn(&r, "alice", "sleep:300 secret work");
    assert_eq!(
        r.engine.get("mallory", &a, false).unwrap_err(),
        AgentError::NotFound
    );
    assert_eq!(
        r.engine.send("mallory", &a, "hi", None).unwrap_err(),
        AgentError::NotFound
    );
    assert_eq!(
        r.engine.cancel("mallory", &a).unwrap_err(),
        AgentError::NotFound
    );
    assert!(dispatch(&r.engine, "task_get", &json!({"taskId": a}), "mallory").is_err());
    assert!(dispatch(&r.engine, "task_cancel", &json!({"taskId": a}), "mallory").is_err());
    assert!(
        r.engine.list("mallory", None, None, 50).unwrap()["agents"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert!(
        r.engine.tree("mallory").unwrap()["tree"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        r.engine.list("alice", None, None, 50).unwrap()["agents"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    // a missing agent and someone else's agent are indistinguishable
    assert_eq!(
        r.engine
            .get("mallory", "agent-doesnotexist", false)
            .unwrap_err(),
        r.engine.get("mallory", &a, false).unwrap_err()
    );
    assert!(
        r.engine
            .spawn("mallory", &json!({"prompt": "child", "parentId": a}))
            .is_err(),
        "cannot attach to another principal's agent"
    );
    wait_state(&r, "alice", &a, "idle").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn parallelism_queue_and_backend_limits_hold_under_load() {
    let r = rig_with("limits", |c| {
        c.max_parallel = 3;
        c.per_backend = 3;
        c.max_queue = 50;
    });
    let ids: Vec<String> = (0..30)
        .map(|i| spawn(&r, "alice", &format!("sleep:40 job{i}")))
        .collect();
    for id in &ids {
        wait_state(&r, "alice", id, "idle").await;
    }
    assert!(
        r.backend.peak.load(Ordering::SeqCst) <= 3,
        "peak {}",
        r.backend.peak.load(Ordering::SeqCst)
    );
    assert_eq!(r.backend.calls.load(Ordering::SeqCst), 30);
    // FIFO: the first three to start (they start together, so their relative order is not defined) are the first three
    // spawned, and nothing later started before them
    let mut first: Vec<String> = r
        .backend
        .log
        .lock()
        .unwrap()
        .iter()
        .take(3)
        .map(|(p, _)| p.clone())
        .collect();
    first.sort();
    assert_eq!(first, ["sleep:40 job0", "sleep:40 job1", "sleep:40 job2"]);

    let q = rig_with("queue", |c| {
        c.max_parallel = 1;
        c.per_backend = 1;
        c.max_queue = 2;
    });
    let a = spawn(&q, "alice", "sleep:400 hold");
    until(|| state(&q, "alice", &a) == "working", "first running").await;
    spawn(&q, "alice", "q1");
    spawn(&q, "alice", "q2");
    assert!(
        matches!(
            q.engine.spawn("alice", &json!({"prompt": "q3"})),
            Err(AgentError::Conflict(_))
        ),
        "the queue is bounded"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cancel_is_observable_for_queued_starting_and_running_agents() {
    let r = rig_with("cancel", |c| {
        c.max_parallel = 1;
        c.per_backend = 1;
    });
    let run = spawn(&r, "alice", "sleep:5000 long");
    let queued = spawn(&r, "alice", "never runs");
    assert_eq!(state(&r, "alice", &queued), "queued");
    let c = r.engine.cancel("alice", &queued).unwrap();
    assert_eq!(
        c["state"], "cancelled",
        "a queued agent is cancelled at once"
    );
    let t = Instant::now();
    r.engine.cancel("alice", &run).unwrap();
    wait_state(&r, "alice", &run, "cancelled").await;
    assert!(
        t.elapsed() < Duration::from_secs(3),
        "cancellation stopped the 5 s agent promptly"
    );
    assert_eq!(
        r.backend.calls.load(Ordering::SeqCst),
        1,
        "the cancelled queued agent never started"
    );
    // cancel immediately after spawn (during start)
    for _ in 0..10 {
        let id = spawn(&r, "alice", "sleep:3000 racing");
        r.engine.cancel("alice", &id).unwrap();
        wait_state(&r, "alice", &id, "cancelled").await;
    }
    // cancelling a finished agent is a harmless no-op
    let done = spawn(&r, "alice", "quick");
    wait_state(&r, "alice", &done, "idle").await;
    assert_eq!(
        r.engine.cancel("alice", &done).unwrap()["state"],
        "cancelled",
        "closing an idle agent"
    );
    assert_eq!(
        r.engine.cancel("alice", &done).unwrap()["state"],
        "cancelled"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn write_agents_need_claims_and_overlapping_claims_are_serialized() {
    let r = rig("claims");
    let w = |prompt: &str, claims: Value| {
        r.engine.spawn(
            "alice",
            &json!({"prompt": prompt, "mode": "write", "claims": claims}),
        )
    };
    assert!(
        r.engine
            .spawn("alice", &json!({"prompt": "x", "mode": "write"}))
            .is_err(),
        "write without claims"
    );
    assert!(
        r.engine
            .spawn(
                "alice",
                &json!({"prompt": "x", "mode": "read", "claims": ["a"]})
            )
            .is_err(),
        "read agents do not claim"
    );
    for bad in [
        json!(["/etc"]),
        json!(["../x"]),
        json!(["a\\b"]),
        json!(["C:/x"]),
        json!([""]),
        json!(["a/../b"]),
    ] {
        assert!(w("x", bad.clone()).is_err(), "{bad}");
    }
    let a = id_of(&w("sleep:300 writer-a", json!(["src/a"])).unwrap());
    let b = id_of(&w("writer-b-overlap", json!(["src"])).unwrap());
    let c = id_of(&w("writer-c-disjoint", json!(["docs"])).unwrap());
    let reader = spawn(&r, "alice", "reader");
    wait_state(&r, "alice", &c, "idle").await;
    wait_state(&r, "alice", &reader, "idle").await;
    assert_eq!(
        state(&r, "alice", &b),
        "queued",
        "src overlaps src/a: it waits for the other writer"
    );
    wait_state(&r, "alice", &a, "idle").await;
    wait_state(&r, "alice", &b, "idle").await;
    let order: Vec<String> = r
        .backend
        .log
        .lock()
        .unwrap()
        .iter()
        .map(|(p, _)| p.clone())
        .collect();
    let pos = |s: &str| order.iter().position(|p| p.contains(s)).unwrap();
    assert!(pos("writer-b-overlap") > pos("writer-a"), "{order:?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn depth_is_bounded_and_children_belong_to_the_same_principal() {
    let r = rig("depth");
    let root = spawn(&r, "alice", "root");
    let child = id_of(
        &r.engine
            .spawn("alice", &json!({"prompt": "child", "parentId": root}))
            .unwrap(),
    );
    assert_eq!(r.engine.get("alice", &child, false).unwrap()["depth"], 1);
    assert!(
        matches!(
            r.engine
                .spawn("alice", &json!({"prompt": "grandchild", "parentId": child})),
            Err(AgentError::Conflict(_))
        ),
        "one child level"
    );
    let tree = r.engine.tree("alice").unwrap();
    assert_eq!(tree["tree"][0]["children"][0]["agentId"], child);
    wait_state(&r, "alice", &child, "idle").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_generation_change_interrupts_running_agents_and_never_starts_stale_ones() {
    let r = rig_with("fence", |c| {
        c.max_parallel = 1;
        c.per_backend = 1;
    });
    let running = spawn(&r, "alice", "sleep:5000 long");
    let waiting = spawn(&r, "alice", "waiting");
    until(|| state(&r, "alice", &running) == "working", "running").await;
    r.engine.bind(2, vec![r.dir.join("other-root")]); // the workspace was re-activated: new generation
    wait_state(&r, "alice", &running, "interrupted").await;
    wait_state(&r, "alice", &waiting, "interrupted").await;
    assert_eq!(
        r.backend.calls.load(Ordering::SeqCst),
        1,
        "the stale queued agent never started in the new generation"
    );
    let g = r.engine.get("alice", &waiting, false).unwrap();
    assert!(
        g["statusMessage"]
            .as_str()
            .unwrap()
            .contains("workspace changed")
    );
    assert_eq!(
        g["status"], "failed",
        "interrupted is not leaked as a protocol state"
    );
    // an idle agent of the old generation cannot be continued either
    r.engine.bind(2, vec![r.dir.join("root")]);
    let idle = spawn(&r, "alice", "gen2");
    wait_state(&r, "alice", &idle, "idle").await;
    r.engine.bind(3, vec![r.dir.join("root")]);
    assert!(
        matches!(r.engine.send("alice", &idle, "more", None), Err(AgentError::Conflict(m)) if m.contains("earlier activation"))
    );
    // deactivation stops everything
    r.engine.bind(3, vec![r.dir.join("root")]);
    let live = spawn(&r, "alice", "sleep:5000 live");
    until(|| state(&r, "alice", &live) == "working", "live").await;
    r.engine.fence_all();
    wait_state(&r, "alice", &live, "interrupted").await;
    assert!(
        r.engine
            .spawn("alice", &json!({"prompt": "after deactivation"}))
            .is_err(),
        "no spawns without an active workspace"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_restart_marks_running_work_interrupted_and_never_replays_it() {
    let r = rig_with("crash", |c| {
        c.max_parallel = 1;
        c.per_backend = 1;
    });
    let running = spawn(&r, "alice", "sleep:5000 was-running");
    let queued = spawn(&r, "alice", "was-queued");
    until(|| state(&r, "alice", &running) == "working", "running").await;
    let before = r.backend.calls.load(Ordering::SeqCst);
    // "crash": the process stops without any cleanup; a new engine opens the same database file
    let backend2 = Scripted::new();
    let cfg = Config::new(
        vec![Arc::new(Handle(Arc::clone(&backend2)))],
        r.dir.join("scratch2"),
    );
    let e2 = Engine::open(&r.path, "ws1:AAA", cfg, tokio::runtime::Handle::current()).unwrap();
    e2.bind(1, vec![r.dir.join("root")]);
    for id in [&running, &queued] {
        let a = e2.get("alice", id, false).unwrap();
        assert_eq!(a["state"], "interrupted", "{id}");
        assert!(
            a["statusMessage"]
                .as_str()
                .unwrap()
                .contains("effects are unknown")
        );
        assert!(
            matches!(
                e2.send("alice", id, "resume?", None),
                Err(AgentError::Conflict(_))
            ),
            "interrupted agents are not resumed"
        );
    }
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(
        backend2.calls.load(Ordering::SeqCst),
        0,
        "nothing was replayed"
    );
    assert!(before >= 1);
    // a database belongs to one workspace
    let cfg3 = Config::new(
        vec![Arc::new(Handle(Arc::clone(&backend2)))],
        r.dir.join("scratch3"),
    );
    assert!(matches!(
        Engine::open(&r.path, "ws1:BBB", cfg3, tokio::runtime::Handle::current()),
        Err(AgentError::Invalid(_))
    ));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn idempotency_keys_make_retries_safe_and_failures_and_timeouts_are_reported() {
    let r = rig("idem");
    let first = r
        .engine
        .spawn("alice", &json!({"prompt": "once", "idempotencyKey": "k1"}))
        .unwrap();
    let again = r
        .engine
        .spawn("alice", &json!({"prompt": "once", "idempotencyKey": "k1"}))
        .unwrap();
    assert_eq!(
        (again["agentId"].clone(), again["deduplicated"].as_bool()),
        (first["agentId"].clone(), Some(true))
    );
    let other = r
        .engine
        .spawn("bob", &json!({"prompt": "once", "idempotencyKey": "k1"}))
        .unwrap();
    assert_ne!(other["agentId"], first["agentId"], "keys are per principal");
    wait_state(&r, "alice", &id_of(&first), "idle").await;
    assert_eq!(
        r.backend
            .log
            .lock()
            .unwrap()
            .iter()
            .filter(|(p, _)| p == "once")
            .count(),
        2,
        "alice's retry did not run twice (alice once, bob once)"
    );

    let f = spawn(&r, "alice", "please fail");
    wait_state(&r, "alice", &f, "failed").await;
    let t = dispatch(&r.engine, "task_get", &json!({"taskId": f}), "alice").unwrap();
    assert_eq!(t["status"], "failed");
    assert_eq!(t["error"]["code"], -32603);
    let slow = r
        .engine
        .spawn(
            "alice",
            &json!({"prompt": "sleep:5000 slow", "timeoutMs": 1000}),
        )
        .unwrap();
    wait_state(&r, "alice", &id_of(&slow), "failed").await;
    assert!(
        r.engine.get("alice", &id_of(&slow), false).unwrap()["statusMessage"]
            .as_str()
            .unwrap()
            .contains("time limit")
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn task_views_follow_the_extension_shape_and_hide_internal_states() {
    let r = rig("tasks");
    let a = spawn(&r, "alice", "sleep:300 work");
    let working = dispatch(&r.engine, "task_get", &json!({"taskId": a}), "alice").unwrap();
    assert_eq!(working["status"], "working");
    assert!(working.get("result").is_none() && working.get("error").is_none());
    for k in [
        "taskId",
        "createdAt",
        "lastUpdatedAt",
        "ttlMs",
        "pollIntervalMs",
    ] {
        assert!(working.get(k).is_some(), "{k}");
    }
    let iso = working["createdAt"].as_str().unwrap();
    assert!(
        iso.len() == 20 && iso.ends_with('Z') && &iso[4..5] == "-" && &iso[10..11] == "T",
        "{iso}"
    );
    wait_state(&r, "alice", &a, "idle").await;
    let done = dispatch(&r.engine, "task_get", &json!({"taskId": a}), "alice").unwrap();
    assert_eq!(done["status"], "completed");
    assert_eq!(done["result"]["content"][0]["text"], "done: sleep:300 work");
    assert_eq!(done["result"]["isError"], false);
    assert_eq!(
        dispatch(
            &r.engine,
            "task_update",
            &json!({"taskId": a, "inputResponses": {}}),
            "alice"
        )
        .unwrap(),
        json!({})
    );
    assert!(
        dispatch(
            &r.engine,
            "task_get",
            &json!({"taskId": "agent-nope"}),
            "alice"
        )
        .is_err()
    );
    let c = spawn(&r, "alice", "sleep:5000 cancelme");
    until(|| state(&r, "alice", &c) == "working", "running").await;
    dispatch(&r.engine, "task_cancel", &json!({"taskId": c}), "alice").unwrap();
    wait_state(&r, "alice", &c, "cancelled").await;
    assert_eq!(
        dispatch(&r.engine, "task_get", &json!({"taskId": c}), "alice").unwrap()["status"],
        "cancelled"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn history_and_activity_are_bounded_and_input_is_validated() {
    let r = rig_with("history", |c| c.history = 3);
    for i in 0..8 {
        let id = spawn(&r, "alice", &format!("job{i}"));
        wait_state(&r, "alice", &id, "idle").await;
        r.engine.cancel("alice", &id).unwrap(); // close it so it counts as history
    }
    let n = r.engine.list("alice", None, None, 100).unwrap()["agents"]
        .as_array()
        .unwrap()
        .len();
    assert!(
        n <= 4,
        "history kept at most 3 terminal agents (+ the one being pruned), got {n}"
    );
    for bad in [
        json!({}),
        json!({"prompt": ""}),
        json!({"prompt": "x", "backend": "nope"}),
        json!({"prompt": "x", "mode": "root"}),
        json!({"prompt": "x", "timeoutMs": 5}),
        json!({"prompt": "x".repeat(20_000)}),
        json!({"prompt": "x", "root": 9}),
    ] {
        assert!(r.engine.spawn("alice", &bad).is_err(), "{bad}");
    }
    assert!(r.engine.send("alice", "agent-x", "m", None).is_err());
    let a = spawn(&r, "alice", "rev");
    wait_state(&r, "alice", &a, "idle").await;
    assert!(
        matches!(
            r.engine.send("alice", &a, "x", Some(999)),
            Err(AgentError::Conflict(_))
        ),
        "stale revision is refused"
    );
    let rev = r.engine.get("alice", &a, false).unwrap()["revision"]
        .as_i64()
        .unwrap();
    assert!(r.engine.send("alice", &a, "ok", Some(rev)).is_ok());
}
