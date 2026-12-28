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
fn reconciling_clears_unknown_outcomes_of_the_active_workspace_and_never_a_running_call() {
    let mut c = two_windows("reconcile-active");
    let g = grant(c.activate("A").unwrap());
    assert!(!c.reconcile().unwrap(), "there is nothing to reconcile");
    for op in ["lost", "running"] {
        c.begin_operation(&adm("A", "ws-a", g), op, Category::Execute, "t")
            .unwrap();
    }
    c.finish_operation("lost", Outcome::Unknown).unwrap();
    assert!(c.reconcile().unwrap());
    assert_eq!(c.lease().unwrap().state, State::Active);
    assert_eq!(
        c.get_operation("lost").unwrap().unwrap().state,
        "reconciled"
    );
    assert_eq!(
        c.get_operation("running").unwrap().unwrap().state,
        "dispatched"
    );
    assert_eq!(denied(c.deactivate("A", g)), Denied::Busy(1));
    c.finish_operation("running", Outcome::Completed).unwrap();
    c.deactivate("A", g).unwrap();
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
fn an_aborted_handoff_and_the_next_one_of_the_same_generation_are_told_apart() {
    let mut c = two_windows("abort-again");
    let g1 = grant(c.activate("A").unwrap());
    assert_eq!(c.pending_handoff().unwrap(), None);
    c.begin_operation(&adm("A", "ws-a", g1), "op", Category::Write, "write_file")
        .unwrap();
    c.activate("B").unwrap();
    let first = c.pending_handoff().unwrap();
    assert!(first.is_some());
    c.activate("B").unwrap(); // asking again is the same handoff
    assert_eq!(c.pending_handoff().unwrap(), first);
    c.window_gone("B").unwrap();
    assert_eq!(c.pending_handoff().unwrap(), None);
    c.register_window(win("B", Some("ws-b"))).unwrap();
    c.activate("B").unwrap();
    let second = c.pending_handoff().unwrap();
    assert!(second.is_some() && second != first);
    assert_eq!(c.lease().unwrap().generation, g1);
}

#[test]
fn losing_the_workspace_host_during_a_handoff_blocks_like_without_one() {
    let mut c = two_windows("host-handoff");
    let g1 = grant(c.activate("A").unwrap());
    c.begin_operation(
        &adm("A", "ws-a", g1),
        "op",
        Category::Execute,
        "run_command",
    )
    .unwrap();
    assert!(matches!(c.activate("B").unwrap(), Transfer::Waiting { .. }));
    c.set_host_connected("A", false).unwrap();
    let l = c.lease().unwrap();
    assert_eq!(
        (l.state, l.blocked_reason),
        (State::Blocked, Some(BlockReason::RemoteDisconnected))
    );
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
    assert!(matches!(
        Coordinator::open(&db),
        Err(CoordError::SchemaNewer(99))
    ));
}

#[test]
fn a_database_that_lost_its_lease_row_works_again_and_reuses_no_generation() {
    let db = tmp("no-lease").join("c.db");
    let g = {
        let mut c = Coordinator::open(&db).unwrap();
        c.register_window(win("A", Some("w"))).unwrap();
        grant(c.activate("A").unwrap())
    };
    rusqlite::Connection::open(&db)
        .unwrap()
        .execute("DELETE FROM lease", [])
        .unwrap();
    let mut c = Coordinator::open(&db).unwrap();
    c.register_window(win("B", Some("w"))).unwrap();
    assert!(grant(c.activate("B").unwrap()) > g);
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

fn jmeta<'a>(caller: &'a str, ingress: &'a str, summary: &'a str) -> OpMeta<'a> {
    OpMeta {
        caller,
        ingress: Some(ingress),
        summary: Some(summary),
        ..OpMeta::default()
    }
}

