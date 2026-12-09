//! Managed agents on a real database file: crash recovery, migrations, damaged files, secrets at
//! rest, atomic replacement, retention and the journal.
#![allow(missing_docs)]

use codemcp_agents::managed::store::SCHEMA_V1;
use codemcp_agents::managed::*;
use codemcp_protocol::Category;
use rusqlite::Connection;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};

const CTRL: &str = "ctrl:owner";

fn dir() -> PathBuf {
    static N: AtomicU32 = AtomicU32::new(0);
    let d = std::env::temp_dir().join(format!(
        "cm-managed-{}-{}",
        std::process::id(),
        N.fetch_add(1, Ordering::SeqCst)
    ));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

fn open(path: &Path, clock: &Arc<ManualClock>, limits: Limits) -> Manager {
    Manager::new(
        Store::open(path).unwrap(),
        clock.clone(),
        RecoveryPolicy::default(),
        limits,
    )
    .unwrap()
}

fn backend(followup: bool) -> BackendInfo {
    BackendInfo {
        id: "b".into(),
        kind: BackendKind::ManagedAutonomous,
        can_run_unattended: true,
        supports_tool_calls: true,
        supports_followup: followup,
        requires_login: false,
        capacity: 8,
        last_verified_ms: None,
        failure_reason: None,
    }
}

fn req(prompt: &str, followup: bool) -> SpawnRequest {
    SpawnRequest {
        controller: CTRL.into(),
        workspace_identity: "ws:A".into(),
        generation: 1,
        parent_id: None,
        parent_session: None,
        backend: backend(followup),
        scopes: vec![Category::Read],
        task_prompt: prompt.into(),
        idempotency_key: None,
    }
}

fn key_of(agent: &str, attempt: i64) -> SessionKey {
    SessionKey::new("ingress:chatgpt", &format!("sess-{agent}-{attempt}")).unwrap()
}

struct Live {
    id: String,
    t: SessionKey,
    claim: String,
}

fn launch(m: &Manager, prompt: &str, followup: bool) -> Live {
    let out = m.spawn(req(prompt, followup)).unwrap();
    let Some(Effect::SpawnAttempt {
        agent_id,
        attempt,
        claim_secret,
        ..
    }) = out.effects.into_iter().next()
    else {
        panic!("agent did not start");
    };
    let t = key_of(&agent_id, attempt);
    m.claim(&t, &agent_id, &claim_secret).unwrap();
    Live {
        id: agent_id,
        t,
        claim: claim_secret,
    }
}

fn state(m: &Manager, id: &str) -> String {
    m.get(CTRL, id).unwrap()["state"]
        .as_str()
        .unwrap()
        .to_string()
}

fn done(status: &str) -> CompleteInput {
    CompleteInput {
        status: status.into(),
        summary: "ok".into(),
        result_markdown: "# body".into(),
    }
}

fn contains(haystack: &[u8], needle: &str) -> bool {
    haystack
        .windows(needle.len())
        .any(|w| w == needle.as_bytes())
}

#[test]
fn recover_interrupts_the_living_and_keeps_what_was_committed() {
    let d = dir();
    let path = d.join("managed.sqlite");
    let clock = Arc::new(ManualClock::new(5_000_000));
    let limits = Limits {
        max_total: 2,
        ..Limits::default()
    };
    let (finished, running, idle, queued, starting);
    {
        let m = open(&path, &clock, limits.clone());
        let a = launch(&m, "finished", false);
        m.complete(&a.t, done("completed")).unwrap();
        m.finish_completion(&a.id, 1).unwrap();
        finished = a.id;
        let b = launch(&m, "running", false);
        m.attempt_started(&b.id, 1, json!({"pid": 77})).unwrap();
        running = b.id;
        // fill the second slot, then the queue
        let c = launch(&m, "idle", true);
        m.complete(&c.t, done("partial")).unwrap();
        m.finish_completion(&c.id, 1).unwrap();
        idle = c.id;
        let d2 = m.spawn(req("starting", false)).unwrap();
        starting = d2.agent_id;
        let e = m.spawn(req("queued", false)).unwrap();
        let e2 = m.spawn(req("queued too", false)).unwrap();
        assert_eq!(e.state, AgentState::Queued);
        queued = vec![e.agent_id, e2.agent_id];
        assert_eq!(state(&m, &idle), "idle");
    }
    let m = open(&path, &clock, limits);
    let orphans = m.recover().unwrap();
    assert_eq!(
        orphans,
        vec![OrphanResource {
            agent_id: running.clone(),
            attempt: 1,
            resource: json!({"pid": 77})
        }]
    );
    assert_eq!(state(&m, &finished), "completed");
    let v = m.get(CTRL, &finished).unwrap();
    assert_eq!(v["result"]["resultMarkdown"], "# body");
    assert_eq!(v["result"]["provenance"], "child-attested");
    for id in [&running, &idle, &starting]
        .into_iter()
        .chain(queued.iter())
    {
        assert_eq!(state(&m, id), "interrupted", "{id}");
    }
    assert_eq!(
        m.get(CTRL, &running).unwrap()["statusReason"],
        "gateway_restart"
    );
    // a committed completion of an interrupted agent is not lost
    assert_eq!(m.get(CTRL, &idle).unwrap()["result"]["status"], "partial");
    assert!(m.reconcile_blockers().unwrap().is_empty());
    let notes: Vec<String> = m
        .events(&running)
        .unwrap()
        .into_iter()
        .map(|e| e.1)
        .collect();
    assert!(notes.contains(&"gateway restarted; not resumed".to_string()));
    // nothing from before the restart can authenticate or run again
    assert!(m.tick().unwrap().is_empty());
    assert!(m.recover().unwrap().is_empty(), "idempotent");
    // and the instance is usable
    assert_eq!(
        m.spawn(req("fresh", false)).unwrap().state,
        AgentState::Starting
    );
}

#[test]
fn recovery_revokes_the_sessions_of_a_previous_run() {
    let d = dir();
    let path = d.join("managed.sqlite");
    let clock = Arc::new(ManualClock::new(1));
    let live;
    {
        let m = open(&path, &clock, Limits::default());
        live = launch(&m, "task", false);
    }
    let m = open(&path, &clock, Limits::default());
    assert!(
        m.authority(&live.t).is_ok(),
        "before recover the row is still live"
    );
    m.recover().unwrap();
    assert_eq!(m.authority(&live.t), Err(AuthError::Revoked));
    let binding = m.session_binding(&live.t).unwrap();
    assert!(!binding.active, "known as a child, no longer active");
    // the dead session can never claim anything again
    let next = m.spawn(req("fresh", false)).unwrap();
    let Some(Effect::SpawnAttempt {
        agent_id,
        claim_secret,
        ..
    }) = next.effects.into_iter().next()
    else {
        panic!("agent did not start");
    };
    assert_eq!(
        m.claim(&live.t, &agent_id, &claim_secret),
        Err(ClaimError::Rejected)
    );
}

#[test]
fn schema_versions_migrate_in_place_and_newer_ones_fail_closed() {
    let d = dir();
    let clock = Arc::new(ManualClock::new(1));

    // a v1 database written by the previous library version opens, migrates and works
    let v1 = d.join("v1.sqlite");
    {
        let c = Connection::open(&v1).unwrap();
        c.execute_batch(SCHEMA_V1).unwrap();
        c.pragma_update(None, "user_version", 1).unwrap();
        let backend_json = serde_json::to_string(&backend(false)).unwrap();
        c.execute(
            "INSERT INTO agents (id, root_id, depth, controller, backend_id, backend_json,
                workspace_identity, generation, scopes, task_prompt_hash, task_prompt, summary,
                state, revision, attempt, max_attempts, turn, turn_first_attempt, created_ms,
                updated_ms, state_since_ms, last_activity_ms)
             VALUES ('magent-0000000000000001', 'magent-0000000000000001', 0, 'ctrl:owner', 'b',
                ?1, 'ws:A', 1, 'read', 'h', 'old task', 'old task', 'working', 1, 1, 3, 1, 1, 1,
                1, 1, 1)",
            [&backend_json],
        )
        .unwrap();
        c.execute(
            "INSERT INTO attempts (agent_id, attempt, transport_hash, claim_hash,
                claim_expires_ms, claimed_session, claimed_ms, state, started_ms)
             VALUES ('magent-0000000000000001', 1, 'th', 'ch', 100, 'label', 5, 'claimed', 1)",
            [],
        )
        .unwrap();
    }
    let m = open(&v1, &clock, Limits::default());
    let old = m.owner_get("magent-0000000000000001").unwrap();
    assert_eq!(old["state"], "working");
    assert_eq!(old["summary"], "old task");
    // the previous run's work is interrupted by recovery as usual, and new work starts
    m.recover().unwrap();
    assert_eq!(
        m.owner_get("magent-0000000000000001").unwrap()["state"],
        "interrupted"
    );
    let sp = launch(&m, "task", false);
    assert!(m.authority(&sp.t).is_ok());
    drop(m);
    let c = Connection::open(&v1).unwrap();
    let version: i64 = c
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(version, 2);
    let columns = |table: &str| -> Vec<String> {
        c.prepare(&format!("SELECT name FROM pragma_table_info('{table}')"))
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .map(Result::unwrap)
            .collect()
    };
    let attempts = columns("attempts");
    assert!(attempts.contains(&"session_hash".to_string()));
    assert!(!attempts.contains(&"transport_hash".to_string()));
    assert!(!attempts.contains(&"claimed_session".to_string()));
    assert!(columns("agents").contains(&"parent_session_hash".to_string()));
    drop(c);

    // a fresh file is created at the current version; reopening is idempotent and keeps data
    let fresh = d.join("fresh.sqlite");
    for _ in 0..3 {
        drop(open(&fresh, &clock, Limits::default()));
    }
    let m = open(&fresh, &clock, Limits::default());
    m.spawn(req("kept", false)).unwrap();
    drop(m);
    assert_eq!(
        open(&fresh, &clock, Limits::default())
            .owner_list(&ListFilter::default())
            .len(),
        1
    );
    let version: i64 = Connection::open(&fresh)
        .unwrap()
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(version, 2);

    // newer: refused and not rewritten
    let newer = d.join("newer.sqlite");
    drop(open(&newer, &clock, Limits::default()));
    Connection::open(&newer)
        .unwrap()
        .pragma_update(None, "user_version", 99)
        .unwrap();
    let before = std::fs::read(&newer).unwrap();
    assert!(matches!(Store::open(&newer), Err(StoreError::Newer(99))));
    assert_eq!(std::fs::read(&newer).unwrap(), before);
}

