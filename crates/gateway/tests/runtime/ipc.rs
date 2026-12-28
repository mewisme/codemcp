//! Gateway behaviour over the real IPC transport: authentication, exclusive activation, fencing, handoff.
#![allow(missing_docs)]

use crate::common::*;
use codemcp_gateway::run::StartError;
use codemcp_protocol::{Category, ErrorCode};
use rand::RngExt;
use serde_json::json;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

fn gen_of(r: &codemcp_protocol::Envelope) -> u64 {
    assert!(r.error.is_none(), "{:?}", r.error);
    r.payload["generation"].as_u64().expect("generation")
}

async fn gateway(name: &str) -> (codemcp_gateway::run::Running, std::path::PathBuf) {
    let dir = temp_state_dir(name);
    (start(cfg(&dir)).await.expect("start"), dir)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn unauthenticated_forged_and_mismatched_clients_are_rejected() {
    let (g, dir) = gateway("auth").await;
    // wrong token
    assert_eq!(
        Client::connect_with(&dir, "w1", ok_responder(), Some("not-the-token"), None)
            .await
            .err(),
        Some(ErrorCode::InvalidRequest)
    );
    // another build of the extension
    assert_eq!(
        Client::connect_with(&dir, "w1", ok_responder(), None, Some("9.9.9"))
            .await
            .err(),
        Some(ErrorCode::ProtocolMismatch)
    );
    // first frame is not `auth`: refused and closed, no state change
    let (tx, mut rx, _t) = Client::raw(&dir).await;
    tx.send(
        codemcp_protocol::Envelope::request("x", "coordinator.activate", json!({}))
            .encode()
            .unwrap(),
    )
    .unwrap();
    assert!(rx.recv().await.unwrap().error.is_some());
    assert!(
        rx.recv().await.is_none(),
        "connection is closed after a failed authentication"
    );
    // garbage
    let (tx, mut rx, _t) = Client::raw(&dir).await;
    tx.send("not json at all".into()).unwrap();
    assert_eq!(
        rx.recv().await.unwrap().error.unwrap().code,
        ErrorCode::InvalidRequest
    );
    assert_eq!(
        g.hub.lease().unwrap().state,
        codemcp_coordinator::State::None
    );
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_window_cannot_act_as_another_window_and_oversize_frames_are_survivable() {
    let (g, dir) = gateway("forge").await;
    let a = Client::connect(&dir, "wa", ok_responder()).await;
    let (tx, mut rx, _t) = {
        // authenticated raw connection for crafting frames
        let c = Client::raw(&dir).await;
        let ep = endpoint(&dir);
        let mut auth = codemcp_protocol::Envelope::request(
            "a1",
            "auth",
            json!({"token": ep.token, "componentVersion": ep.version, "protocolVersion": 1}),
        );
        auth.window_instance_id = Some("wb".into());
        c.0.send(auth.encode().unwrap()).unwrap();
        let (tx, mut rx, t) = c;
        assert!(rx.recv().await.unwrap().error.is_none());
        (tx, rx, t)
    };
    let mut forged = codemcp_protocol::Envelope::request("f1", "coordinator.activate", json!({}));
    forged.window_instance_id = Some("wa".into()); // names window A on B's connection
    tx.send(forged.encode().unwrap()).unwrap();
    let r = loop {
        let e = rx.recv().await.unwrap();
        if e.correlation_id.as_deref() == Some("f1") {
            break e;
        }
    };
    assert_eq!(r.error.unwrap().code, ErrorCode::InvalidRequest);
    // oversize frame: typed error, connection keeps working
    tx.send("x".repeat(codemcp_protocol::MAX_FRAME_BYTES + 100))
        .unwrap();
    let mut saw = false;
    while let Ok(Some(e)) = tokio::time::timeout(Duration::from_secs(3), rx.recv()).await {
        if e.error
            .as_ref()
            .is_some_and(|x| x.code == ErrorCode::PayloadTooLarge)
        {
            saw = true;
            break;
        }
    }
    assert!(saw);
    let mut ok = codemcp_protocol::Envelope::request("ok1", "coordinator.getState", json!({}));
    ok.window_instance_id = Some("wb".into());
    tx.send(ok.encode().unwrap()).unwrap();
    loop {
        let e = rx.recv().await.unwrap();
        if e.correlation_id.as_deref() == Some("ok1") {
            assert!(e.error.is_none());
            break;
        }
    }
    a.close();
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn exclusive_activation_handoff_and_state_events() {
    let (g, dir) = gateway("handoff").await;
    let a = Client::connect(&dir, "wa", ok_responder()).await;
    let b = Client::connect(&dir, "wb", ok_responder()).await;
    assert_eq!(
        a.register("/proj/a").await["workspaceIdentity"]
            .as_str()
            .map(|s| s.starts_with("ws1:")),
        Some(true)
    );
    b.register("/proj/b").await;
    assert_eq!(
        a.request("coordinator.getState", json!({})).await.payload["lease"]["state"],
        "none"
    );
    let g1 = gen_of(&a.activate().await);
    let g2 = gen_of(&b.activate().await); // handoff, nothing in flight
    assert!(g2 > g1);
    eventually(
        || {
            a.last_state()
                .is_some_and(|s| s["snapshot"]["lease"]["windowId"] == "wb")
        },
        "A to learn that B is active",
    )
    .await;
    assert_eq!(g.hub.audit().unwrap(), 2);
    // A can no longer deactivate or run anything as the holder
    assert!(
        a.request("coordinator.deactivate", json!({"generation": g1}))
            .await
            .error
            .is_some()
    );
    a.close();
    b.close();
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn racing_windows_never_hold_two_leases() {
    let (g, dir) = gateway("race").await;
    let mut clients = Vec::new();
    for i in 0..8 {
        let c = Client::connect(&dir, &format!("w{i}"), ok_responder()).await;
        c.register(&format!("/proj/{i}")).await;
        clients.push(Arc::new(c));
    }
    // 14 rounds x 8 concurrent attempts, in random order = 112 randomized activation attempts
    for round in 0..14 {
        let handles: Vec<_> = clients
            .iter()
            .map(|c| {
                let c = c.clone();
                tokio::spawn(async move {
                    let jitter = rand::rng().random_range(0..15);
                    tokio::time::sleep(Duration::from_millis(jitter)).await;
                    c.activate().await
                })
            })
            .collect();
        for h in handles {
            let _ = h.await.unwrap();
        }
        let lease = g.hub.lease().unwrap();
        assert_eq!(
            lease.state,
            codemcp_coordinator::State::Active,
            "round {round}"
        );
        let holder = lease.window_id.clone().unwrap();
        g.hub
            .audit()
            .unwrap_or_else(|e| panic!("round {round}: {e}"));
        // exactly one window believes it is the holder
        let snap = clients[0]
            .request("coordinator.getState", json!({}))
            .await
            .payload;
        let holders: Vec<_> = snap["windows"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|w| w["isHolder"] == true)
            .collect();
        assert_eq!(holders.len(), 1);
        assert_eq!(holders[0]["windowId"], holder.as_str());
        // release so the next round races again from `none`
        let c = clients.iter().find(|c| c.window == holder).unwrap();
        let r = c
            .request(
                "coordinator.deactivate",
                json!({"generation": lease.generation}),
            )
            .await;
        assert!(r.error.is_none(), "{:?}", r.error);
    }
    assert!(g.hub.audit().unwrap() >= 14);
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stale_calls_fail_and_never_reach_the_newly_active_workspace() {
    let (g, dir) = gateway("stale").await;
    let a = Client::connect(&dir, "wa", ok_responder()).await;
    let b = Client::connect(&dir, "wb", ok_responder()).await;
    let ws_a = a.register("/proj/a").await["workspaceIdentity"]
        .as_str()
        .unwrap()
        .to_owned();
    let ws_b = b.register("/proj/b").await["workspaceIdentity"]
        .as_str()
        .unwrap()
        .to_owned();
    let g1 = gen_of(&a.activate().await);
    // a call authorized for A@g1 succeeds while A is active ...
    let before = g
        .hub
        .execute(exec_env("wa", &ws_a, g1, "op-ok", Category::Read))
        .await;
    assert!(before.is_ok(), "{before:?}");
    // ... the activation moves to B ...
    let g2 = gen_of(&b.activate().await);
    // ... then the *delayed* call created earlier arrives: refused, B's host is never contacted
    for (i, (w, ws, g_)) in [("wa", &ws_a, g1), ("wb", &ws_a, g1), ("wb", &ws_b, g1)]
        .into_iter()
        .enumerate()
    {
        let r = g
            .hub
            .execute(exec_env(
                w,
                ws,
                g_,
                &format!("op-stale-{i}"),
                Category::Write,
            ))
            .await;
        assert!(
            matches!(
                r.as_ref().err().map(|e| e.code),
                Some(ErrorCode::NotActive | ErrorCode::WorkspaceChanged)
            ),
            "{w} {r:?}"
        );
    }
    assert_eq!(
        b.exec_seen.load(Ordering::Relaxed),
        0,
        "stale work must never execute in the new workspace"
    );
    // the same operation id can never be used twice
    let dup = g
        .hub
        .execute(exec_env("wb", &ws_b, g2, "op-ok", Category::Read))
        .await;
    assert!(dup.is_err());
    // a current call works
    assert!(
        g.hub
            .execute(exec_env("wb", &ws_b, g2, "op-new", Category::Read))
            .await
            .is_ok()
    );
    assert_eq!(b.exec_seen.load(Ordering::Relaxed), 1);
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn no_active_workspace_rejects_tool_routing() {
    let (g, dir) = gateway("none").await;
    let a = Client::connect(&dir, "wa", ok_responder()).await;
    a.register("/proj/a").await;
    let r = a.request("internal.workspaceInfo", json!({})).await;
    assert_eq!(r.error.unwrap().code, ErrorCode::NotActive);
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn workspace_info_is_routed_to_the_active_window_only() {
    let (g, dir) = gateway("info").await;
    let responder = |name: &'static str| -> Responder {
        Arc::new(move |_| {
            Some(Ok(
                json!({"content": [], "structuredContent": {"answeredBy": name}}),
            ))
        })
    };
    let a = Client::connect(&dir, "wa", responder("A")).await;
    let b = Client::connect(&dir, "wb", responder("B")).await;
    a.register("/proj/a").await;
    b.register("/proj/b").await;
    a.activate().await;
    assert_eq!(
        b.request("internal.workspaceInfo", json!({})).await.payload["answeredBy"],
        "A"
    );
    b.activate().await;
    assert_eq!(
        a.request("internal.workspaceInfo", json!({})).await.payload["answeredBy"],
        "B"
    );
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn handoff_waits_for_an_effectful_call_and_blocks_when_its_fate_is_unknown() {
    let (g, dir) = gateway("inflight").await;
    // A hangs on every call (a remote command whose outcome we never learn)
    let hang: Responder = Arc::new(|_| None);
    let a = Client::connect(&dir, "wa", hang).await;
    let b = Client::connect(&dir, "wb", ok_responder()).await;
    let ws_a = a.register("/proj/a").await["workspaceIdentity"]
        .as_str()
        .unwrap()
        .to_owned();
    b.register("/proj/b").await;
    let g1 = gen_of(&a.activate().await);
    let hub = g.hub.clone();
    let running = tokio::spawn(async move {
        hub.execute(exec_env("wa", &ws_a, g1, "op-hang", Category::Execute))
            .await
    });
    eventually(
        || g.hub.open_effectful(g1 as i64) == 1,
        "the command to be in flight",
    )
    .await;
    // B asks to take over: it must wait, not steal
    let r = b.activate().await;
    assert_eq!(r.payload["result"], "waiting");
    assert_eq!(
        g.hub.lease().unwrap().state,
        codemcp_coordinator::State::Transferring
    );
    // deadline passes: blocked, not a silent takeover
    eventually(
        || g.hub.lease().unwrap().state == codemcp_coordinator::State::Blocked,
        "the lease to block after the deadline",
    )
    .await;
    assert_eq!(b.activate().await.error.unwrap().code, ErrorCode::NotActive);
    // reconciliation is explicit and informed: without the acknowledgement nothing is cleared
    assert_eq!(
        b.request("coordinator.reconcile", json!({}))
            .await
            .error
            .unwrap()
            .code,
        ErrorCode::InvalidRequest
    );
    assert_eq!(b.activate().await.error.unwrap().code, ErrorCode::NotActive);
    // explicit operator reconciliation frees the slot
    assert_eq!(
        b.request("coordinator.reconcile", json!({"acknowledged": true}))
            .await
            .payload["reconciled"],
        true
    );
    assert!(gen_of(&b.activate().await) > g1);
    running.abort();
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_finishing_call_lets_the_waiting_handoff_complete() {
    let (g, dir) = gateway("finish").await;
    let slow: Responder = Arc::new(|_| {
        std::thread::sleep(Duration::from_millis(250));
        Some(Ok(json!({"done": true})))
    });
    let a = Client::connect(&dir, "wa", slow).await;
    let b = Client::connect(&dir, "wb", ok_responder()).await;
    let ws_a = a.register("/proj/a").await["workspaceIdentity"]
        .as_str()
        .unwrap()
        .to_owned();
    b.register("/proj/b").await;
    let g1 = gen_of(&a.activate().await);
    let hub = g.hub.clone();
    let call = tokio::spawn(async move {
        hub.execute(exec_env("wa", &ws_a, g1, "op-slow", Category::Write))
            .await
    });
    eventually(
        || g.hub.open_effectful(g1 as i64) == 1,
        "the write to be in flight",
    )
    .await;
    assert_eq!(b.activate().await.payload["result"], "waiting");
    assert!(call.await.unwrap().is_ok());
    eventually(
        || g.hub.lease().unwrap().window_id.as_deref() == Some("wb"),
        "the handoff to complete",
    )
    .await;
    assert_eq!(
        g.hub.lease().unwrap().state,
        codemcp_coordinator::State::Active
    );
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_dropped_connection_with_an_unfinished_write_blocks_instead_of_freeing_the_slot() {
    let (g, dir) = gateway("crash").await;
    let received = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let seen = received.clone();
    let hang: Responder = Arc::new(move |_| {
        seen.store(true, std::sync::atomic::Ordering::SeqCst);
        None
    });
    let a = Client::connect(&dir, "wa", hang).await;
    let ws_a = a.register("/proj/a").await["workspaceIdentity"]
        .as_str()
        .unwrap()
        .to_owned();
    let g1 = gen_of(&a.activate().await);
    let hub = g.hub.clone();
    let call = tokio::spawn(async move {
        hub.execute(exec_env("wa", &ws_a, g1, "op-w", Category::Execute))
            .await
    });
    // Admission alone is not enough: a window lost before it has the request is known not to have run it.
    eventually(
        || received.load(std::sync::atomic::Ordering::SeqCst),
        "the command to reach the window",
    )
    .await;
    a.close(); // window crashes / SSH drops with the command in flight
    let r = call.await.unwrap();
    assert!(
        matches!(
            r.as_ref().err().map(|e| e.code),
            Some(ErrorCode::RemoteDisconnected)
        ),
        "{r:?}"
    );
    eventually(
        || g.hub.lease().unwrap().state == codemcp_coordinator::State::Blocked,
        "block after the crash",
    )
    .await;
    assert_eq!(
        g.hub.lease().unwrap().blocked_reason,
        Some(codemcp_coordinator::BlockReason::HolderLost)
    );
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_clean_close_by_an_idle_holder_frees_the_slot() {
    let (g, dir) = gateway("idle").await;
    let a = Client::connect(&dir, "wa", ok_responder()).await;
    a.register("/proj/a").await;
    a.activate().await;
    a.close();
    eventually(
        || g.hub.lease().unwrap().state == codemcp_coordinator::State::None,
        "slot to be freed",
    )
    .await;
    g.shutdown().await;
}

type Raw = interprocess::local_socket::tokio::Stream;

/// The window `wa`, active, that reads nothing unless the caller does.
async fn silent_holder(
    g: &codemcp_gateway::run::Running,
    dir: &std::path::Path,
) -> (
    tokio::io::BufReader<tokio::io::ReadHalf<Raw>>,
    tokio::io::WriteHalf<Raw>,
) {
    use tokio::io::AsyncWriteExt;
    let ep = endpoint(dir);
    let (r, mut w) = tokio::io::split(connect_raw(&ep.endpoint).await);
    let mut r = tokio::io::BufReader::new(r);
    for (method, payload) in [
        (
            "auth",
            json!({"token": ep.token, "componentVersion": ep.version, "protocolVersion": 1, "editor": "test"}),
        ),
        (
            "workspace.update",
            json!({"label": "wa", "environment": "local", "editor": "test", "folders": [{"scheme": "file", "authority": "", "path": "/proj/a"}]}),
        ),
        ("coordinator.activate", json!({})),
    ] {
        let mut e = codemcp_protocol::Envelope::request(method, method, payload);
        e.window_instance_id = Some("wa".into());
        w.write_all(format!("{}\n", e.encode().unwrap()).as_bytes())
            .await
            .unwrap();
        loop {
            let line = codemcp_gateway::frames::read_bounded_line(&mut r).await;
            let line = line.unwrap().expect("open").unwrap();
            let e = codemcp_protocol::parse_envelope(&line).unwrap();
            if e.kind == codemcp_protocol::Kind::Response {
                assert!(e.error.is_none(), "{e:?}");
                break;
            }
        }
    }
    assert_eq!(
        g.hub.lease().unwrap().state,
        codemcp_coordinator::State::Active
    );
    (r, w)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_window_that_reads_no_answers_is_disconnected_instead_of_missing_some() {
    use tokio::io::AsyncWriteExt;
    let (g, dir) = gateway("full-queue").await;
    let (mut r, mut w) = silent_holder(&g, &dir).await;
    let asking = tokio::spawn(async move {
        for i in 0..20_000 {
            let id = format!("q{i}");
            let mut e = codemcp_protocol::Envelope::request(&id, "coordinator.getState", json!({}));
            e.window_instance_id = Some("wa".into());
            let line = format!("{}\n", e.encode().unwrap());
            if w.write_all(line.as_bytes()).await.is_err() {
                break;
            }
        }
        std::future::pending::<()>().await; // keeps its half open
    });
    eventually(
        || g.hub.lease().unwrap().state == codemcp_coordinator::State::None,
        "the window to be disconnected",
    )
    .await;
    // Reading on until the end also lets the pipe close: Windows closes the unread ones of a process one after another,
    // so this one would hold up those of the other tests.
    let end = tokio::time::timeout(Duration::from_secs(10), async {
        while let Ok(Some(_)) = codemcp_gateway::frames::read_bounded_line(&mut r).await {}
    });
    assert!(end.await.is_ok(), "the socket was left open");
    asking.abort();
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn folder_changes_apply_in_the_order_they_were_sent() {
    let (g, dir) = gateway("folder-order").await;
    let seen = Client::connect(&dir, "seen", ok_responder()).await;
    let c = Client::connect(&dir, "wa", ok_responder()).await;
    let update = |label: String| {
        let folder = json!({"scheme": "file", "authority": "", "path": format!("/proj/{label}")});
        let payload =
            json!({"label": label, "environment": "local", "editor": "test", "folders": [folder]});
        c.request("workspace.update", payload)
    };
    for i in 0..100 {
        let (a, b) = tokio::join!(update(format!("old{i}")), update(format!("new{i}")));
        assert!(a.error.is_none() && b.error.is_none());
        let state = seen.request("coordinator.getState", json!({})).await;
        let label = &state.payload["windows"][0]["label"];
        assert_eq!(label, &json!(format!("new{i}")));
    }
    c.close();
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_folder_change_just_before_the_end_of_the_connection_leaves_no_window_behind() {
    use tokio::io::AsyncWriteExt;
    let (g, dir) = gateway("folder-close").await;
    let ep = endpoint(&dir);
    for i in 0..30 {
        let window = format!("w{i}");
        let mut s = connect_raw(&ep.endpoint).await;
        for (method, payload) in [
            (
                "auth",
                json!({"token": ep.token, "componentVersion": ep.version, "protocolVersion": 1, "editor": "test"}),
            ),
            (
                "workspace.update",
                json!({"label": window, "environment": "local", "editor": "test", "folders": []}),
            ),
        ] {
            let mut e = codemcp_protocol::Envelope::request(method, method, payload);
            e.window_instance_id = Some(window.clone());
            s.write_all(format!("{}\n", e.encode().unwrap()).as_bytes())
                .await
                .unwrap();
        }
        s.flush().await.unwrap();
        drop(s);
    }
    // An id can connect again only when its connection has ended.
    let mut again = Vec::new();
    for i in 0..30 {
        let window = format!("w{i}");
        for _ in 0..400 {
            if let Ok(c) = Client::connect_with(&dir, &window, ok_responder(), None, None).await {
                again.push(c);
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert_eq!(again.len(), i + 1, "{window} is still connected");
    }
    let state = again[0].request("coordinator.getState", json!({})).await;
    assert_eq!(state.payload["windows"], json!([]));
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_shown_environment_does_not_change_the_workspace_identity() {
    let (g, dir) = gateway("environment").await;
    let c = Client::connect(&dir, "wa", ok_responder()).await;
    let plain = c.register("/proj/a").await["workspaceIdentity"].clone();
    let named = json!({"label": "wa", "environment": "local", "environmentName": "wsl", "editor": "test", "folders": [{"scheme": "file", "authority": "", "path": "/proj/a"}]});
    let named = c.request("workspace.update", named).await;
    assert_eq!(named.payload["workspaceIdentity"], plain);
    let state = c.request("coordinator.getState", json!({})).await;
    assert_eq!(state.payload["windows"][0]["environment"], "wsl");
    c.close();
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_window_that_stops_reading_is_disconnected_and_its_lease_is_released() {
    let (g, dir) = gateway("slow-reader").await;
    let (mut r, _w) = silent_holder(&g, &dir).await;
    // From here on the window reads nothing, while events keep coming.
    for _ in 0..400 {
        if g.hub.lease().unwrap().state == codemcp_coordinator::State::None {
            break;
        }
        for _ in 0..64 {
            g.hub.broadcast();
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(
        g.hub.lease().unwrap().state,
        codemcp_coordinator::State::None
    );
    // When it wakes up it reads what was sent before, and then learns that it is disconnected.
    let end = tokio::time::timeout(Duration::from_secs(10), async {
        while let Ok(Some(_)) = codemcp_gateway::frames::read_bounded_line(&mut r).await {}
    });
    assert!(end.await.is_ok(), "the socket was left open");
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn only_one_gateway_can_own_a_state_directory_and_restart_preserves_generations() {
    let dir = temp_state_dir("owner");
    let first = start(cfg(&dir)).await.expect("first owner");
    assert!(
        matches!(start(cfg(&dir)).await, Err(StartError::Busy)),
        "dual owner attempt must be refused"
    );
    let a = Client::connect(&dir, "wa", ok_responder()).await;
    a.register("/proj/a").await;
    let g1 = gen_of(&a.activate().await);
    a.close();
    eventually(
        || first.hub.lease().unwrap().state == codemcp_coordinator::State::None,
        "close",
    )
    .await;
    first.shutdown().await; // lock released with the Running value
    let second = start(cfg(&dir))
        .await
        .expect("owner after the first stopped");
    let a2 = Client::connect(&dir, "wa2", ok_responder()).await;
    a2.register("/proj/a").await;
    assert!(
        gen_of(&a2.activate().await) > g1,
        "generations are never reused across restarts"
    );
    second.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_holder_that_never_returns_after_a_restart_is_released_or_blocked() {
    let dir = temp_state_dir("grace");
    let first = start(cfg(&dir)).await.unwrap();
    let a = Client::connect(&dir, "wa", ok_responder()).await;
    a.register("/proj/a").await;
    a.activate().await;
    // gateway dies abruptly (simulated by dropping everything without clean window close ordering)
    first.shutdown().await;
    a.close();
    let second = start(cfg(&dir)).await.unwrap();
    // persisted lease is still held by "wa" until the grace period expires
    let l = second.hub.lease().unwrap();
    assert!(matches!(
        l.state,
        codemcp_coordinator::State::Active | codemcp_coordinator::State::None
    ));
    eventually(
        || second.hub.lease().unwrap().state == codemcp_coordinator::State::None,
        "grace to expire",
    )
    .await;
    second.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_corrupt_database_is_quarantined_and_generations_stay_ahead() {
    let dir = temp_state_dir("corrupt");
    std::fs::write(
        dir.join("coordinator.db"),
        b"this is certainly not a sqlite database file at all",
    )
    .unwrap();
    let g = start(cfg(&dir)).await.expect("starts despite corruption");
    assert!(g.hub.recovered);
    assert!(
        g.hub.lease().unwrap().generation > 1_000_000_000,
        "seeded above any earlier generation"
    );
    assert!(std::fs::read_dir(&dir).unwrap().any(|e| {
        e.unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with("coordinator.db.corrupt-")
    }));
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_connected_window_cannot_be_taken_over_by_a_connection_that_only_knows_its_id() {
    let (g, dir) = gateway("takeover").await;
    let w = Client::connect(&dir, "victim", ok_responder()).await;
    w.register("/proj/a").await;
    w.activate().await;
    // An attacker with the token (same user) learns every window id from state broadcasts and tries to attach as the holder.
    let rejected = Client::connect_with(&dir, "victim", ok_responder(), None, None).await;
    assert!(
        matches!(rejected, Err(codemcp_protocol::ErrorCode::InvalidRequest)),
        "second connection with the same window id is refused"
    );
    // the real window keeps its connection and its lease
    assert!(
        w.request("coordinator.getState", json!({}))
            .await
            .error
            .is_none()
    );
    assert_eq!(g.hub.lease().unwrap().window_id.as_deref(), Some("victim"));
    // once the real window is gone, the id can reconnect normally
    w.close();
    eventually(
        || {
            g.hub
                .lease()
                .map(|l| l.window_id.is_none())
                .unwrap_or(false)
                || g.hub
                    .lease()
                    .map(|l| l.state != codemcp_coordinator::State::Active)
                    .unwrap_or(false)
        },
        "the lease to notice the disconnect",
    )
    .await;
    let again = Client::connect_with(&dir, "victim", ok_responder(), None, None).await;
    assert!(
        again.is_ok(),
        "a reconnect after the old connection ended works"
    );
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_gateway_local_operation_is_journalled_like_a_workspace_one() {
    let (g, dir) = gateway("local-op").await;
    let a = Client::connect(&dir, "wa", ok_responder()).await;
    let b = Client::connect(&dir, "wb", ok_responder()).await;
    let ws_a = a.register("/proj/a").await["workspaceIdentity"]
        .as_str()
        .unwrap()
        .to_owned();
    b.register("/proj/b").await;
    let g1 = gen_of(&a.activate().await);
    // while it runs, a takeover must wait for it, exactly as for a command on the host
    let hub = g.hub.clone();
    let ws = ws_a.clone();
    let running = tokio::spawn(async move {
        hub.execute_local(
            exec_env("wa", &ws, g1, "op-local-slow", Category::Network),
            |_| async {
                tokio::time::sleep(Duration::from_millis(300)).await;
                Ok(json!({"done": true}))
            },
        )
        .await
    });
    eventually(
        || g.hub.open_effectful(g1 as i64) == 1,
        "the local operation to be journalled as in flight",
    )
    .await;
    assert_eq!(b.activate().await.payload["result"], "waiting");
    assert!(running.await.unwrap().is_ok());
    eventually(
        || g.hub.lease().unwrap().window_id.as_deref() == Some("wb"),
        "the handoff to complete once the local operation finished",
    )
    .await;
    // the old generation is refused at admission: nothing starts under a lease that moved
    let late = g
        .hub
        .execute_local(
            exec_env("wa", &ws_a, g1, "op-local-late", Category::Network),
            |_| async { panic!("must not run") },
        )
        .await;
    assert!(late.is_err());
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_abandoned_local_operation_is_settled_and_does_not_block_the_workspace() {
    let (g, dir) = gateway("local-abandon").await;
    let a = Client::connect(&dir, "wa", ok_responder()).await;
    let b = Client::connect(&dir, "wb", ok_responder()).await;
    let ws_a = a.register("/proj/a").await["workspaceIdentity"]
        .as_str()
        .unwrap()
        .to_owned();
    b.register("/proj/b").await;
    let g1 = gen_of(&a.activate().await);
    let mut env = exec_env("wa", &ws_a, g1, "op-local-hang", Category::Control);
    env.deadline_unix_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
        + 400;
    let r = g
        .hub
        .execute_local(env, |_| async {
            tokio::time::sleep(Duration::from_secs(60)).await;
            Ok(json!({}))
        })
        .await;
    assert_eq!(r.unwrap_err().code, ErrorCode::DeadlineExceeded);
    // the journal entry was finished: an effect in a browser is not an unknown write to the project
    assert_eq!(g.hub.open_effectful(g1 as i64), 0);
    // ...but nobody knows what it did before it was abandoned
    let shown = a
        .request("operations.get", json!({"id": "op-local-hang"}))
        .await;
    assert_eq!(shown.payload["operation"]["state"], "unknown", "{shown:?}");
    assert_eq!(shown.payload["operation"]["blocking"], false);
    assert_eq!(b.activate().await.payload["result"], "completed");
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_deadline_of_an_aborted_handoff_does_not_end_the_next_one() {
    let dir = temp_state_dir("handoff-again");
    let mut c = cfg(&dir);
    c.transfer_deadline = Duration::from_secs(2);
    let g = start(c).await.unwrap();
    let a = Client::connect(&dir, "wa", ok_responder()).await;
    a.register("/proj/a").await;
    a.activate().await;
    let (finish, call) = open_call(&g.hub, "op-long", "t").await;
    let b = Client::connect(&dir, "wb", ok_responder()).await;
    b.register("/proj/b").await;
    assert_eq!(b.activate().await.payload["result"], "waiting");
    tokio::time::sleep(Duration::from_millis(1200)).await;
    b.close();
    eventually(
        || g.hub.lease().unwrap().state == codemcp_coordinator::State::Active,
        "the handoff to be aborted",
    )
    .await;
    let b = Client::connect(&dir, "wc", ok_responder()).await;
    b.register("/proj/b").await;
    assert_eq!(b.activate().await.payload["result"], "waiting");
    // Past the first deadline, before the second.
    tokio::time::sleep(Duration::from_millis(1200)).await;
    assert_eq!(
        g.hub.lease().unwrap().state,
        codemcp_coordinator::State::Transferring
    );
    finish.notify_one();
    assert!(call.await.unwrap().is_ok());
    assert_eq!(g.hub.lease().unwrap().window_id.as_deref(), Some("wc"));
    g.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_handoff_that_waited_when_the_gateway_ended_is_still_bounded_by_the_deadline() {
    let dir = temp_state_dir("handoff-restart");
    let config = cfg(&dir);
    let first = start(config.clone()).await.unwrap();
    let a = Client::connect(&dir, "wa", ok_responder()).await;
    let ws = a.register("/proj/a").await["workspaceIdentity"]
        .as_str()
        .unwrap()
        .to_owned();
    a.close();
    first.shutdown().await;
    {
        // What a gateway that dies in the middle of a handoff leaves behind.
        let mut c = codemcp_coordinator::Coordinator::open(&config.db_path()).unwrap();
        for (window, workspace) in [("wa", ws.as_str()), ("wb", "ws1:b")] {
            c.register_window(codemcp_coordinator::WindowInfo {
                window_id: window.into(),
                label: window.into(),
                editor: "test".into(),
                environment: "local".into(),
                workspace_identity: Some(workspace.into()),
            })
            .unwrap();
        }
        c.activate("wa").unwrap();
        let generation = c.lease().unwrap().generation;
        c.begin_operation(
            &codemcp_coordinator::Admission {
                window_id: "wa",
                workspace_identity: &ws,
                generation,
            },
            "op-lost",
            Category::Execute,
            "run_command",
        )
        .unwrap();
        c.activate("wb").unwrap();
    }
    let second = start(config).await.unwrap();
    let a = Client::connect(&dir, "wa", ok_responder()).await;
    let back = a.register("/proj/a").await;
    assert_eq!(
        back["resumedHolder"],
        true,
        "{:?}",
        second.hub.lease().unwrap()
    );
    eventually(
        || second.hub.lease().unwrap().state == codemcp_coordinator::State::Blocked,
        "the handoff to end at its deadline",
    )
    .await;
    second.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_holder_can_stop_the_call_a_handoff_waits_for() {
    let dir = temp_state_dir("handoff-stop");
    let mut c = cfg(&dir);
    c.transfer_deadline = Duration::from_secs(20);
    let g = start(c).await.unwrap();
    let a = Client::connect(&dir, "wa", ok_responder()).await;
    let b = Client::connect(&dir, "wb", ok_responder()).await;
    a.register("/proj/a").await;
    b.register("/proj/b").await;
    a.activate().await;
    let (_finish, call) = open_call(&g.hub, "op-stop", "browser_wait").await;
    assert_eq!(b.activate().await.payload["result"], "waiting");
    let other = b.request("operations.stop", json!({"id": "op-stop"})).await;
    assert_eq!(other.error.unwrap().code, ErrorCode::NotActive);
    let r = a.request("operations.stop", json!({"id": "op-stop"})).await;
    assert!(r.error.is_none(), "{:?}", r.error);
    assert_eq!(call.await.unwrap().unwrap_err().code, ErrorCode::Cancelled);
    assert_eq!(g.hub.lease().unwrap().window_id.as_deref(), Some("wb"));
    g.shutdown().await;
}

/// A call of the first window that a handoff with the default deadline waits for, and a clock the test moves.
async fn default_handoff(
    name: &str,
) -> (
    codemcp_gateway::run::Running,
    [Client; 2],
    Arc<tokio::sync::Notify>,
    tokio::task::JoinHandle<Result<serde_json::Value, codemcp_protocol::ProtocolError>>,
) {
    let dir = temp_state_dir(name);
    let mut c = cfg(&dir);
    c.transfer_deadline =
        Duration::from_millis(codemcp_gateway::config::DEFAULT_TRANSFER_DEADLINE_MS);
    let g = start(c).await.unwrap();
    let a = Client::connect(&dir, "wa", ok_responder()).await;
    let b = Client::connect(&dir, "wb", ok_responder()).await;
    a.register("/proj/a").await;
    b.register("/proj/b").await;
    a.activate().await;
    let (finish, call) = open_call(&g.hub, "op-build", "t").await;
    assert_eq!(b.activate().await.payload["result"], "waiting");
    (g, [a, b], finish, call)
}

/// Moves the clock without letting it run on by itself while the test waits for real input and output.
async fn pass(time: Duration) {
    tokio::time::pause();
    tokio::time::advance(time).await;
    tokio::time::resume();
}

#[tokio::test]
async fn a_call_of_almost_two_minutes_finishes_and_then_the_workspace_moves() {
    let (g, _windows, finish, call) = default_handoff("handoff-long").await;
    for seconds in [11, 107] {
        pass(Duration::from_secs(seconds)).await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(
            g.hub.lease().unwrap().state,
            codemcp_coordinator::State::Transferring
        );
    }
    finish.notify_one();
    assert_eq!(call.await.unwrap().unwrap()["done"], true);
    let lease = g.hub.lease().unwrap();
    assert_eq!(lease.state, codemcp_coordinator::State::Active);
    assert_eq!(lease.window_id.as_deref(), Some("wb"));
    g.shutdown().await;
}

#[tokio::test]
async fn after_two_minutes_the_workspace_is_blocked_and_the_call_goes_on() {
    let (g, [a, b], finish, call) = default_handoff("handoff-overdue").await;
    let generation = g.hub.lease().unwrap().generation;
    pass(Duration::from_secs(121)).await;
    eventually(
        || g.hub.lease().unwrap().state == codemcp_coordinator::State::Blocked,
        "the workspace to be blocked",
    )
    .await;
    // Past a round of the sweeper that ends the work of a lease that left.
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert_eq!(g.hub.held_generation(), Some(generation));
    assert!(!call.is_finished());
    assert_eq!(b.activate().await.error.unwrap().code, ErrorCode::NotActive);
    finish.notify_one();
    assert_eq!(call.await.unwrap().unwrap()["done"], true);
    assert_eq!(
        g.hub.lease().unwrap().state,
        codemcp_coordinator::State::Blocked
    );
    let r = a
        .request("coordinator.reconcile", json!({"acknowledged": true}))
        .await;
    assert!(r.error.is_none(), "{:?}", r.error);
    assert_eq!(g.hub.held_generation(), None);
    assert_eq!(b.activate().await.payload["result"], "completed");
    g.shutdown().await;
}