#[test]
fn the_journal_is_listed_newest_first_in_pages_without_overlap_and_records_who_and_how() {
    let mut c = two_windows("journal");
    let g = grant(c.activate("A").unwrap());
    let a = adm("A", "ws-a", g);
    for i in 0..7 {
        c.begin_operation_as(
            &a,
            &format!("op-{i}"),
            Category::Write,
            "edit_file",
            &jmeta(
                if i % 2 == 0 { "alice" } else { "bob" },
                "local-http",
                "edit_file",
            ),
        )
        .unwrap();
        c.finish_operation(&format!("op-{i}"), Outcome::Completed)
            .unwrap();
    }
    let f = |before, caller| OpFilter {
        before,
        caller,
        limit: 3,
        ..OpFilter::default()
    };
    let p1 = c.list_operations(&f(None, None)).unwrap();
    assert_eq!(
        p1.iter().map(|r| r.op_id.as_str()).collect::<Vec<_>>(),
        ["op-6", "op-5", "op-4"]
    );
    let p2 = c.list_operations(&f(Some(p1[2].seq), None)).unwrap();
    assert_eq!(
        p2.iter().map(|r| r.op_id.as_str()).collect::<Vec<_>>(),
        ["op-3", "op-2", "op-1"]
    );
    let p3 = c.list_operations(&f(Some(p2[2].seq), None)).unwrap();
    assert_eq!(p3.len(), 1);
    let alice = c.list_operations(&f(None, Some("alice"))).unwrap();
    assert!(alice.iter().all(|r| r.caller.as_deref() == Some("alice")));
    let one = c.get_operation("op-6").unwrap().unwrap();
    assert_eq!(
        (
            one.ingress.as_deref(),
            one.summary.as_deref(),
            one.state.as_str(),
            one.cancel_requested
        ),
        (Some("local-http"), Some("edit_file"), "completed", false)
    );
    assert!(one.started_ms.is_some() && one.updated_ms >= one.started_ms);
    assert!(c.get_operation("nope").unwrap().is_none());
}

#[test]
fn a_requested_stop_is_not_a_finished_operation_and_unknown_ones_stay_open() {
    let mut c = two_windows("cancelreq");
    let g = grant(c.activate("A").unwrap());
    let a = adm("A", "ws-a", g);
    c.begin_operation_as(
        &a,
        "op-run",
        Category::Execute,
        "run_command",
        &jmeta("alice", "local-http", "run_command"),
    )
    .unwrap();
    assert!(c.set_cancel_requested("op-run").unwrap());
    assert!(c.set_cancel_requested("op-run").unwrap(), "idempotent");
    let row = c.get_operation("op-run").unwrap().unwrap();
    assert_eq!(
        (row.state.as_str(), row.cancel_requested),
        ("dispatched", true)
    );
    assert_eq!(
        c.open_effectful(g).unwrap(),
        1,
        "still blocks until it really ends"
    );
    c.finish_operation("op-run", Outcome::Cancelled).unwrap();
    assert_eq!(c.open_effectful(g).unwrap(), 0);
    assert!(
        !c.set_cancel_requested("op-run").unwrap(),
        "a finished operation is not stopped again"
    );
    c.finish_operation("op-run", Outcome::Completed).unwrap();
    assert_eq!(
        c.get_operation("op-run").unwrap().unwrap().state,
        "cancelled",
        "a late completion never rewrites a terminal state"
    );
    // An operation of unknown fate is open and blocking, and a request to stop it does not clear it.
    c.begin_operation_as(
        &a,
        "op-lost",
        Category::Write,
        "edit_file",
        &jmeta("alice", "local-http", "edit_file"),
    )
    .unwrap();
    c.finish_operation("op-lost", Outcome::Unknown).unwrap();
    assert_eq!(c.open_effectful(g).unwrap(), 1);
    let open = c
        .list_operations(&OpFilter {
            blocking_only: true,
            limit: 10,
            ..OpFilter::default()
        })
        .unwrap();
    assert_eq!(
        open.iter().map(|r| r.op_id.as_str()).collect::<Vec<_>>(),
        ["op-lost"]
    );
}