#[test]
fn a_damaged_file_is_reported_not_papered_over() {
    let d = dir();
    let bad = d.join("bad.sqlite");
    std::fs::write(&bad, b"this is certainly not a database file".repeat(50)).unwrap();
    assert!(matches!(Store::open(&bad), Err(StoreError::Corrupt)));
    assert_eq!(
        std::fs::read(&bad).unwrap(),
        b"this is certainly not a database file".repeat(50),
        "left for the caller to quarantine"
    );
    let empty = d.join("empty.sqlite");
    std::fs::write(&empty, b"").unwrap();
    assert!(
        Store::open(&empty).is_ok(),
        "an empty file is a new database"
    );
}

#[test]
fn raw_secrets_and_sessions_never_reach_the_database_file() {
    let d = dir();
    let path = d.join("managed.sqlite");
    let clock = Arc::new(ManualClock::new(1));
    let m = open(&path, &clock, Limits::default());
    let live = launch(&m, "task", true);
    m.checkpoint(&live.t, "notes", None).unwrap();
    m.complete(&live.t, done("completed")).unwrap();
    m.finish_completion(&live.id, 1).unwrap();
    let Some(Effect::SpawnAttempt {
        claim_secret: c2, ..
    }) = m
        .send(CTRL, &live.id, "again", None)
        .unwrap()
        .into_iter()
        .next()
    else {
        panic!("follow-up did not start");
    };
    let mut with_parent = req("with a parent session", false);
    with_parent.parent_session = SessionKey::new("ingress:parent", "parent-raw-session-id");
    m.spawn(with_parent).unwrap();
    let raw_session = format!("sess-{}-1", live.id);
    let scan = |label: &str| {
        let mut bytes = std::fs::read(&path).unwrap();
        if let Ok(wal) = std::fs::read(path.with_extension("sqlite-wal")) {
            bytes.extend(wal);
        }
        for raw in [
            live.claim.as_str(),
            c2.as_str(),
            raw_session.as_str(),
            "parent-raw-session-id",
            "ingress:parent",
        ] {
            assert!(
                !contains(&bytes, raw),
                "raw value in the database ({label})"
            );
        }
        // the scan is meaningful: the hashes are there
        for hash in [
            sha256_hex(&live.claim),
            sha256_hex(&c2),
            sha256_hex(&format!("ingress:chatgpt\0{raw_session}")),
            sha256_hex("ingress:parent\0parent-raw-session-id"),
        ] {
            assert!(contains(&bytes, &hash), "hash expected ({label})");
        }
    };
    scan("live");
    drop(m);
    scan("closed");
}

