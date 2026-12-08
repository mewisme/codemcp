//! Typed results, revival and isolated working copies, with a scripted backend (a labelled test double) and REAL Git.
#![allow(missing_docs)]

use codemcp_agents::*;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::Notify;

/// Behaviour comes from the last paragraph of the prompt:
/// `write:<file>=<text>` writes in the working directory, `probe:<file>` answers with its content or `missing`,
/// `json:<text>` answers with that text, `hang` waits to be cancelled, `fail` fails.
struct Scripted {
    resumable: bool,
    log: Mutex<Vec<(String, Option<String>, PathBuf)>>,
}

struct Handle(Arc<Scripted>);

impl AgentBackend for Handle {
    fn id(&self) -> &'static str {
        "codex"
    }
    fn can_resume(&self) -> bool {
        self.0.resumable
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
        _a: ActivitySink,
        cancel: Arc<Notify>,
    ) -> BoxFuture<TurnOutcome> {
        let me = Arc::clone(&self.0);
        Box::pin(async move {
            let user = req.prompt.rsplit("\n\n").next().unwrap_or("").to_owned();
            me.log
                .lock()
                .unwrap()
                .push((req.prompt.clone(), req.session.clone(), req.cwd.clone()));
            let done = |m: String| TurnOutcome::Done {
                message: m,
                session: Some("s-1".into()),
            };
            if user == "hang" {
                cancel.notified().await;
                return TurnOutcome::Cancelled;
            }
            if user == "fail" {
                return TurnOutcome::Failed("scripted failure".into());
            }
            if let Some(w) = user.strip_prefix("write:") {
                let (f, t) = w.split_once('=').unwrap();
                std::fs::create_dir_all(req.cwd.join(f).parent().unwrap()).unwrap();
                std::fs::write(req.cwd.join(f), t).unwrap();
                return done("wrote".into());
            }
            if let Some(f) = user.strip_prefix("probe:") {
                return done(
                    std::fs::read_to_string(req.cwd.join(f)).unwrap_or_else(|_| "missing".into()),
                );
            }
            if let Some(j) = user.strip_prefix("json:") {
                return done(j.to_owned());
            }
            done(format!("done: {user}"))
        })
    }
}

struct Rig {
    engine: Engine,
    backend: Arc<Scripted>,
    dir: PathBuf,
    root: PathBuf,
}

fn tmp(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!(
        "cm-iso-{name}-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&d).unwrap();
    d
}

fn git(dir: &Path, args: &[&str]) -> String {
    let o = Command::new("git")
        .args(args)
        .current_dir(dir)
        .output()
        .unwrap();
    assert!(
        o.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&o.stderr)
    );
    String::from_utf8_lossy(&o.stdout).into_owned()
}

fn open(dir: &Path, root: &Path, resumable: bool, generation: i64) -> (Engine, Arc<Scripted>) {
    let backend = Arc::new(Scripted {
        resumable,
        log: Mutex::default(),
    });
    let cfg = Config::new(
        vec![Arc::new(Handle(Arc::clone(&backend)))],
        dir.join("scratch"),
    );
    let e = Engine::open(
        &dir.join("agents.sqlite"),
        "ws1:AAA",
        cfg,
        tokio::runtime::Handle::current(),
    )
    .unwrap();
    e.bind(generation, vec![root.to_path_buf()]);
    (e, backend)
}

fn rig(name: &str, resumable: bool) -> Rig {
    let dir = tmp(name);
    let root = dir.join("root");
    std::fs::create_dir_all(&root).unwrap();
    git(&root, &["init", "-q", "-b", "main"]);
    git(&root, &["config", "user.email", "t@example.com"]);
    git(&root, &["config", "user.name", "T"]);
    git(&root, &["config", "core.autocrlf", "false"]);
    std::fs::write(root.join(".gitignore"), "ignored.log\n").unwrap();
    std::fs::write(root.join("a.txt"), "one\n").unwrap();
    std::fs::write(root.join("b.txt"), "bee\n").unwrap();
    git(&root, &["add", "."]);
    git(&root, &["commit", "-q", "-m", "seed"]);
    let (engine, backend) = open(&dir, &root, resumable, 1);
    Rig {
        engine,
        backend,
        dir,
        root,
    }
}