#[test]
fn old_rows_are_pruned_but_open_and_unknown_rows_never_are() {
    let mut c = two_windows("prune");
    let g = grant(c.activate("A").unwrap());
    let a = adm("A", "ws-a", g);
    c.begin_operation_as(
        &a,
        "op-keep-unknown",
        Category::Write,
        "edit_file",
        &jmeta("alice", "x", "s"),
    )
    .unwrap();
    c.finish_operation("op-keep-unknown", Outcome::Unknown)
        .unwrap();
    for i in 0..2100 {
        let id = format!("op-{i}");
        c.begin_operation_as(
            &a,
            &id,
            Category::Read,
            "read_file",
            &jmeta("alice", "x", "s"),
        )
        .unwrap();
        c.finish_operation(&id, Outcome::Completed).unwrap();
    }
    let all = c
        .list_operations(&OpFilter {
            limit: 500,
            ..OpFilter::default()
        })
        .unwrap();
    assert_eq!(all.len(), 500);
    assert!(
        c.get_operation("op-keep-unknown").unwrap().is_some(),
        "an unknown outcome is never forgotten"
    );
    assert!(
        c.get_operation("op-0").unwrap().is_none(),
        "the oldest finished rows are gone"
    );
    assert!(c.get_operation("op-2099").unwrap().is_some());
}

#[test]
fn a_database_from_before_the_journal_columns_is_migrated_in_place() {
    let dir = tmp("migrate");
    let path = dir.join("c.db");
    {
        let conn = rusqlite::Connection::open(&path).unwrap();
        conn.execute_batch(
            "CREATE TABLE lease(id INTEGER PRIMARY KEY CHECK(id = 1), state TEXT NOT NULL, window_id TEXT, workspace TEXT, generation INTEGER NOT NULL, pending_target TEXT, blocked_reason TEXT);
             CREATE TABLE grants(generation INTEGER PRIMARY KEY, window_id TEXT NOT NULL, workspace TEXT NOT NULL, ended INTEGER NOT NULL DEFAULT 0, end_reason TEXT);
             CREATE TABLE operations(op_id TEXT PRIMARY KEY, generation INTEGER NOT NULL, category TEXT NOT NULL, tool TEXT NOT NULL, state TEXT NOT NULL, caller TEXT, idempotency_key TEXT, intent TEXT, agent_id TEXT, attempt INTEGER, source_revision TEXT, execution_workspace TEXT);
             INSERT INTO lease(id,state,generation) VALUES(1,'none',4);
             INSERT INTO operations(op_id,generation,category,tool,state,caller) VALUES('old-1',3,'write','edit_file','completed','alice');
             PRAGMA user_version = 1;",
        )
        .unwrap();
    }
    let mut c = Coordinator::open(&path).unwrap();
    let old = c.get_operation("old-1").unwrap().unwrap();
    assert_eq!(
        (old.state.as_str(), old.started_ms, old.ingress),
        ("completed", None, None)
    );
    assert_eq!(
        c.lease().unwrap().generation,
        4,
        "the generation counter is untouched"
    );
    let g = {
        c.register_window(win("A", Some("ws-a"))).unwrap();
        grant(c.activate("A").unwrap())
    };
    assert!(g > 4);
    c.begin_operation_as(
        &adm("A", "ws-a", g),
        "new-1",
        Category::Write,
        "edit_file",
        &jmeta("bob", "local-http", "s"),
    )
    .unwrap();
    assert!(
        c.get_operation("new-1")
            .unwrap()
            .unwrap()
            .started_ms
            .is_some()
    );
}

#[test]
fn a_nested_operation_names_the_operation_whose_code_made_it() {
    let mut c = two_windows("nested");
    let g = grant(c.activate("A").unwrap());
    let a = adm("A", "ws-a", g);
    c.begin_operation_as(
        &a,
        "eval-1",
        Category::Execute,
        "eval",
        &OpMeta {
            caller: "alice",
            ..OpMeta::default()
        },
    )
    .unwrap();
    c.begin_operation_as(
        &a,
        "child-1",
        Category::Write,
        "write_file",
        &OpMeta {
            caller: "alice",
            parent_operation: Some("eval-1"),
            ..OpMeta::default()
        },
    )
    .unwrap();
    assert_eq!(
        c.get_operation("child-1").unwrap().unwrap().parent_op,
        Some("eval-1".to_owned())
    );
    assert_eq!(c.get_operation("eval-1").unwrap().unwrap().parent_op, None);
}