#[test]
fn replacing_an_attempt_is_atomic() {
    let d = dir();
    let path = d.join("managed.sqlite");
    let clock = Arc::new(ManualClock::new(1));
    let m = open(&path, &clock, Limits::default());
    let live = launch(&m, "task", true);
    m.complete(&live.t, done("completed")).unwrap();
    m.finish_completion(&live.id, 1).unwrap();
    assert_eq!(state(&m, &live.id), "idle");

    // a second connection makes the insert of attempt 2 fail after the old one was fenced
    let saboteur = Connection::open(&path).unwrap();
    saboteur
        .busy_timeout(std::time::Duration::from_secs(5))
        .unwrap();
    saboteur
        .execute_batch(
            "CREATE TRIGGER boom BEFORE INSERT ON attempts WHEN NEW.attempt = 2
             BEGIN SELECT RAISE(ABORT, 'injected'); END;",
        )
        .unwrap();
    assert_eq!(
        m.send(CTRL, &live.id, "again", None),
        Err(ManagedError::Storage)
    );
    // nothing moved: still idle on attempt 1, and attempt 1 was not left half-fenced
    let v = m.get(CTRL, &live.id).unwrap();
    assert_eq!(
        (
            v["state"].as_str().unwrap(),
            v["attempt"].as_i64().unwrap(),
            v["turn"].as_i64().unwrap()
        ),
        ("idle", 1, 1)
    );
    let rows: Vec<(i64, String)> = saboteur
        .prepare("SELECT attempt, state FROM attempts")
        .unwrap()
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    assert_eq!(rows, vec![(1, "claimed".to_string())]);

    saboteur.execute_batch("DROP TRIGGER boom").unwrap();
    let Some(Effect::SpawnAttempt { claim_secret, .. }) = m
        .send(CTRL, &live.id, "again", None)
        .unwrap()
        .into_iter()
        .next()
    else {
        panic!("follow-up did not start");
    };
    let rows: Vec<(i64, String)> = saboteur
        .prepare("SELECT attempt, state FROM attempts ORDER BY attempt")
        .unwrap()
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    assert_eq!(
        rows,
        vec![(1, "fenced".to_string()), (2, "issued".to_string())]
    );
    assert_eq!(m.authority(&live.t), Err(AuthError::Revoked));
    assert!(
        m.claim(&key_of(&live.id, 2), &live.id, &claim_secret)
            .is_ok()
    );
}

