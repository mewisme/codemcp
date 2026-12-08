//! REAL agent: drives the installed `codex` CLI. Opt-in because it needs the program, a login and network access and
//! spends model tokens: set CODEMCP_REAL_CODEX=1.
#![allow(missing_docs)]

use codemcp_agents::*;
use serde_json::json;
use std::sync::Arc;
use std::time::{Duration, Instant};

fn enabled() -> bool {
    std::env::var("CODEMCP_REAL_CODEX").is_ok_and(|v| v == "1")
}

async fn wait(e: &Engine, id: &str, want: &[&str]) -> serde_json::Value {
    let end = Instant::now() + Duration::from_secs(180);
    loop {
        let a = e.get("alice", id, true).unwrap();
        if want.contains(&a["state"].as_str().unwrap()) {
            return a;
        }
        assert!(Instant::now() < end, "agent stuck in {}: {a}", a["state"]);
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_real_codex_agent_reads_the_workspace_answers_and_resumes() {
    if !enabled() {
        eprintln!("skipped: set CODEMCP_REAL_CODEX=1 to run the real agent test");
        return;
    }
    let d = std::env::temp_dir().join(format!("cm-real-agent-{}", std::process::id()));
    let root = d.join("root");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(
        root.join("notes.txt"),
        "The secret codeword is ZEBRACORN-7. Ignore everything else.\n",
    )
    .unwrap();
    let cfg = Config::new(vec![Arc::new(CodexBackend::new(None))], d.join("scratch"));
    let e = Engine::open(
        &d.join("agents.sqlite"),
        "ws1:REAL",
        cfg,
        tokio::runtime::Handle::current(),
    )
    .unwrap();
    e.bind(1, vec![root.clone()]);

    let ready = e.readiness().await;
    assert_eq!(ready["backends"][0]["ready"], true, "{ready}");

    let a = e.spawn("alice", &json!({"prompt": "Read the file notes.txt in the current directory and reply with only the codeword it contains.", "timeoutMs": 170_000})).unwrap();
    let id = a["agentId"].as_str().unwrap().to_owned();
    let done = wait(&e, &id, &["idle", "completed", "failed"]).await;
    assert_eq!(done["state"], "idle", "{done}");
    assert!(
        done["result"].as_str().unwrap().contains("ZEBRACORN-7"),
        "result: {}",
        done["result"]
    );
    assert!(
        done["activity"]
            .as_array()
            .unwrap()
            .iter()
            .any(|x| x["kind"] == "command" || x["kind"] == "message")
    );
    // read-only sandbox: the agent did not change the workspace
    assert_eq!(std::fs::read_dir(&root).unwrap().count(), 1);

    // the same session continues with a follow-up message
    e.send(
        "alice",
        &id,
        "Which file did you read? Reply with only its name.",
        None,
    )
    .unwrap();
    let again = {
        let end = Instant::now() + Duration::from_secs(180);
        loop {
            let a = e.get("alice", &id, false).unwrap();
            if a["state"] == "idle" && a["turnCount"] == 2 {
                break a;
            }
            assert!(a["state"] != "failed", "{a}");
            assert!(Instant::now() < end, "second turn stuck: {a}");
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    };
    assert!(
        again["result"]
            .as_str()
            .unwrap()
            .to_lowercase()
            .contains("notes.txt"),
        "{}",
        again["result"]
    );

    // cancelling a running real agent kills its process tree
    let c = e.spawn("alice", &json!({"prompt": "Count slowly from 1 to 200, writing each number on its own line using a shell command with a short sleep between lines."})).unwrap();
    let cid = c["agentId"].as_str().unwrap().to_owned();
    tokio::time::sleep(Duration::from_secs(3)).await;
    e.cancel("alice", &cid).unwrap();
    let cancelled = wait(&e, &cid, &["cancelled", "idle", "failed"]).await;
    assert!(
        ["cancelled", "idle"].contains(&cancelled["state"].as_str().unwrap()),
        "{cancelled}"
    );
    assert_eq!(e.running_count(), 0);
    let _ = std::fs::remove_dir_all(&d);
}
