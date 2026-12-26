//! Fan-out advice, the parent-child graph, Tasks handles and completion races of managed agents, through the REAL
//! gateway (MCP dispatcher, HubBackend, manager, runtime). Only "driver + tab" is the labelled `ScriptedSeam` double.
#![allow(missing_docs, clippy::await_holding_lock)]

mod common;
mod managed_support;

use managed_support::*;
use serde_json::{Value, json};
use std::sync::atomic::Ordering;

async fn setup(name: &'static str, max_agents: u64) -> (Harness, ScriptedSeam, Mcp) {
    let seam = ScriptedSeam::new();
    let mut opts = Opts::new(name, seam.seams(fast_policy()));
    opts.configure = json!({"maxAgents": max_agents});
    let h = harness(opts).await;
    let parent = h.local_mcp().init().await;
    (h, seam, parent)
}

fn complete_args(body: &str) -> Value {
    json!({"status": "completed", "summary": "reviewed", "resultMarkdown": body})
}

async fn other_principal(h: &Harness) -> Mcp {
    h.ingress_as("tunnel:other", "openai-tunnel")
        .await
        .init()
        .await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn two_independent_children_report_attributed_results_from_their_own_sessions() {
    let (h, seam, parent) = setup("f-two", 4).await;
    let a = spawn_and_claim(&h, &seam, &parent, 0, json!({})).await;
    let b = spawn_and_claim(&h, &seam, &parent, 1, json!({})).await;
    assert_ne!(a.id, b.id);
    assert_ne!(
        a.mcp.session, b.mcp.session,
        "each child has its own session"
    );

    // Each child works through its own bound session: the host sees each call attributed to its own agent.
    assert!(!is_error(
        &a.mcp.call("read_file", json!({"path": "a.rs"})).await
    ));
    assert!(!is_error(
        &b.mcp.call("read_file", json!({"path": "b.rs"})).await
    ));
    {
        let exec = h.log.exec.lock().unwrap();
        for (path, agent) in [("a.rs", &a.id), ("b.rs", &b.id)] {
            let call = exec
                .iter()
                .find(|p| p["tool"] == "read_file" && p["args"]["path"] == path)
                .unwrap();
            assert_eq!(call["agentId"], agent.as_str(), "{path} is attributed");
        }
    }
    // The call history attributes each child call to its own agent and attempt, from the gateway's own knowledge.
    for _ in 0..60 {
        let l = h
            .ipc(
                "trace.list",
                json!({"scope": "all", "tool": "read_file", "limit": 20}),
            )
            .await;
        if l["calls"]
            .as_array()
            .is_some_and(|c| c.len() >= 2 && c.iter().all(|x| x["status"] == "completed"))
        {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    let l = h
        .ipc(
            "trace.list",
            json!({"scope": "all", "tool": "read_file", "limit": 20}),
        )
        .await;
    let rows = l["calls"].as_array().unwrap();
    for agent in [&a.id, &b.id] {
        let row = rows
            .iter()
            .find(|c| c["agentId"] == agent.as_str())
            .unwrap_or_else(|| panic!("no trace row for {agent}: {l}"));
        assert_eq!(row["attempt"], 1);
    }
    assert_eq!(
        rows.iter().filter(|c| c["agentId"].is_string()).count(),
        2,
        "counted once each"
    );
    // A child cannot report for the other one: completion is bound to the calling session.
    assert!(!is_error(
        &a.mcp
            .call("agent_complete", complete_args("# review of A"))
            .await
    ));
    assert!(!is_error(
        &b.mcp
            .call("agent_complete", complete_args("# review of B"))
            .await
    ));

    for (child, body) in [(&a, "# review of A"), (&b, "# review of B")] {
        let w = parent
            .call(
                "agent_poll",
                json!({"agentIds": [child.id], "timeoutMs": 5000}),
            )
            .await;
        assert!(!is_error(&w), "{}", text(&w));
        let s = structured(&w)["agents"][0].clone();
        assert_eq!(s["agentId"], child.id.as_str());
        assert_eq!(s["resultMarkdown"], body);
        assert_eq!(s["provenance"], "child-attested");
        assert_eq!(s["result"]["attempt"], 1);
        assert!(s["resultHistory"].as_array().unwrap().is_empty());
        assert!(text(&w).contains("CHILD-ATTESTED"));
    }
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn one_poll_covers_every_agent_and_says_when_to_poll_again() {
    let (h, seam, parent) = setup("f-poll", 4).await;
    let a = spawn_and_claim(&h, &seam, &parent, 0, json!({})).await;
    let b = spawn_and_claim(&h, &seam, &parent, 1, json!({})).await;
    let ids = json!([a.id, b.id, a.id]);

    // Nothing is over: the call waits for its time, lists both once, and tells the model to call again.
    let w = parent
        .call("agent_poll", json!({"agentIds": ids, "timeoutMs": 1000}))
        .await;
    assert!(!is_error(&w), "{}", text(&w));
    let s = structured(&w);
    assert_eq!(s["agents"].as_array().unwrap().len(), 2);
    assert_eq!(
        (
            s["allDone"].clone(),
            s["pending"].clone(),
            s["timedOut"].clone()
        ),
        (json!(false), json!(2), json!(true))
    );
    assert!(text(&w).contains("NOT FINISHED") && text(&w).contains(&b.id));

    // One agent ends while the call waits: the call returns at once with the other still pending.
    let report = complete_args("# review of A");
    let (done, w) = tokio::join!(
        async {
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
            a.mcp.call("agent_complete", report).await
        },
        parent.call("agent_poll", json!({"agentIds": ids, "timeoutMs": 20000})),
    );
    assert!(!is_error(&done), "{}", text(&done));
    let s = structured(&w);
    assert_eq!(s["timedOut"], false);
    assert_eq!(s["allDone"], false);
    assert_eq!(s["pendingIds"], json!([b.id]));
    assert_eq!(s["agents"][0]["resultMarkdown"], "# review of A");

    // Polling again does not return at once for the agent that is over already: it waits for the other.
    let t = std::time::Instant::now();
    let w = parent
        .call("agent_poll", json!({"agentIds": ids, "timeoutMs": 1000}))
        .await;
    assert!(t.elapsed() >= std::time::Duration::from_millis(900));
    assert_eq!(structured(&w)["timedOut"], true);

    let r = b
        .mcp
        .call("agent_complete", complete_args("# review of B"))
        .await;
    assert!(!is_error(&r), "{}", text(&r));
    let w = parent
        .call("agent_poll", json!({"agentIds": ids, "timeoutMs": 5000}))
        .await;
    let s = structured(&w);
    assert_eq!(
        (s["allDone"].clone(), s["pending"].clone()),
        (json!(true), json!(0))
    );
    assert!(!text(&w).contains("NOT FINISHED"));
    assert_eq!(s["agents"][1]["resultMarkdown"], "# review of B");

    // An id that is not the caller's own is refused like an unknown one.
    let r = parent
        .call(
            "agent_poll",
            json!({"agentIds": [a.id, "magent-0000000000000000"]}),
        )
        .await;
    assert!(is_error(&r), "{}", text(&r));
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_graph_is_a_tree_for_its_owner_and_nothing_for_anybody_else() {
    let (h, seam, parent) = setup("f-tree", 4).await;
    let root = spawn_and_claim(&h, &seam, &parent, 0, json!({})).await;
    let x = spawn_and_claim(&h, &seam, &parent, 1, json!({"parentId": root.id})).await;
    let y = spawn_and_claim(&h, &seam, &parent, 2, json!({"parentId": root.id})).await;
    assert!(!is_error(
        &x.mcp.call("agent_complete", complete_args("# x")).await
    ));

    let list = parent.call("agent_list", json!({"tree": true})).await;
    assert!(!is_error(&list), "{}", text(&list));
    let forest = structured(&list)["managedTree"].as_array().unwrap().clone();
    assert_eq!(forest.len(), 1);
    let top = &forest[0];
    assert_eq!(top["id"], root.id.as_str());
    assert_eq!(top["depth"], 0);
    assert_eq!(top["backend"], "chatgpt-web");
    assert_eq!(top["lifecycle"], "working");
    let kids = top["children"].as_array().unwrap();
    assert_eq!(kids.len(), 2);
    let kid = |id: &str| kids.iter().find(|k| k["id"] == id).unwrap();
    for node in [kid(&x.id), kid(&y.id)] {
        assert_eq!(node["depth"], 1);
        assert_eq!(node["parentId"], root.id.as_str());
        assert_eq!(node["attempt"], 1);
        assert!(node["revision"].is_number());
        assert!(node["progress"].is_object());
        assert!(node["children"].as_array().unwrap().is_empty());
    }
    assert_eq!(kid(&x.id)["result"]["provenance"], "child-attested");
    assert!(kid(&y.id)["result"].is_null());
    assert_eq!(
        structured(&list)["managedAgents"].as_array().unwrap().len(),
        3,
        "the flat list stays"
    );

    // agent_get shows the place in the graph from both sides.
    let g = parent.call("agent_get", json!({"agentId": root.id})).await;
    assert_eq!(structured(&g)["children"].as_array().unwrap().len(), 2);
    assert!(structured(&g)["parent"].is_null());
    let g = parent.call("agent_get", json!({"agentId": x.id})).await;
    assert_eq!(structured(&g)["depth"], 1);
    assert_eq!(structured(&g)["parent"]["id"], root.id.as_str());

    // A foreign principal sees none of it, and a guessed parentId is indistinguishable from a missing one.
    let other = other_principal(&h).await;
    let l = other.call("agent_list", json!({"tree": true})).await;
    assert!(structured(&l)["managedTree"].as_array().unwrap().is_empty());
    let g = other.call("agent_get", json!({"agentId": root.id})).await;
    assert!(is_error(&g));
    let (guessed, _) = spawn_agent(&other, "adopt", json!({"parentId": root.id})).await;
    let (missing, _) = spawn_agent(
        &other,
        "adopt",
        json!({"parentId": "magent-ffffffffffffffff"}),
    )
    .await;
    assert!(is_error(&guessed) && is_error(&missing));
    assert_eq!(text(&guessed), text(&missing));
    assert_eq!(seam.count(), 3, "nothing was started for the foreigner");

    // One child level only: a grandchild is refused, and a child can start nothing.
    let (grand, _) = spawn_agent(&parent, "grandchild", json!({"parentId": x.id})).await;
    assert!(is_error(&grand), "{}", text(&grand));
    assert_eq!(seam.count(), 3);
    for tool in ["agent_spawn", "agent_fanout", "agent_list"] {
        let args = if tool == "agent_spawn" {
            json!({"provider": "chatgpt-web", "automation": "unattended", "prompt": "more"})
        } else {
            json!({})
        };
        assert!(is_error(&y.mcp.call(tool, args).await), "{tool}");
    }
    assert_eq!(seam.count(), 3);
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_cancelled_parent_leaves_no_child_with_authority() {
    let (h, seam, parent) = setup("f-orphan", 4).await;
    let root = spawn_and_claim(&h, &seam, &parent, 0, json!({})).await;
    let x = spawn_and_claim(&h, &seam, &parent, 1, json!({"parentId": root.id})).await;
    let y = spawn_and_claim(&h, &seam, &parent, 2, json!({"parentId": root.id})).await;
    assert!(!is_error(
        &x.mcp.call("read_file", json!({"path": "a.rs"})).await
    ));

    let r = parent
        .call("agent_cancel", json!({"agentId": root.id}))
        .await;
    assert!(!is_error(&r), "{}", text(&r));
    for c in [&root, &x, &y] {
        h.wait_state(&c.id, &["cancelled"]).await;
        assert!(
            c.launch.cancelled.load(Ordering::SeqCst),
            "{} tab closed",
            c.id
        );
    }
    assert_eq!(
        h.managed_get(&x.id).await["statusReason"],
        "cancelled_with_parent"
    );
    // The fenced children can call nothing and cannot complete; no completion exists.
    let before = h.log.count("read_file");
    for c in [&x, &y] {
        assert!(is_error(
            &c.mcp.call("read_file", json!({"path": "a.rs"})).await
        ));
        assert!(is_error(
            &c.mcp.call("agent_complete", complete_args("# late")).await
        ));
        assert!(h.managed_get(&c.id).await["result"].is_null());
    }
    assert_eq!(h.log.count("read_file"), before);
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn advice_serialises_overlapping_writes_and_starts_nothing() {
    let (h, seam, parent) = setup("f-advice", 2).await;
    let r = parent
        .call(
            "agent_fanout",
            json!({"tasks": [
                {"id": "a", "title": "A", "reads": ["README.md"], "writes": ["src/a.rs"]},
                {"id": "b", "title": "B", "writes": ["src"]},
                {"id": "c", "title": "C", "writes": ["docs/x.md"]}
            ]}),
        )
        .await;
    assert!(!is_error(&r), "{}", text(&r));
    let s = structured(&r);
    assert_eq!(s["mode"], "auto");
    assert_eq!(s["advisoryOnly"], true);
    let advice = &s["advice"];
    assert_eq!(advice["batches"], json!([["a", "c"], ["b"]]));
    assert_eq!(
        advice["conflicts"],
        json!([{"a": "a", "b": "b", "paths": ["src"]}])
    );
    assert_eq!(advice["shouldSplit"], true);
    assert_eq!(advice["maxChildren"], 2);
    let cap = &s["capacity"];
    assert_eq!(cap["available"], true);
    assert_eq!(cap["backend"]["maxAgents"], 2);
    assert_eq!(cap["backend"]["readiness"], "unchecked");
    assert_eq!(cap["perParent"]["maxChildren"], 8);
    assert_eq!(cap["depth"]["childrenAllowed"], true);
    assert_eq!(cap["depth"]["grandchildrenAllowed"], false);
    assert_eq!(cap["effectiveParallel"], 2);

    // Writes to the same file can only run one after another.
    let r = parent
        .call(
            "agent_fanout",
            json!({"tasks": [
                {"id": "x", "writes": ["src/lib.rs"]}, {"id": "y", "writes": ["src/lib.rs"]}
            ]}),
        )
        .await;
    let advice = &structured(&r)["advice"];
    assert_eq!(advice["batches"], json!([["x"], ["y"]]));
    assert_eq!(advice["shouldSplit"], false);

    // Bad input is refused, not guessed at.
    let dup = parent
        .call("agent_fanout", json!({"tasks": [{"id": "a"}, {"id": "a"}]}))
        .await;
    assert!(is_error(&dup));

    // Advice only: no agent exists, nothing was started, no approval was asked.
    assert_eq!(seam.count(), 0);
    assert!(h.log.prompts.lock().unwrap().is_empty());
    let list = parent.call("agent_list", json!({})).await;
    assert!(
        structured(&list)["managedAgents"]
            .as_array()
            .unwrap()
            .is_empty()
    );

    // Readiness shows once it was checked; a missing prerequisite zeroes the capacity.
    h.ipc("managed.check", json!({})).await;
    let r = parent.call("agent_fanout", json!({})).await;
    assert_eq!(structured(&r)["capacity"]["backend"]["readiness"], "ready");
    h.ipc("managed.configure", json!({"enabled": false})).await;
    let r = parent
        .call("agent_fanout", json!({"tasks": [{"id": "p"}, {"id": "q"}]}))
        .await;
    assert_eq!(structured(&r)["capacity"]["available"], false);
    assert_eq!(structured(&r)["capacity"]["effectiveParallel"], 0);
    assert_eq!(structured(&r)["advice"]["shouldSplit"], false);
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn fanout_modes_are_configured_in_place_and_overridden_only_transiently() {
    let (h, _seam, parent) = setup("f-modes", 4).await;
    let other = other_principal(&h).await;
    let tasks = json!([{"id": "a", "writes": ["a"]}, {"id": "b", "writes": ["b"]}]);

    let s = |r: &Value| structured(r).clone();
    let r = s(&parent.call("agent_fanout", json!({})).await);
    assert_eq!(
        (r["mode"].as_str(), r["source"].as_str()),
        (Some("auto"), Some("config"))
    );

    // The configured mode lives in the managed config; a bad one is refused.
    let bad = h
        .win
        .request("managed.configure", json!({"fanoutMode": "bogus"}))
        .await;
    assert!(bad.error.is_some());
    let status = h
        .ipc("managed.configure", json!({"fanoutMode": "conservative"}))
        .await;
    assert_eq!(status["config"]["fanoutMode"], "conservative");
    let r = s(&parent.call("agent_fanout", json!({"tasks": tasks})).await);
    assert_eq!(r["mode"], "conservative");
    assert_eq!(
        r["advice"]["shouldSplit"], false,
        "conservative skips writers"
    );

    // `off` is a transient override of this caller: guidance is silent, every agent tool stays.
    let r = s(&parent
        .call("agent_fanout", json!({"mode": "off", "tasks": tasks}))
        .await);
    assert_eq!(
        (r["mode"].as_str(), r["source"].as_str()),
        (Some("off"), Some("override"))
    );
    assert_eq!(r["proactiveGuidance"], false);
    assert_eq!(r["configuredMode"], "conservative");
    assert_eq!(r["advice"]["shouldSplit"], false);
    assert!(r["advice"]["reasons"].to_string().contains("fanout is off"));
    assert!(!is_error(&parent.call("agent_list", json!({})).await));
    let tools = h
        .running
        .mcp
        .registry()
        .tools()
        .map(|t| t.name.clone())
        .collect::<Vec<_>>();
    assert!(
        [
            "agent_spawn",
            "agent_list",
            "agent_get",
            "agent_poll",
            "agent_send",
            "agent_cancel"
        ]
        .iter()
        .all(|t| tools.iter().any(|n| n == t))
    );

    // Another principal is not affected; the override is not persisted.
    let r = s(&other.call("agent_fanout", json!({})).await);
    assert_eq!(
        (r["mode"].as_str(), r["source"].as_str()),
        (Some("conservative"), Some("config"))
    );
    let stored: Value =
        serde_json::from_slice(&std::fs::read(h.dir.join("managed/config.json")).unwrap()).unwrap();
    assert_eq!(stored["fanoutMode"], "conservative");

    // A stronger override applies to its caller only, and reset removes it.
    let r = s(&parent
        .call(
            "agent_fanout",
            json!({"mode": "aggressive", "tasks": tasks}),
        )
        .await);
    assert_eq!(r["advice"]["shouldSplit"], true);
    assert_eq!(
        s(&other.call("agent_fanout", json!({})).await)["mode"],
        "conservative"
    );
    let r = s(&parent.call("agent_fanout", json!({"mode": "reset"})).await);
    assert_eq!(
        (r["mode"].as_str(), r["override"].is_null()),
        (Some("conservative"), true)
    );

    // A restart forgets the override and keeps the configuration.
    parent.call("agent_fanout", json!({"mode": "off"})).await;
    let dir = h.dir.clone();
    h.shutdown().await;
    let seam2 = ScriptedSeam::new();
    let h2 = harness_in(dir, Opts::new("f-modes", seam2.seams(fast_policy()))).await;
    let parent2 = h2.local_mcp().init().await;
    // Operation ids are process-id based, and this test process is the "old" one too: step past the ids the first
    // gateway recorded in the shared state directory.
    let mut raw = parent2.call("agent_fanout", json!({})).await;
    for _ in 0..500 {
        if !is_error(&raw) {
            break;
        }
        assert!(text(&raw).contains("duplicate operation id"), "{raw}");
        raw = parent2.call("agent_fanout", json!({})).await;
    }
    assert!(!is_error(&raw), "{raw}");
    let r = s(&raw);
    assert_eq!(
        (r["mode"].as_str(), r["source"].as_str()),
        (Some("conservative"), Some("config"))
    );
    h2.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn repeated_agent_send_starts_one_follow_up() {
    let (h, seam, parent) = setup("f-send", 4).await;
    let c = spawn_and_claim(&h, &seam, &parent, 0, json!({})).await;
    assert!(!is_error(
        &c.mcp.call("agent_complete", complete_args("# one")).await
    ));
    h.wait_state(&c.id, &["idle"]).await;

    let send = |m: &str| parent.call("agent_send", json!({"agentId": c.id, "message": m}));
    let (first, second) = tokio::join!(send("next A"), send("next B"));
    assert_eq!(
        [&first, &second].iter().filter(|r| !is_error(r)).count(),
        1,
        "exactly one follow-up wins: {} / {}",
        text(&first),
        text(&second)
    );
    until(
        || c.launch.followups.lock().unwrap().len() == 1,
        "the follow-up reaches the chat",
    )
    .await;
    let third = send("next C").await;
    assert!(
        is_error(&third),
        "a working agent takes no second follow-up"
    );
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    assert_eq!(c.launch.followups.lock().unwrap().len(), 1);
    assert_eq!(seam.count(), 1);
    assert_eq!(h.managed_get(&c.id).await["turn"], 2);
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn tasks_are_the_same_state_machine_and_a_stale_handle_cannot_touch_a_newer_turn() {
    let (h, seam, parent) = setup("f-tasks", 4).await;
    // A client without the Tasks extension gets the ordinary result.
    let (plain, plain_id) = spawn_agent(&parent, "plain", json!({})).await;
    assert!(!is_error(&plain));
    assert!(structured(&plain).get("_task").is_none());
    assert!(plain["result"].get("taskId").is_none());
    seam.launch(0).await;

    // A client with it gets a durable handle that already names a persisted agent.
    let tasks = h.local_mcp();
    let r = tasks
        .call_with_tasks(
            "agent_spawn",
            json!({"provider": "chatgpt-web", "automation": "unattended", "prompt": "Review src"}),
        )
        .await;
    assert_eq!(r["result"]["resultType"], "task", "{r}");
    let task_id = r["result"]["taskId"].as_str().unwrap().to_owned();
    let (id, turn) = task_id.split_once('.').unwrap();
    assert_eq!(turn, "1");
    assert_eq!(
        h.managed_get(id).await["state"],
        "starting",
        "the agent exists before the reply"
    );

    // Claim and finish turn 1.
    let launch = seam.launch(1).await;
    let (_, token) = launch.credentials();
    let child = h
        .ingress_as("tunnel:child", "openai-tunnel")
        .await
        .init()
        .await;
    assert!(!is_error(
        &child
            .call("agent_claim", json!({"agentId": id, "claimToken": token}))
            .await
    ));
    let t = tasks.task_call("tasks/get", &task_id).await;
    assert_eq!(t["result"]["status"], "working", "{t}");
    assert!(!is_error(
        &child
            .call("agent_complete", complete_args("# turn one"))
            .await
    ));
    h.wait_state(id, &["idle"]).await;
    let t = tasks.task_call("tasks/get", &task_id).await;
    assert_eq!(t["result"]["status"], "completed");
    assert_eq!(
        t["result"]["result"]["structuredContent"]["resultMarkdown"],
        "# turn one"
    );

    // The follow-up is turn 2; the new handle comes with the reply.
    let sent = tasks
        .call_with_tasks(
            "agent_send",
            json!({"agentId": id, "message": "and tests?"}),
        )
        .await;
    assert_eq!(sent["result"]["taskId"], format!("{id}.2"), "{sent}");
    until(
        || launch.followups.lock().unwrap().len() == 1,
        "follow-up typed",
    )
    .await;

    // The stale snapshot still reads as what turn 1 produced but can neither update nor cancel anything.
    let old = tasks.task_call("tasks/get", &task_id).await;
    assert_eq!(old["result"]["status"], "completed");
    assert_eq!(
        old["result"]["result"]["structuredContent"]["resultMarkdown"],
        "# turn one"
    );
    for method in ["tasks/update", "tasks/cancel"] {
        let r = tasks.task_call(method, &task_id).await;
        assert!(r.get("error").is_some(), "{method}: {r}");
    }
    assert_eq!(
        h.managed_get(id).await["state"],
        "working",
        "the newer turn is untouched"
    );
    assert!(!launch.cancelled.load(Ordering::SeqCst));
    // Unknown, malformed and foreign handles are all the same "unknown task".
    let other = other_principal(&h).await;
    let bare = tasks.task_call("tasks/get", id).await;
    assert_eq!(
        bare["result"]["status"], "working",
        "a bare id is the current turn"
    );
    let unknown = tasks
        .task_call("tasks/get", "magent-ffffffffffffffff.1")
        .await;
    let foreign = other.task_call("tasks/get", &format!("{id}.2")).await;
    let future = tasks.task_call("tasks/get", &format!("{id}.9")).await;
    let junk = tasks.task_call("tasks/get", &format!("{id}.x")).await;
    for r in [&unknown, &foreign, &future, &junk] {
        assert_eq!(r["error"]["message"], "unknown task", "{r}");
    }

    // The current handle cancels through the same fence-first path as agent_cancel.
    let current = format!("{id}.2");
    assert!(
        tasks
            .task_call("tasks/cancel", &current)
            .await
            .get("error")
            .is_none()
    );
    h.wait_state(id, &["cancelled"]).await;
    assert!(launch.cancelled.load(Ordering::SeqCst));
    assert_eq!(
        tasks.task_call("tasks/get", &current).await["result"]["status"],
        "cancelled"
    );
    let _ = plain_id;
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn duplicates_retries_and_cancels_race_to_exactly_one_outcome() {
    let (h, seam, parent) = setup("f-race", 4).await;

    // The same idempotency key from two racing spawns is one agent, one chat.
    let key = json!({"idempotencyKey": "spawn-once-1"});
    let ((r1, id1), (r2, id2)) = tokio::join!(
        spawn_agent(&parent, "once", key.clone()),
        spawn_agent(&parent, "once", key.clone())
    );
    // The envelope refuses the repeat of a dispatched key (and the manager would return the same agent anyway).
    assert_eq!(
        [&r1, &r2].iter().filter(|r| !is_error(r)).count(),
        1,
        "{} / {}",
        text(&r1),
        text(&r2)
    );
    let loser = if is_error(&r1) { &r1 } else { &r2 };
    assert!(text(loser).contains("idempotency key"), "{}", text(loser));
    let id1 = if is_error(&r1) { id2 } else { id1 };
    let launch = seam.launch(0).await;
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert_eq!(seam.count(), 1);

    // Two sessions racing for one claim token: one binds, the other gets the generic rejection.
    let (_, token) = launch.credentials();
    let (s1, s2) = (
        h.ingress_as("tunnel:child", "openai-tunnel")
            .await
            .init()
            .await,
        h.ingress_as("tunnel:child", "openai-tunnel")
            .await
            .init()
            .await,
    );
    let claim = json!({"agentId": id1, "claimToken": token});
    let (c1, c2) = tokio::join!(
        s1.call("agent_claim", claim.clone()),
        s2.call("agent_claim", claim)
    );
    assert_eq!([&c1, &c2].iter().filter(|r| !is_error(r)).count(), 1);
    let (winner, loser) = if is_error(&c1) {
        (&s2, &s1)
    } else {
        (&s1, &s2)
    };
    // The loser is an ordinary session: it has no child authority and cannot report for the agent.
    assert!(is_error(
        &loser
            .call("agent_complete", complete_args("# usurped"))
            .await
    ));

    // Racing identical completions are one completion; racing different ones, a single winner.
    let (a, b) = tokio::join!(
        winner.call("agent_complete", complete_args("# same")),
        winner.call("agent_complete", complete_args("# same"))
    );
    // Whether the second one is answered as an idempotent repeat or refused because the turn already ended depends on
    // timing; either way exactly one completion exists.
    assert!(!is_error(&a) || !is_error(&b));
    let v = h.wait_state(&id1, &["idle"]).await;
    assert_eq!(v["result"]["resultMarkdown"], "# same");
    assert!(v["resultHistory"].as_array().unwrap().is_empty());

    let c = spawn_and_claim(&h, &seam, &parent, 1, json!({})).await;
    let (a, b) = tokio::join!(
        c.mcp.call("agent_complete", complete_args("# first")),
        c.mcp.call("agent_complete", complete_args("# second"))
    );
    assert_eq!(
        [&a, &b].iter().filter(|r| !is_error(r)).count(),
        1,
        "{} / {}",
        text(&a),
        text(&b)
    );
    let winning = if is_error(&a) { "# second" } else { "# first" };
    let w = parent
        .call("agent_poll", json!({"agentIds": [c.id], "timeoutMs": 5000}))
        .await;
    let w = structured(&w)["agents"][0].clone();
    assert_eq!(w["resultMarkdown"], winning);
    assert!(w["resultHistory"].as_array().unwrap().is_empty());

    // A cancel racing a completion ends cancelled with at most that one recorded completion; nothing completes later.
    let d = spawn_and_claim(&h, &seam, &parent, 2, json!({})).await;
    let (done, cancelled) = tokio::join!(
        d.mcp.call("agent_complete", complete_args("# raced")),
        parent.call("agent_cancel", json!({"agentId": d.id}))
    );
    assert!(!is_error(&cancelled), "{}", text(&cancelled));
    let v = h.wait_state(&d.id, &["cancelled"]).await;
    assert!(v["resultHistory"].as_array().unwrap().is_empty());
    assert!(v["result"].is_null() || v["result"]["resultMarkdown"] == "# raced");
    if is_error(&done) {
        assert!(v["result"].is_null(), "a refused completion left nothing");
    }
    assert!(is_error(
        &d.mcp.call("agent_complete", complete_args("# after")).await
    ));
    assert_eq!(h.managed_get(&d.id).await["result"], v["result"]);
    h.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_empty_report_is_refused_and_the_agent_keeps_working() {
    let (h, seam, parent) = setup("f-empty", 4).await;
    let c = spawn_and_claim(&h, &seam, &parent, 0, json!({})).await;
    for args in [
        json!({"status": "completed", "summary": "done", "resultMarkdown": ""}),
        json!({"status": "completed", "summary": "done"}),
        json!({"status": "completed", "summary": "done", "resultMarkdown": "  \n"}),
        json!({"status": "completed", "summary": "   ", "resultMarkdown": "# body"}),
    ] {
        assert!(
            is_error(&c.mcp.call("agent_complete", args.clone()).await),
            "{args}"
        );
    }
    let v = h.managed_get(&c.id).await;
    assert_eq!(v["state"], "working");
    assert!(v["result"].is_null());
    let w = parent
        .call("agent_poll", json!({"agentIds": [c.id], "timeoutMs": 1000}))
        .await;
    assert_eq!(
        structured(&w)["timedOut"],
        true,
        "an empty report is not a completion"
    );
    assert_eq!(structured(&w)["allDone"], false);
    assert_eq!(structured(&w)["pendingIds"], json!([c.id]));
    assert!(text(&w).contains("NOT FINISHED"), "{}", text(&w));

    // An honest partial outcome with only a summary is accepted and labelled as such.
    let r = c
        .mcp
        .call(
            "agent_complete",
            json!({"status": "partial", "summary": "ran out of time"}),
        )
        .await;
    assert!(!is_error(&r), "{}", text(&r));
    let w = parent
        .call("agent_poll", json!({"agentIds": [c.id], "timeoutMs": 5000}))
        .await;
    assert_eq!(structured(&w)["allDone"], true);
    assert_eq!(structured(&w)["agents"][0]["status"], "partial");
    assert_eq!(structured(&w)["agents"][0]["summary"], "ran out of time");
    h.shutdown().await;
}