#[test]
fn a_failed_retry_insert_leaves_the_agent_in_backoff() {
    let d = dir();
    let path = d.join("managed.sqlite");
    let clock = Arc::new(ManualClock::new(1));
    let m = open(&path, &clock, Limits::default());
    let live = launch(&m, "task", false);
    m.attempt_exited(&live.id, 1, ExitInfo::default()).unwrap();
    assert_eq!(state(&m, &live.id), "backoff");
    let saboteur = Connection::open(&path).unwrap();
    saboteur
        .execute_batch(
            "CREATE TRIGGER boom BEFORE INSERT ON attempts BEGIN SELECT RAISE(ABORT, 'x'); END;",
        )
        .unwrap();
    clock.advance_secs(2);
    assert_eq!(m.tick(), Err(ManagedError::Storage));
    assert_eq!(state(&m, &live.id), "backoff");
    saboteur.execute_batch("DROP TRIGGER boom").unwrap();
    assert_eq!(m.tick().unwrap().len(), 1);
    assert_eq!(state(&m, &live.id), "starting");
}

#[test]
fn terminal_agents_are_pruned_by_count_and_age() {
    let d = dir();
    let path = d.join("managed.sqlite");
    let clock = Arc::new(ManualClock::new(10_000_000_000));
    let limits = Limits {
        max_total: 1,
        max_queue: 400,
        max_children_per_parent: 8,
        max_depth: 1,
        max_agents_per_controller: 1000,
    };
    let ids: Vec<String> = {
        let m = open(&path, &clock, limits.clone());
        m.spawn(req("runner", false)).unwrap();
        let ids: Vec<String> = (0..205)
            .map(|i| {
                m.spawn(req(&format!("queued {i}"), false))
                    .unwrap()
                    .agent_id
            })
            .collect();
        for id in &ids {
            m.cancel(CTRL, id).unwrap();
        }
        ids
    };
    let m = open(&path, &clock, limits);
    let all = m.owner_list(&ListFilter::default());
    let terminal = all.iter().filter(|v| v["state"] == "cancelled").count();
    assert_eq!(terminal, 200);
    assert_eq!(all.len(), 201, "the live agent is never pruned");
    for gone in &ids[..5] {
        assert!(
            m.owner_get(gone).is_none(),
            "{gone} should be the oldest and be gone"
        );
    }
    assert!(m.owner_get(&ids[204]).is_some());
    clock.advance(std::time::Duration::from_secs(8 * 24 * 3600));
    m.tick().unwrap();
    let left = m.owner_list(&ListFilter::default());
    assert!(
        left.iter().all(|v| v["state"] != "cancelled"),
        "older than 7 days"
    );
}