async fn wait_state(e: &Engine, id: &str, want: &[&str]) -> Value {
    let end = Instant::now() + Duration::from_secs(15);
    loop {
        let g = e.get("alice", id, false).unwrap();
        if want.contains(&g["state"].as_str().unwrap()) {
            return g;
        }
        assert!(Instant::now() < end, "agent is {} not {want:?}", g["state"]);
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

fn spawn(e: &Engine, extra: Value) -> String {
    let mut a = json!({"prompt": "x"});
    for (k, v) in extra.as_object().unwrap() {
        a[k] = v.clone();
    }
    e.spawn("alice", &a).unwrap()["agentId"]
        .as_str()
        .unwrap()
        .to_owned()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_typed_result_is_validated_and_a_wrong_answer_fails_with_the_raw_text_kept() {
    let r = rig("typed", true);
    let schema = json!({"type": "object", "properties": {"count": {"type": "integer"}}, "required": ["count"], "additionalProperties": false});
    let ok = spawn(
        &r.engine,
        json!({"prompt": "json:{\"count\": 3}", "outputSchema": schema}),
    );
    let g = wait_state(&r.engine, &ok, &["idle", "completed", "failed"]).await;
    assert_eq!(
        (g["state"].as_str(), g["resultJson"].clone()),
        (Some("idle"), json!({"count": 3}))
    );
    let first = r.backend.log.lock().unwrap()[0].0.clone();
    assert!(
        first.contains("reply with ONLY a JSON value") && first.contains("additionalProperties"),
        "{first}"
    );

    let fenced = spawn(
        &r.engine,
        json!({"prompt": "json:```json\n{\"count\": 4}\n```", "outputSchema": schema}),
    );
    assert_eq!(
        wait_state(&r.engine, &fenced, &["idle", "failed"]).await["resultJson"],
        json!({"count": 4})
    );

    let bad = spawn(
        &r.engine,
        json!({"prompt": "json:{\"count\": \"three\"}", "outputSchema": schema}),
    );
    let g = wait_state(&r.engine, &bad, &["idle", "failed"]).await;
    assert_eq!(g["state"], "failed");
    assert!(
        g["error"]
            .as_str()
            .unwrap()
            .contains("does not match the output schema"),
        "{g}"
    );
    assert_eq!(
        (g["resultJson"].is_null(), g["result"].as_str()),
        (true, Some("{\"count\": \"three\"}"))
    );

    let prose = spawn(
        &r.engine,
        json!({"prompt": "json:All done!", "outputSchema": schema}),
    );
    assert!(
        wait_state(&r.engine, &prose, &["idle", "failed"]).await["error"]
            .as_str()
            .unwrap()
            .contains("not a single JSON value")
    );

    for s in [
        json!("nope"),
        json!({"type": "nonsense"}),
        json!({"x": "y".repeat(20_000)}),
    ] {
        assert!(
            r.engine
                .spawn("alice", &json!({"prompt": "x", "outputSchema": s}))
                .is_err()
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn revival_starts_a_new_attempt_that_resumes_the_session_without_replaying_the_prompt() {
    let r = rig("revive", true);
    let a = spawn(&r.engine, json!({"prompt": "first"}));
    wait_state(&r.engine, &a, &["idle"]).await;
    // an idle agent is not revivable; neither is one that was cancelled
    assert!(matches!(
        r.engine.revive("alice", &a, "again"),
        Err(AgentError::Conflict(_))
    ));
    let h = spawn(&r.engine, json!({"prompt": "hang"}));
    wait_state(&r.engine, &h, &["working"]).await;
    r.engine.cancel("alice", &h).unwrap();
    wait_state(&r.engine, &h, &["cancelled"]).await;
    assert!(matches!(
        r.engine.revive("alice", &h, "again"),
        Err(AgentError::Conflict(_))
    ));

    // a failed agent with a session can be revived; the new attempt carries a continuation note and the session
    let f = spawn(&r.engine, json!({"prompt": "fail"}));
    wait_state(&r.engine, &f, &["failed"]).await;
    assert!(
        matches!(r.engine.revive("alice", &f, "again"), Err(AgentError::Conflict(m)) if m.contains("no session"))
    );
    // an interrupted agent: the workspace is deactivated mid-turn, then activated again
    let i = spawn(&r.engine, json!({"prompt": "hang"}));
    wait_state(&r.engine, &i, &["working"]).await;
    r.engine.fence_all();
    wait_state(&r.engine, &i, &["interrupted"]).await;
    assert!(matches!(
        r.engine.revive("bob", &i, "x"),
        Err(AgentError::NotFound)
    ));
    assert!(
        matches!(r.engine.revive("alice", &i, "x"), Err(AgentError::Conflict(m)) if m.contains("no session")),
        "a turn that never finished has no session to resume"
    );

    r.engine.bind(1, vec![r.root.clone()]);
    // a session exists after one finished turn: send a second turn, interrupt it, revive
    let s = spawn(&r.engine, json!({"prompt": "first"}));
    wait_state(&r.engine, &s, &["idle"]).await;
    r.engine.send("alice", &s, "hang", None).unwrap();
    until_working(&r.engine, &s).await;
    r.engine.fence_all();
    wait_state(&r.engine, &s, &["interrupted"]).await;
    assert!(
        matches!(r.engine.revive("alice", &s, "x"), Err(AgentError::Conflict(m)) if m.contains("not active"))
    );
    r.engine.bind(2, vec![r.root.clone()]);
    let v = r
        .engine
        .revive("alice", &s, "carry on with step two")
        .unwrap();
    assert_eq!(
        (v["attempt"].as_i64(), v["generation"].as_i64()),
        (Some(2), Some(2))
    );
    let g = wait_state(&r.engine, &s, &["idle"]).await;
    assert_eq!(g["result"], "done: carry on with step two");
    let log = r.backend.log.lock().unwrap();
    let last = log.last().unwrap();
    assert_eq!(last.1.as_deref(), Some("s-1"));
    assert!(
        last.0.contains("side effects are unknown")
            && last.0.contains("carry on with step two")
            && !last.0.contains("first"),
        "{}",
        last.0
    );
    drop(log);
    assert!(g["promptPreview"].as_str().unwrap().starts_with("first"));
}

async fn until_working(e: &Engine, id: &str) {
    wait_state(e, id, &["working"]).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_backend_that_cannot_resume_cannot_be_revived() {
    let r = rig("noresume", false);
    let s = spawn(&r.engine, json!({"prompt": "first"}));
    wait_state(&r.engine, &s, &["idle"]).await;
    r.engine.send("alice", &s, "hang", None).unwrap();
    until_working(&r.engine, &s).await;
    r.engine.fence_all();
    wait_state(&r.engine, &s, &["interrupted"]).await;
    r.engine.bind(2, vec![r.root.clone()]);
    assert!(
        matches!(r.engine.revive("alice", &s, "x"), Err(AgentError::Conflict(m)) if m.contains("cannot resume"))
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_isolated_agent_sees_the_live_workspace_and_cannot_touch_it() {
    let r = rig("iso", true);
    std::fs::write(r.root.join("a.txt"), "one\nuser edit\n").unwrap();
    std::fs::write(r.root.join("new.txt"), "untracked\n").unwrap();
    std::fs::write(r.root.join("ignored.log"), "secret\n").unwrap();
    let status_before = git(&r.root, &["status", "--porcelain"]);
    let index_before = git(&r.root, &["ls-files", "-s"]);

    let p = spawn(
        &r.engine,
        json!({"prompt": "probe:a.txt", "mode": "write", "claims": ["a.txt"], "isolation": "worktree"}),
    );
    let g = wait_state(&r.engine, &p, &["idle", "failed"]).await;
    assert_eq!(
        g["result"], "one\nuser edit\n",
        "the copy starts from the live state: {g}"
    );
    let cwd = r.backend.log.lock().unwrap()[0].2.clone();
    assert_ne!(cwd, r.root);
    assert!(
        cwd.join("new.txt").is_file() && !cwd.join("ignored.log").exists(),
        "untracked files are copied, ignored ones are not"
    );

    r.engine
        .send("alice", &p, "write:a.txt=one\nagent edit\n", None)
        .unwrap();
    wait_state(&r.engine, &p, &["working", "queued"]).await;
    let g = loop {
        let g = wait_state(&r.engine, &p, &["idle", "failed"]).await;
        if g["result"] == "wrote" {
            break g;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    };
    assert_eq!(g["worktree"]["state"], "ready");
    assert_eq!(
        g["worktree"]["changes"]["files"],
        json!([{"path": "a.txt", "status": "M", "added": 1, "removed": 1, "binary": false}])
    );

    // the user's repository: files, index and status are exactly as they were
    assert_eq!(
        std::fs::read_to_string(r.root.join("a.txt")).unwrap(),
        "one\nuser edit\n"
    );
    assert_eq!(git(&r.root, &["status", "--porcelain"]), status_before);
    assert_eq!(git(&r.root, &["ls-files", "-s"]), index_before);

    let info = r.engine.integration_info("alice", &p).unwrap();
    assert_eq!(info["baseSha"], git(&r.root, &["rev-parse", "HEAD"]).trim());
    let baseline = info["baselineTree"].as_str().unwrap();
    assert_eq!(
        git(&cwd, &["show", &format!("{baseline}:a.txt")]),
        "one\nuser edit\n"
    );
    assert!(r.engine.integration_info("bob", &p).is_err());

    // not discardable without force while the work is unintegrated
    assert!(
        matches!(r.engine.discard_worktree("alice", &p, false), Err(AgentError::Conflict(m)) if m.contains("not integrated"))
    );
    assert!(cwd.is_dir());
    let done = r.engine.mark_integrated("alice", &p).unwrap();
    assert_eq!(done["worktree"]["state"], "integrated");
    assert!(!cwd.exists());
    assert!(
        !git(&r.root, &["worktree", "list"]).contains("worktrees"),
        "the registration is gone too"
    );
    assert!(
        r.engine.integration_info("alice", &p).is_err(),
        "integrating twice is refused"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_interrupted_isolated_agent_keeps_its_copy_as_uncertain_across_restarts_and_pruning() {
    let r = rig("uncertain", true);
    let p = spawn(
        &r.engine,
        json!({"prompt": "hang", "mode": "write", "claims": ["a.txt"], "isolation": "worktree"}),
    );
    wait_state(&r.engine, &p, &["working"]).await;
    let cwd = r.backend.log.lock().unwrap()[0].2.clone();
    std::fs::write(cwd.join("a.txt"), "half done\n").unwrap();
    r.engine.fence_all();
    let g = wait_state(&r.engine, &p, &["interrupted"]).await;
    assert_eq!(g["worktree"]["state"], "uncertain");
    assert!(
        matches!(
            r.engine.integration_info("alice", &p),
            Err(AgentError::Conflict(_))
        ),
        "unsafe state is not integrable"
    );
    assert_eq!(g["worktree"]["changes"]["files"][0]["path"], "a.txt");

    drop(r.engine);
    let (e2, _) = open(&r.dir, &r.root, true, 1);
    let g = e2.get("alice", &p, false).unwrap();
    assert_eq!(g["worktree"]["state"], "uncertain");
    assert!(cwd.join("a.txt").is_file());
    assert!(matches!(
        e2.discard_worktree("alice", &p, false),
        Err(AgentError::Conflict(_))
    ));
    let d = e2.discard_worktree("alice", &p, true).unwrap();
    assert_eq!(d["worktree"]["state"], "discarded");
    assert!(!cwd.exists());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn isolation_is_refused_where_a_faithful_copy_is_impossible() {
    let r = rig("refuse", true);
    assert!(
        r.engine
            .spawn("alice", &json!({"prompt": "x", "isolation": "worktree"}))
            .is_err(),
        "read agents need no copy"
    );
    assert!(
        r.engine
            .spawn(
                "alice",
                &json!({"prompt": "x", "mode": "write", "claims": ["a"], "isolation": "bogus"})
            )
            .is_err()
    );

    // a root that is not the repository's top level
    let sub = r.root.join("sub");
    std::fs::create_dir_all(&sub).unwrap();
    r.engine.bind(1, vec![sub]);
    let p = spawn(
        &r.engine,
        json!({"prompt": "x", "mode": "write", "claims": ["a"], "isolation": "worktree"}),
    );
    let g = wait_state(&r.engine, &p, &["failed"]).await;
    assert!(g["error"].as_str().unwrap().contains("top level"), "{g}");
    assert_eq!(g["worktree"]["state"], "none");

    // a plain folder
    let plain = r.dir.join("plain");
    std::fs::create_dir_all(&plain).unwrap();
    r.engine.bind(1, vec![plain]);
    let p = spawn(
        &r.engine,
        json!({"prompt": "x", "mode": "write", "claims": ["a"], "isolation": "worktree"}),
    );
    assert!(
        wait_state(&r.engine, &p, &["failed"]).await["error"]
            .as_str()
            .unwrap()
            .contains("not a Git repository")
    );

    // unresolved conflicts
    r.engine.bind(1, vec![r.root.clone()]);
    git(&r.root, &["checkout", "-q", "-b", "other"]);
    std::fs::write(r.root.join("a.txt"), "other\n").unwrap();
    git(&r.root, &["commit", "-qam", "other"]);
    git(&r.root, &["checkout", "-q", "main"]);
    std::fs::write(r.root.join("a.txt"), "main\n").unwrap();
    git(&r.root, &["commit", "-qam", "main"]);
    let _ = Command::new("git")
        .args(["merge", "other"])
        .current_dir(&r.root)
        .output();
    let p = spawn(
        &r.engine,
        json!({"prompt": "x", "mode": "write", "claims": ["a"], "isolation": "worktree"}),
    );
    assert!(
        wait_state(&r.engine, &p, &["failed"]).await["error"]
            .as_str()
            .unwrap()
            .contains("unresolved merge conflicts")
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_editor_monitor_offers_revival_only_where_it_can_work_and_can_act_on_any_agent() {
    for (resumable, name) in [(true, "mon-yes"), (false, "mon-no")] {
        let r = rig(name, resumable);
        let s = spawn(&r.engine, json!({"prompt": "first"}));
        wait_state(&r.engine, &s, &["idle"]).await;
        r.engine.send("alice", &s, "hang", None).unwrap();
        until_working(&r.engine, &s).await;
        r.engine.fence_all();
        wait_state(&r.engine, &s, &["interrupted"]).await;
        let row = |e: &Engine| {
            e.monitor().unwrap()["agents"]
                .as_array()
                .unwrap()
                .iter()
                .find(|a| a["agentId"] == s.as_str())
                .cloned()
                .unwrap()
        };
        assert_eq!(row(&r.engine)["resumable"], json!(resumable), "{name}");
        assert!(
            row(&r.engine)["sessionRef"].is_null(),
            "the session reference never leaves the engine"
        );
        if resumable {
            r.engine.bind(2, vec![r.root.clone()]);
            let v = r.engine.monitor_revive(&s, "carry on").unwrap();
            assert_eq!(v["attempt"], 2);
            wait_state(&r.engine, &s, &["idle"]).await;
            assert_eq!(
                row(&r.engine)["resumable"],
                json!(false),
                "a live agent is not revivable"
            );
        } else {
            assert!(matches!(
                r.engine.monitor_revive(&s, "carry on"),
                Err(AgentError::Conflict(_))
            ));
        }
    }

    // a copy can be inspected and discarded by the editor user without owning the agent
    let r = rig("mon-copy", true);
    let p = spawn(
        &r.engine,
        json!({"prompt": "write:a.txt=changed\n", "mode": "write", "claims": ["a.txt"], "isolation": "worktree"}),
    );
    wait_state(&r.engine, &p, &["idle"]).await;
    let w = r.engine.monitor_worktree(&p).unwrap();
    assert_eq!(w["state"], "ready");
    assert!(Path::new(w["path"].as_str().unwrap()).is_dir());
    assert_eq!(w["changes"]["files"][0]["path"], "a.txt");
    assert!(matches!(
        r.engine.monitor_discard(&p, false),
        Err(AgentError::Conflict(_))
    ));
    assert_eq!(
        r.engine.monitor_discard(&p, true).unwrap()["worktree"]["state"],
        "discarded"
    );
    assert!(r.engine.monitor_worktree(&p).is_err());
}