#[test]
fn work_outlives_the_deadline_of_its_handoff_until_it_is_reconciled_or_its_window_is_gone() {
    let running = |c: &mut Coordinator| c.running_lease().unwrap().map(|l| l.generation);
    let overdue = |name: &str| {
        let mut c = two_windows(name);
        assert_eq!(c.running_lease().unwrap().map(|l| l.generation), None);
        let g1 = grant(c.activate("A").unwrap());
        c.begin_operation(
            &adm("A", "ws-a", g1),
            "op",
            Category::Execute,
            "run_command",
        )
        .unwrap();
        c.activate("B").unwrap();
        assert_eq!(running(&mut c), Some(g1), "a handoff that waits");
        assert!(c.settle_transfer(true).is_err());
        assert_eq!(c.lease().unwrap().state, State::Blocked);
        assert_eq!(running(&mut c), Some(g1), "the deadline ends the wait only");
        assert!(
            c.admit(&adm("A", "ws-a", g1)).is_err(),
            "nothing new starts"
        );
        c
    };
    let mut c = overdue("overdue-reconcile");
    c.window_gone("B").unwrap();
    assert!(
        running(&mut c).is_some(),
        "another window is not its window"
    );
    c.reconcile().unwrap();
    assert_eq!(running(&mut c), None);

    let mut c = overdue("overdue-window");
    c.window_gone("A").unwrap();
    assert_eq!(running(&mut c), None);

    let mut c = overdue("overdue-host");
    c.set_host_connected("A", false).unwrap();
    assert_eq!(running(&mut c), None);
}

#[test]
fn a_percent_sign_is_part_of_the_folder_name() {
    let folder = |path: &str| FolderUri {
        scheme: "file".into(),
        authority: String::new(),
        path: path.into(),
    };
    let id = |path: &str| workspace_identity("local", &[folder(path)]).unwrap();
    let paths = [
        "/w/100% done",
        "/w/50%",
        "/w/a%41",
        "/w/aA",
        "/w/a%zz",
        "/w/50",
    ];
    let ids: std::collections::BTreeSet<String> = paths.iter().map(|p| id(p)).collect();
    assert_eq!(ids.len(), paths.len());
    for p in paths {
        assert_eq!(canonical_folder(&folder(p)).unwrap(), format!("file://{p}"));
    }
    // Identities name stores on disk, so the one of an ordinary path must not move.
    assert_eq!(id("/home/u/Proj"), "ws1:342f95cc16aa1fadb0a8d553e7f32c8d");
}

#[test]
fn an_idempotency_key_stays_refused_however_many_calls_follow() {
    let mut c = two_windows("idem-busy");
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
    c.finish_operation("o1", Outcome::Completed).unwrap();
    for i in 0..2100 {
        let id = format!("later-{i}");
        c.begin_operation(&a, &id, Category::Read, "read_file")
            .unwrap();
        c.finish_operation(&id, Outcome::Completed).unwrap();
    }
    assert_eq!(
        denied(c.begin_operation_as(
            &a,
            "o2",
            Category::Write,
            "write_file",
            &meta("alice", "k1")
        )),
        Denied::Replayed("completed".into())
    );
}

#[test]
fn work_outside_the_workspace_does_not_block_it_after_a_restart() {
    let db = tmp("external-restart").join("c.db");
    {
        let mut c = Coordinator::open(&db).unwrap();
        c.register_window(win("A", Some("ws-a"))).unwrap();
        let g = grant(c.activate("A").unwrap());
        let a = adm("A", "ws-a", g);
        let outside = OpMeta {
            external: true,
            ..OpMeta::default()
        };
        c.begin_operation_as(&a, "out", Category::Execute, "browser_act", &outside)
            .unwrap();
        c.begin_operation(&a, "in", Category::Write, "write_file")
            .unwrap();
    }
    let mut c = Coordinator::open(&db).unwrap();
    assert_eq!(c.get_operation("out").unwrap().unwrap().state, "uncertain");
    assert_eq!(c.get_operation("in").unwrap().unwrap().state, "unknown");
}