#[test]
fn the_journal_is_bounded_clipped_and_server_only() {
    let clock = Arc::new(ManualClock::new(1));
    let m = Manager::new(
        Store::open_in_memory().unwrap(),
        clock.clone(),
        RecoveryPolicy::default(),
        Limits::default(),
    )
    .unwrap();
    let live = launch(&m, "task", false);
    let note = |text: &str| Fact {
        kind: FactKind::Note,
        text: text.into(),
    };
    for i in 0..33 {
        m.record_fact(&live.id, 1, note(&format!("n{i}"))).unwrap();
    }
    let facts = m.facts(&live.id).unwrap();
    assert_eq!(facts.len(), 32);
    assert_eq!(
        (facts[0].text.as_str(), facts[31].text.as_str()),
        ("n1", "n32")
    );

    let long = "x ".repeat(257);
    assert_eq!(long.trim().len(), 513);
    m.record_fact(&live.id, 1, note(&long)).unwrap();
    assert_eq!(m.facts(&live.id).unwrap().last().unwrap().text.len(), 512);

    m.record_fact(
        &live.id,
        1,
        Fact {
            kind: FactKind::PathChanged,
            text: "crates/agents/src/managed/manager.rs".into(),
        },
    )
    .unwrap();
    m.record_fact(
        &live.id,
        1,
        Fact {
            kind: FactKind::TestResult,
            text: "cargo test: exit 0".into(),
        },
    )
    .unwrap();
    let before = m.facts(&live.id).unwrap().len();
    for bad in [
        format!("token {}", "ab".repeat(32)),
        "Authorization: Bearer abc".to_string(),
        "key sk-abcdefghijklmnop".to_string(),
        "   ".to_string(),
    ] {
        assert!(
            matches!(
                m.record_fact(&live.id, 1, note(&bad)),
                Err(ManagedError::Invalid(_))
            ),
            "{bad}"
        );
    }
    assert_eq!(m.facts(&live.id).unwrap().len(), before);
    // facts about an attempt that is no longer current are refused
    assert_eq!(
        m.record_fact(&live.id, 2, note("late")),
        Err(ManagedError::Conflict("stale_attempt".into()))
    );
    assert_eq!(
        m.record_fact("magent-0000000000000000", 1, note("x")),
        Err(ManagedError::NotFound)
    );
    m.cancel(CTRL, &live.id).unwrap();
    m.attempt_exited(&live.id, 1, ExitInfo::default()).unwrap();
    assert_eq!(
        m.record_fact(&live.id, 1, note("after the end")),
        Err(ManagedError::Conflict("stale_attempt".into()))
    );
    let _: Value = m.get(CTRL, &live.id).unwrap();
}

#[test]
fn events_are_bounded() {
    let clock = Arc::new(ManualClock::new(1));
    let m = Manager::new(
        Store::open_in_memory().unwrap(),
        clock.clone(),
        RecoveryPolicy {
            max_attempts: 10,
            ..RecoveryPolicy::default()
        },
        Limits::default(),
    )
    .unwrap();
    let live = launch(&m, "task", true);
    // each follow-up cycle writes several events
    let mut t = live.t.clone();
    for turn in 1..=90i64 {
        m.complete(&t, done("completed")).unwrap();
        m.finish_completion(&live.id, turn).unwrap();
        let Some(Effect::SpawnAttempt {
            attempt,
            claim_secret,
            ..
        }) = m
            .send(CTRL, &live.id, "more", None)
            .unwrap()
            .into_iter()
            .next()
        else {
            panic!("no follow-up");
        };
        t = key_of(&live.id, attempt);
        m.claim(&t, &live.id, &claim_secret).unwrap();
    }
    let events = m.events(&live.id).unwrap();
    assert_eq!(events.len(), 200);
    assert!(events.last().unwrap().1.contains("starting -> working"));
}
