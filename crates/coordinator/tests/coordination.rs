//! Behavioural tests for the single-active lease: handoff fencing, unknown-effect blocking, recovery, races.
use codemcp_coordinator::*;
use rand::RngExt;
use std::path::PathBuf;
use std::sync::{Arc, Barrier};

fn tmp(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("codemcp-coord-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

fn win(id: &str, ws: Option<&str>) -> WindowInfo {
    WindowInfo {
        window_id: id.into(),
        label: id.into(),
        editor: "test".into(),
        environment: "local".into(),
        workspace_identity: ws.map(str::to_owned),
    }
}

fn adm<'a>(w: &'a str, ws: &'a str, g: i64) -> Admission<'a> {
    Admission {
        window_id: w,
        workspace_identity: ws,
        generation: g,
    }
}

fn denied(r: Result<impl std::fmt::Debug, CoordError>) -> Denied {
    match r {
        Err(CoordError::Denied(d)) => d,
        other => panic!("expected a refusal, got {other:?}"),
    }
}

fn two_windows(name: &str) -> Coordinator {
    let mut c = Coordinator::open(&tmp(name).join("c.db")).unwrap();
    c.register_window(win("A", Some("ws-a"))).unwrap();
    c.register_window(win("B", Some("ws-b"))).unwrap();
    c
}

fn grant(t: Transfer) -> i64 {
    match t {
        Transfer::Completed { generation } | Transfer::AlreadyActive { generation } => generation,
        other => panic!("expected a grant, got {other:?}"),
    }
}

#[test]
fn starts_with_no_active_workspace_and_rejects_everything() {
    let mut c = two_windows("none");
    assert_eq!(c.lease().unwrap().state, State::None);
    assert_eq!(denied(c.admit(&adm("A", "ws-a", 0))), Denied::NotActive);
}

#[test]
fn activation_requires_a_registered_window_with_a_workspace() {
    let mut c = Coordinator::open(&tmp("reg").join("c.db")).unwrap();
    assert_eq!(denied(c.activate("ghost")), Denied::NotRegistered);
    c.register_window(win("W", None)).unwrap();
    assert_eq!(denied(c.activate("W")), Denied::NoWorkspace);
}

#[test]
fn handoff_fences_the_old_generation_and_never_reroutes_it() {
    let mut c = two_windows("handoff");
    let g1 = grant(c.activate("A").unwrap());
    c.admit(&adm("A", "ws-a", g1)).unwrap();
    let g2 = grant(c.activate("B").unwrap());
    assert!(g2 > g1);
    // A request authorized for A@g1 must fail everywhere, including "as B" with A's identity/generation.
    assert_eq!(denied(c.admit(&adm("A", "ws-a", g1))), Denied::NotActive);
    assert_eq!(
        denied(c.admit(&adm("B", "ws-a", g1))),
        Denied::WorkspaceChanged
    );
    assert_eq!(
        denied(c.admit(&adm("B", "ws-b", g1))),
        Denied::WorkspaceChanged
    );
    c.admit(&adm("B", "ws-b", g2)).unwrap();
    assert_eq!(c.audit().unwrap().unwrap(), 2);
}

#[test]
fn same_window_reactivation_gets_a_new_generation_and_old_requests_fail() {
    let mut c = two_windows("react");
    let g1 = grant(c.activate("A").unwrap());
    c.deactivate("A", g1).unwrap();
    let g2 = grant(c.activate("A").unwrap());
    assert!(g2 > g1);
    assert_eq!(
        denied(c.admit(&adm("A", "ws-a", g1))),
        Denied::WorkspaceChanged
    );
}

#[test]
fn effectful_operation_in_flight_prevents_silent_handoff() {
    let mut c = two_windows("inflight");
    let g1 = grant(c.activate("A").unwrap());
    c.begin_operation(
        &adm("A", "ws-a", g1),
        "op1",
        Category::Execute,
        "run_command",
    )
    .unwrap();
    // B asks to take over: A stops admitting, but the lease does not move.
    assert_eq!(c.activate("B").unwrap(), Transfer::Waiting { inflight: 1 });
    assert_eq!(c.lease().unwrap().state, State::Transferring);
    assert_eq!(
        denied(c.begin_operation(&adm("A", "ws-a", g1), "op2", Category::Read, "read_file")),
        Denied::NotActive
    );
    // deadline passes with the command's fate unknown: blocked, NOT a takeover
    assert_eq!(
        denied(c.settle_transfer(true)),
        Denied::Blocked(BlockReason::UnknownInflight)
    );
    assert_eq!(c.lease().unwrap().state, State::Blocked);
    assert_eq!(
        denied(c.activate("B")),
        Denied::Blocked(BlockReason::UnknownInflight)
    );
    assert!(c.reconcile().unwrap());
    let g2 = grant(c.activate("B").unwrap());
    assert!(g2 > g1);
    assert_eq!(c.audit().unwrap().unwrap(), 2);
}

#[test]
fn finishing_the_operation_lets_the_handoff_complete() {
    let mut c = two_windows("finish");
    let g1 = grant(c.activate("A").unwrap());
    c.begin_operation(&adm("A", "ws-a", g1), "op1", Category::Write, "write_file")
        .unwrap();
    assert!(matches!(c.activate("B").unwrap(), Transfer::Waiting { .. }));
    c.finish_operation("op1", Outcome::Completed).unwrap();
    assert!(matches!(
        c.settle_transfer(false).unwrap(),
        Transfer::Completed { .. }
    ));
    assert_eq!(c.lease().unwrap().window_id.as_deref(), Some("B"));
}

#[test]
fn reads_in_flight_are_cancelled_not_waited_for() {
    let mut c = two_windows("reads");
    let g1 = grant(c.activate("A").unwrap());
    c.begin_operation(&adm("A", "ws-a", g1), "r1", Category::Read, "read_file")
        .unwrap();
    assert!(matches!(
        c.activate("B").unwrap(),
        Transfer::Completed { .. }
    ));
}

#[test]
fn holder_vanishing_frees_the_slot_only_when_nothing_effectful_ran() {
    let mut c = two_windows("gone");
    let g1 = grant(c.activate("A").unwrap());
    c.window_gone("A").unwrap();
    assert_eq!(c.lease().unwrap().state, State::None);
    c.register_window(win("A", Some("ws-a"))).unwrap();
    let g2 = grant(c.activate("A").unwrap());
    assert!(g2 > g1);
    c.begin_operation(
        &adm("A", "ws-a", g2),
        "op",
        Category::Execute,
        "run_command",
    )
    .unwrap();
    c.window_gone("A").unwrap();
    assert_eq!(c.lease().unwrap().state, State::Blocked);
    assert_eq!(
        c.lease().unwrap().blocked_reason,
        Some(BlockReason::HolderLost)
    );
}

#[test]
fn losing_the_workspace_host_blocks_only_with_unknown_effects() {
    let mut c = two_windows("host");
    let g1 = grant(c.activate("A").unwrap());
    c.set_host_connected("A", false).unwrap();
    assert_eq!(
        denied(c.admit(&adm("A", "ws-a", g1))),
        Denied::HostDisconnected
    );
    assert_eq!(c.lease().unwrap().state, State::Active);
    c.set_host_connected("A", true).unwrap();
    c.admit(&adm("A", "ws-a", g1)).unwrap();
    c.begin_operation(
        &adm("A", "ws-a", g1),
        "op",
        Category::Execute,
        "run_command",
    )
    .unwrap();
    c.set_host_connected("A", false).unwrap();
    assert_eq!(
        c.lease().unwrap().blocked_reason,
        Some(BlockReason::RemoteDisconnected)
    );
}

#[test]
fn handoff_target_leaving_aborts_the_handoff_and_keeps_the_holder() {
    let mut c = two_windows("abort");
    let g1 = grant(c.activate("A").unwrap());
    c.begin_operation(&adm("A", "ws-a", g1), "op", Category::Write, "write_file")
        .unwrap();
    assert!(matches!(c.activate("B").unwrap(), Transfer::Waiting { .. }));
    c.window_gone("B").unwrap();
    assert_eq!(c.lease().unwrap().state, State::Active);
    c.admit(&adm("A", "ws-a", g1)).unwrap();
}

#[test]
fn changing_the_holders_folders_ends_the_lease_for_the_old_workspace() {
    let mut c = two_windows("folders");
    let g = grant(c.activate("A").unwrap());
    c.register_window(win("A", Some("ws-a"))).unwrap(); // same folders: nothing happens
    c.admit(&adm("A", "ws-a", g)).unwrap();
    c.register_window(win("A", Some("ws-a-with-extra-root")))
        .unwrap();
    assert_eq!(c.lease().unwrap().state, State::None);
    assert_eq!(denied(c.admit(&adm("A", "ws-a", g))), Denied::NotActive);
    // with an effectful call open the change blocks instead
    let g2 = grant(c.activate("A").unwrap());
    c.begin_operation(
        &adm("A", "ws-a-with-extra-root", g2),
        "op",
        Category::Write,
        "write_file",
    )
    .unwrap();
    c.register_window(win("A", Some("ws-a-again"))).unwrap();
    assert_eq!(c.lease().unwrap().state, State::Blocked);
}

#[test]
fn operation_ids_are_never_reused() {
    let mut c = two_windows("dup");
    let g = grant(c.activate("A").unwrap());
    c.begin_operation(&adm("A", "ws-a", g), "same", Category::Write, "write_file")
        .unwrap();
    c.finish_operation("same", Outcome::Completed).unwrap();
    assert_eq!(
        denied(c.begin_operation(&adm("A", "ws-a", g), "same", Category::Write, "write_file")),
        Denied::Duplicate
    );
}

#[test]
fn deactivate_is_refused_while_effects_are_open_and_stale_tokens_are_fenced() {
    let mut c = two_windows("deact");
    let g = grant(c.activate("A").unwrap());
    c.begin_operation(&adm("A", "ws-a", g), "op", Category::Execute, "run_command")
        .unwrap();
    assert_eq!(denied(c.deactivate("A", g)), Denied::Busy(1));
    c.finish_operation("op", Outcome::Completed).unwrap();
    assert_eq!(denied(c.deactivate("A", g - 1)), Denied::WorkspaceChanged);
    assert_eq!(denied(c.deactivate("B", g)), Denied::WorkspaceChanged);
    c.deactivate("A", g).unwrap();
}

#[test]
fn restart_turns_in_flight_effectful_operations_into_unknown_and_resumes_the_holder() {
    let dir = tmp("restart");
    let db = dir.join("c.db");
    let g;
    {
        let mut c = Coordinator::open(&db).unwrap();
        c.register_window(win("A", Some("ws-a"))).unwrap();
        g = grant(c.activate("A").unwrap());
        c.begin_operation(&adm("A", "ws-a", g), "w", Category::Write, "write_file")
            .unwrap();
        c.begin_operation(&adm("A", "ws-a", g), "r", Category::Read, "read_file")
            .unwrap();
    } // gateway "crashes"
    let mut c = Coordinator::open(&db).unwrap();
    assert_eq!(
        c.open_effectful(g).unwrap(),
        1,
        "the write is unknown, the read is cancelled"
    );
    let reg = c.register_window(win("A", Some("ws-a"))).unwrap();
    assert!(reg.resumed_holder);
    // the old operation id can never run again
    assert_eq!(
        denied(c.begin_operation(&adm("A", "ws-a", g), "w", Category::Write, "write_file")),
        Denied::Duplicate
    );
    // holder never came back: unknown effects => blocked, not free
    c.window_gone("A").unwrap();
    assert_eq!(c.lease().unwrap().state, State::Blocked);
}

#[test]
fn generation_survives_reopen_and_corruption_is_reported_then_reseeded() {
    let dir = tmp("corrupt");
    let db = dir.join("c.db");
    let g = {
        let mut c = Coordinator::open(&db).unwrap();
        c.register_window(win("A", Some("w"))).unwrap();
        grant(c.activate("A").unwrap())
    };
    assert_eq!(
        Coordinator::open(&db).unwrap().lease().unwrap().generation,
        g
    );
    std::fs::write(&db, b"garbage that is not sqlite at all, definitely not").unwrap();
    for ext in ["-wal", "-shm"] {
        let _ = std::fs::remove_file(dir.join(format!("c.db{ext}")));
    }
    assert!(matches!(
        Coordinator::open(&db),
        Err(CoordError::Storage(_))
    ));
    let q = dir.join("c.db.corrupt");
    std::fs::rename(&db, &q).unwrap();
    let mut fresh = Coordinator::open_fresh(&db, 1_700_000_000).unwrap();
    assert!(fresh.lease().unwrap().generation >= 1_700_000_000);
}

#[test]
fn newer_schema_is_refused() {
    let db = tmp("schema").join("c.db");
    drop(Coordinator::open(&db).unwrap());
    rusqlite::Connection::open(&db)
        .unwrap()
        .pragma_update(None, "user_version", 99)
        .unwrap();
    assert!(matches!(Coordinator::open(&db), Err(CoordError::Storage(m)) if m.contains("newer")));
}

#[test]
fn error_codes_map_to_the_protocol_taxonomy() {
    use codemcp_protocol::ErrorCode as E;
    assert_eq!(Denied::NotActive.code(), E::NotActive);
    assert_eq!(Denied::WorkspaceChanged.code(), E::WorkspaceChanged);
    assert_eq!(Denied::HostDisconnected.code(), E::RemoteDisconnected);
    assert_eq!(
        Denied::Blocked(BlockReason::HolderLost).code(),
        E::NotActive
    );
}

/// 30 rounds × 16 racing coordinators (own connections, as separate gateway threads would use): one winner per round.
#[test]
fn racing_activations_yield_exactly_one_active_lease() {
    let db = tmp("race").join("c.db");
    drop(Coordinator::open(&db).unwrap());
    for round in 0..30 {
        let barrier = Arc::new(Barrier::new(16));
        let handles: Vec<_> = (0..16)
            .map(|i| {
                let (db, b) = (db.clone(), barrier.clone());
                std::thread::spawn(move || {
                    let mut c = Coordinator::open(&db).unwrap();
                    let id = format!("w{round}-{i}");
                    c.register_window(win(&id, Some(&format!("ws{i}"))))
                        .unwrap();
                    b.wait();
                    // a racing activation either wins, starts a handoff (and completes it), or loses
                    (id.clone(), c.activate(&id))
                })
            })
            .collect();
        let results: Vec<_> = handles.into_iter().map(|h| h.join().unwrap()).collect();
        let mut c = Coordinator::open(&db).unwrap();
        assert_eq!(
            c.audit()
                .unwrap()
                .unwrap_or_else(|e| panic!("round {round}: {e}")),
            c.audit().unwrap().unwrap()
        );
        let lease = c.lease().unwrap();
        assert_eq!(lease.state, State::Active, "round {round}");
        let holders: Vec<_> = results
            .iter()
            .filter(|(id, _)| lease.window_id.as_deref() == Some(id.as_str()))
            .collect();
        assert_eq!(
            holders.len(),
            1,
            "round {round}: exactly one window holds the lease"
        );
        c.window_gone(lease.window_id.as_deref().unwrap()).unwrap();
    }
}

/// Randomised chaos from many coordinators; invariants must hold afterwards and `blocked` must never self-heal.
#[test]
fn randomized_chaos_preserves_invariants() {
    let db = tmp("chaos").join("c.db");
    drop(Coordinator::open(&db).unwrap());
    let handles: Vec<_> = (0..8)
        .map(|t| {
            let db = db.clone();
            std::thread::spawn(move || {
                let mut rng = rand::rng();
                let mut c = Coordinator::open(&db).unwrap();
                let me = format!("win-{t}");
                c.register_window(win(&me, Some(&format!("ws-{t}"))))
                    .unwrap();
                let mut my_gen = 0;
                let mut seq: u64 = 0;
                for _ in 0..120 {
                    seq += 1;
                    match rng.random_range(0..9) {
                        0..=2 => {
                            if let Ok(
                                Transfer::Completed { generation }
                                | Transfer::AlreadyActive { generation },
                            ) = c.activate(&me)
                            {
                                my_gen = generation;
                            }
                        }
                        3 => {
                            let _ = c.deactivate(&me, my_gen);
                        }
                        4 => {
                            let cat = if rng.random_bool(0.5) {
                                Category::Read
                            } else {
                                Category::Write
                            };
                            let _ = c.begin_operation(
                                &adm(&me, &format!("ws-{t}"), my_gen),
                                &format!("{me}-{seq}"),
                                cat,
                                "t",
                            );
                        }
                        5 => {
                            let _ = c.finish_operation(
                                &format!("{me}-{}", seq.saturating_sub(1)),
                                Outcome::Completed,
                            );
                        }
                        6 => {
                            let _ = c.settle_transfer(rng.random_bool(0.3));
                        }
                        7 => {
                            // stale-token attack must never be admitted
                            let r = c.admit(&adm(&me, &format!("ws-{t}"), my_gen - 1));
                            assert!(r.is_err());
                        }
                        _ => {
                            if rng.random_bool(0.1) {
                                let _ = c.window_gone(&me);
                                c.register_window(win(&me, Some(&format!("ws-{t}"))))
                                    .unwrap();
                            } else {
                                let _ = c.reconcile();
                            }
                        }
                    }
                }
            })
        })
        .collect();
    for h in handles {
        h.join().unwrap();
    }
    let n = Coordinator::open(&db)
        .unwrap()
        .audit()
        .unwrap()
        .expect("invariants hold");
    assert!(n >= 8, "chaos should have produced many grants, got {n}");
}

fn meta<'a>(caller: &'a str, key: &'a str) -> OpMeta<'a> {
    OpMeta {
        caller,
        idempotency_key: Some(key),
        ..OpMeta::default()
    }
}

#[test]
fn a_used_idempotency_key_is_refused_with_the_earlier_state_and_is_scoped_to_the_caller() {
    let mut c = two_windows("idem");
    let g = grant(c.activate("A").unwrap());
    let a = adm("A", "ws-a", g);
    c.begin_operation_as(
        &a,
        "o1",
        Category::Write,
        "write_file",
        &meta("alice", "k1"),
    )
    .unwrap();
    // while the first one is still running
    assert_eq!(
        denied(c.begin_operation_as(
            &a,
            "o2",
            Category::Write,
            "write_file",
            &meta("alice", "k1")
        )),
        Denied::Replayed("dispatched".into())
    );
    // after it ended with unknown effects the key still refuses a re-run
    c.finish_operation("o1", Outcome::Unknown).unwrap();
    assert_eq!(
        denied(c.begin_operation_as(
            &a,
            "o3",
            Category::Write,
            "write_file",
            &meta("alice", "k1")
        )),
        Denied::Replayed("unknown".into())
    );
    // another caller may use the same key; another key is independent
    c.begin_operation_as(&a, "o4", Category::Write, "write_file", &meta("bob", "k1"))
        .unwrap();
    c.begin_operation_as(
        &a,
        "o5",
        Category::Write,
        "write_file",
        &meta("alice", "k2"),
    )
    .unwrap();
}

#[test]
fn a_refused_replay_leaves_no_journal_row_behind() {
    let mut c = two_windows("idem-rows");
    let g = grant(c.activate("A").unwrap());
    let a = adm("A", "ws-a", g);
    c.begin_operation_as(&a, "o1", Category::Write, "write_file", &meta("alice", "k"))
        .unwrap();
    c.finish_operation("o1", Outcome::Completed).unwrap();
    let _ = c.begin_operation_as(&a, "o2", Category::Write, "write_file", &meta("alice", "k"));
    assert_eq!(c.open_effectful(g).unwrap(), 0);
    // "o2" was never recorded, so its id is still free
    c.begin_operation_as(
        &a,
        "o2",
        Category::Write,
        "write_file",
        &meta("alice", "other"),
    )
    .unwrap();
}

#[test]
fn a_failing_lock_is_an_error_never_ownership_and_contention_is_busy() {
    let dir = tmp("lockio");
    // a directory cannot be opened as the lock file: an I/O failure, not "owner" and not "busy"
    assert!(try_owner_lock(&dir).is_err());
    let path = dir.join("owner.lock");
    let first = match try_owner_lock(&path).unwrap() {
        LockOutcome::Acquired(l) => l,
        LockOutcome::Busy => panic!("an unheld lock must be acquired"),
    };
    assert!(matches!(try_owner_lock(&path).unwrap(), LockOutcome::Busy));
    drop(first);
    assert!(matches!(
        try_owner_lock(&path).unwrap(),
        LockOutcome::Acquired(_)
    ));
}

#[test]
fn a_storage_failure_while_admitting_changes_neither_the_lease_nor_the_holder() {
    let dir = tmp("storage-fail");
    let path = dir.join("c.db");
    let mut c = Coordinator::open(&path).unwrap();
    c.register_window(win("A", Some("ws-a"))).unwrap();
    let g = grant(c.activate("A").unwrap());
    // Break the journal underneath the coordinator.
    rusqlite::Connection::open(&path)
        .unwrap()
        .execute_batch("DROP INDEX operations_open; DROP INDEX operations_idempotency; ALTER TABLE operations RENAME TO operations_gone;")
        .unwrap();
    assert!(matches!(
        c.begin_operation(&adm("A", "ws-a", g), "op", Category::Write, "write_file"),
        Err(CoordError::Storage(_))
    ));
    let lease = c.lease().unwrap();
    assert_eq!((lease.state, lease.generation), (State::Active, g));
    assert_eq!(lease.window_id.as_deref(), Some("A"));
}
