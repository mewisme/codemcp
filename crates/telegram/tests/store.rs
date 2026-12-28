//! Store behaviour against real SQLite files and real threads (synthetic ids only).

use std::sync::{Arc, Barrier};
use std::thread;

use codemcp_telegram::poller::Position;
use codemcp_telegram::store::{
    AccountStatus, CodeFailure, DecideOutcome, Identity, NotificationPrefs, NotifyLevel,
    NotifyMode, OutboxStatus, RequestState, Role, SessionState, Store, StoreError, SubmitOutcome,
};

const BOT: i64 = 4242;
const TTL: i64 = 300_000;
const T0: i64 = 1_000_000;

fn ident(user: i64) -> Identity {
    Identity {
        user_id: user,
        chat_id: user,
        username: Some(format!("user{user}")),
        first_name: format!("First{user}"),
        last_name: None,
        language_code: Some("en".into()),
    }
}

fn open() -> (tempfile::TempDir, Store) {
    let dir = tempfile::tempdir().unwrap();
    let s = Store::open(&dir.path().join("telegram.db")).unwrap();
    (dir, s)
}

fn pending(s: &Store, code: &str, user: i64, now: i64) -> (i64, bool) {
    match s.submit_request(BOT, code, &ident(user), now).unwrap() {
        SubmitOutcome::Pending { request, created } => (request.request_id, created),
        other => panic!("expected pending, got {other:?}"),
    }
}

#[test]
fn duplicate_request_is_idempotent() {
    let (_d, s) = open();
    let n = s.create_session(BOT, T0, TTL).unwrap();
    let (a, created) = pending(&s, &n.code, 1, T0 + 1);
    assert!(created);
    let (b, created) = pending(&s, &n.code, 1, T0 + 2);
    assert!(!created);
    assert_eq!(a, b);
    assert_eq!(s.pending_requests(T0 + 3).unwrap().len(), 1);
    assert_eq!(s.active_session(T0 + 3).unwrap().unwrap().pending, 1);
}

#[test]
fn deny_is_scoped_to_user_and_session() {
    let (_d, s) = open();
    let x = s.create_session(BOT, T0, TTL).unwrap();
    let (a, _) = pending(&s, &x.code, 1, T0);
    let DecideOutcome::Denied { request } = s.decide(a, false, T0 + 1, Role::Viewer).unwrap()
    else {
        panic!()
    };
    assert_eq!(request.state, RequestState::Denied);
    assert_eq!(
        s.submit_request(BOT, &x.code, &ident(1), T0 + 2).unwrap(),
        SubmitOutcome::DeniedForSession
    );
    // another user can still use the same code and be approved
    let (b, _) = pending(&s, &x.code, 2, T0 + 3);
    assert!(matches!(
        s.decide(b, true, T0 + 4, Role::Viewer).unwrap(),
        DecideOutcome::Approved { .. }
    ));
    // denied user with a regenerated code gets a new pending request
    let y = s.create_session(BOT, T0 + 5, TTL).unwrap();
    let (a2, created) = pending(&s, &y.code, 1, T0 + 6);
    assert!(created);
    assert_ne!(a, a2);
}

#[test]
fn winner_consumes_code_and_invalidates_competitors() {
    let (_d, s) = open();
    let x = s.create_session(BOT, T0, TTL).unwrap();
    let (a, _) = pending(&s, &x.code, 1, T0);
    let (b, _) = pending(&s, &x.code, 2, T0);
    let DecideOutcome::Approved { request, account } =
        s.decide(b, true, T0 + 1, Role::Viewer).unwrap()
    else {
        panic!()
    };
    assert_eq!(request.state, RequestState::Approved);
    assert_eq!((account.user_id, account.role), (2, Role::Viewer));
    assert_eq!(account.status, AccountStatus::Paired);
    assert_eq!(
        s.get_request(a).unwrap().unwrap().state,
        RequestState::Invalidated
    );
    let sess = s.session_state(x.session.session_id).unwrap().unwrap();
    assert_eq!(
        (sess.state, sess.consumed_by_user_id),
        (SessionState::Consumed, Some(2))
    );
    assert!(matches!(
        s.decide(a, true, T0 + 2, Role::Viewer),
        Err(StoreError::Consumed)
    ));
    assert_eq!(
        s.submit_request(BOT, &x.code, &ident(1), T0 + 3).unwrap(),
        SubmitOutcome::InvalidCode(CodeFailure::Consumed)
    );
    assert_eq!(
        s.submit_request(BOT, &x.code, &ident(3), T0 + 3).unwrap(),
        SubmitOutcome::InvalidCode(CodeFailure::Consumed)
    );
    assert!(s.pending_requests(T0 + 3).unwrap().is_empty());
}

#[test]
fn concurrent_approvals_have_exactly_one_winner() {
    for round in 0..20 {
        let dir = tempfile::tempdir().unwrap();
        let s = Arc::new(Store::open(&dir.path().join("telegram.db")).unwrap());
        let x = s.create_session(BOT, T0, TTL).unwrap();
        let ids: Vec<i64> = (1..=4).map(|u| pending(&s, &x.code, u, T0).0).collect();
        let gate = Arc::new(Barrier::new(ids.len()));
        let handles: Vec<_> = ids
            .iter()
            .map(|id| {
                let (s, gate, id) = (s.clone(), gate.clone(), *id);
                thread::spawn(move || {
                    gate.wait();
                    s.decide(id, true, T0 + 1, Role::Viewer)
                })
            })
            .collect();
        let results: Vec<_> = handles.into_iter().map(|h| h.join().unwrap()).collect();
        let wins = results
            .iter()
            .filter(|r| matches!(r, Ok(DecideOutcome::Approved { .. })))
            .count();
        let losses = results
            .iter()
            .filter(|r| matches!(r, Err(StoreError::Consumed)))
            .count();
        assert_eq!((wins, losses), (1, 3), "round {round}: {results:?}");
        assert_eq!(s.accounts(BOT).unwrap().len(), 1, "round {round}");
        let approved = ids
            .iter()
            .filter(|i| s.get_request(**i).unwrap().unwrap().state == RequestState::Approved)
            .count();
        assert_eq!(approved, 1);
    }
}

#[test]
fn concurrent_approve_and_regenerate_never_both_win() {
    for round in 0..20 {
        let dir = tempfile::tempdir().unwrap();
        let s = Arc::new(Store::open(&dir.path().join("telegram.db")).unwrap());
        let x = s.create_session(BOT, T0, TTL).unwrap();
        let (a, _) = pending(&s, &x.code, 1, T0);
        let gate = Arc::new(Barrier::new(2));
        let approve = {
            let (s, gate) = (s.clone(), gate.clone());
            thread::spawn(move || {
                gate.wait();
                s.decide(a, true, T0 + 1, Role::Viewer)
            })
        };
        let regen = {
            let (s, gate) = (s.clone(), gate.clone());
            thread::spawn(move || {
                gate.wait();
                s.create_session(BOT, T0 + 1, TTL)
            })
        };
        let approved = approve.join().unwrap();
        regen.join().unwrap().unwrap();
        let accounts = s.accounts(BOT).unwrap().len();
        match approved {
            Ok(DecideOutcome::Approved { .. }) => assert_eq!(accounts, 1, "round {round}"),
            Err(StoreError::Stale) => assert_eq!(accounts, 0, "round {round}"),
            other => panic!("round {round}: {other:?}"),
        }
        // The old code is dead in every interleaving.
        assert!(matches!(
            s.submit_request(BOT, &x.code, &ident(9), T0 + 2).unwrap(),
            SubmitOutcome::InvalidCode(_)
        ));
    }
}

#[test]
fn approve_after_expiry_regenerate_or_cancel_fails_typed() {
    let (_d, s) = open();
    let x = s.create_session(BOT, T0, TTL).unwrap();
    let (a, _) = pending(&s, &x.code, 1, T0);
    assert!(matches!(
        s.decide(a, true, T0 + TTL, Role::Viewer),
        Err(StoreError::Expired)
    ));
    assert_eq!(
        s.submit_request(BOT, &x.code, &ident(2), T0 + TTL).unwrap(),
        SubmitOutcome::InvalidCode(CodeFailure::Expired)
    );
    assert!(s.accounts(BOT).unwrap().is_empty());

    let y = s.create_session(BOT, T0 + TTL, TTL).unwrap();
    let (b, _) = pending(&s, &y.code, 1, T0 + TTL);
    let z = s.create_session(BOT, T0 + TTL + 1, TTL).unwrap();
    assert_eq!(
        s.get_request(b).unwrap().unwrap().state,
        RequestState::Invalidated
    );
    assert!(matches!(
        s.decide(b, true, T0 + TTL + 2, Role::Viewer),
        Err(StoreError::Stale)
    ));
    assert_eq!(
        s.submit_request(BOT, &y.code, &ident(1), T0 + TTL + 2)
            .unwrap(),
        SubmitOutcome::InvalidCode(CodeFailure::Revoked)
    );

    let (c, _) = pending(&s, &z.code, 1, T0 + TTL + 3);
    assert!(
        s.cancel_session(z.session.session_id, T0 + TTL + 4)
            .unwrap()
    );
    assert!(matches!(
        s.decide(c, false, T0 + TTL + 5, Role::Viewer),
        Err(StoreError::Stale)
    ));
    assert!(s.active_session(T0 + TTL + 5).unwrap().is_none());
    assert!(matches!(
        s.decide(999, true, T0, Role::Viewer),
        Err(StoreError::NotFound)
    ));
}

#[test]
fn consumed_code_stays_dead_after_restart_and_crash() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("telegram.db");
    let (code, a, b);
    {
        let s = Store::open(&path).unwrap();
        let x = s.create_session(BOT, T0, TTL).unwrap();
        code = x.code.clone();
        a = pending(&s, &code, 1, T0).0;
        b = pending(&s, &code, 2, T0).0;
        s.decide(a, true, T0 + 1, Role::Owner).unwrap();
        // dropped without any shutdown work: simulated crash after commit
    }
    let s = Store::open(&path).unwrap();
    assert_eq!(
        s.submit_request(BOT, &code, &ident(3), T0 + 2).unwrap(),
        SubmitOutcome::InvalidCode(CodeFailure::Consumed)
    );
    assert!(matches!(
        s.decide(b, true, T0 + 2, Role::Viewer),
        Err(StoreError::Consumed)
    ));
    let accounts = s.accounts(BOT).unwrap();
    assert_eq!(accounts.len(), 1);
    assert_eq!(accounts[0].role, Role::Owner);
    assert_eq!(
        s.get_request(b).unwrap().unwrap().state,
        RequestState::Invalidated
    );
}

#[test]
fn uncommitted_transaction_before_crash_leaves_no_trace() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("telegram.db");
    let s = Store::open(&path).unwrap();
    let x = s.create_session(BOT, T0, TTL).unwrap();
    let (a, _) = pending(&s, &x.code, 1, T0);
    {
        // A writer that performs the approval steps but dies before COMMIT.
        let mut c = rusqlite::Connection::open(&path).unwrap();
        let tx = c
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .unwrap();
        tx.execute(
            "UPDATE sessions SET state='consumed', consumed_by_user_id=1",
            [],
        )
        .unwrap();
        tx.execute("UPDATE requests SET state='approved'", [])
            .unwrap();
        tx.execute(
            "INSERT INTO accounts (bot_id,user_id,chat_id,first_name,role,status,paired_at_ms) \
             VALUES (4242,1,1,'x','viewer','paired',0)",
            [],
        )
        .unwrap();
        drop(tx);
    }
    drop(s);
    let s = Store::open(&path).unwrap();
    assert!(s.accounts(BOT).unwrap().is_empty());
    assert_eq!(
        s.get_request(a).unwrap().unwrap().state,
        RequestState::Pending
    );
    assert!(matches!(
        s.decide(a, true, T0 + 1, Role::Viewer).unwrap(),
        DecideOutcome::Approved { .. }
    ));
    assert_eq!(s.accounts(BOT).unwrap().len(), 1);
}

#[test]
fn paired_user_cannot_repair_or_change_role_with_a_new_code() {
    let (_d, s) = open();
    let x = s.create_session(BOT, T0, TTL).unwrap();
    let (a, _) = pending(&s, &x.code, 1, T0);
    s.decide(a, true, T0 + 1, Role::Viewer).unwrap();
    let y = s.create_session(BOT, T0 + 2, TTL).unwrap();
    assert_eq!(
        s.submit_request(BOT, &y.code, &ident(1), T0 + 3).unwrap(),
        SubmitOutcome::AlreadyPaired
    );
    assert!(s.pending_requests(T0 + 3).unwrap().is_empty());
    assert_eq!(s.account(BOT, 1).unwrap().unwrap().role, Role::Viewer);
}

#[test]
fn approving_an_identity_paired_meanwhile_is_a_conflict_that_keeps_the_session() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("telegram.db");
    let s = Store::open(&path).unwrap();
    let x = s.create_session(BOT, T0, TTL).unwrap();
    let (a, _) = pending(&s, &x.code, 1, T0);
    rusqlite::Connection::open(&path)
        .unwrap()
        .execute(
            "INSERT INTO accounts (bot_id,user_id,chat_id,first_name,role,status,paired_at_ms) \
             VALUES (4242,1,1,'x','owner','paired',0)",
            [],
        )
        .unwrap();
    let DecideOutcome::AlreadyPaired { request } = s.decide(a, true, T0 + 1, Role::Viewer).unwrap()
    else {
        panic!()
    };
    assert_eq!(request.state, RequestState::Invalidated);
    assert_eq!(s.account(BOT, 1).unwrap().unwrap().role, Role::Owner);
    assert_eq!(
        s.session_state(x.session.session_id)
            .unwrap()
            .unwrap()
            .state,
        SessionState::Active
    );
}

#[test]
fn revoke_removes_access_overrides_prefs_and_queued_messages() {
    let (_d, s) = open();
    let x = s.create_session(BOT, T0, TTL).unwrap();
    let (a, _) = pending(&s, &x.code, 1, T0);
    s.decide(a, true, T0, Role::Viewer).unwrap();
    s.set_override(BOT, 1, "monitoring.logs", Some(true))
        .unwrap();
    s.set_role(BOT, 1, Role::Operator).unwrap();
    let prefs = NotificationPrefs {
        events: [("approval.pending".to_string(), true)].into(),
        level: NotifyLevel::Standard,
        mode: NotifyMode::Immediate,
        quiet_hours: None,
        snoozed_until_ms: None,
    };
    s.set_prefs(BOT, 1, &prefs).unwrap();
    assert_eq!(s.prefs(BOT, 1).unwrap(), Some(prefs));
    let q = s.enqueue(BOT, 1, "notification", "hi", 1, T0).unwrap();
    let rev = s.settings().unwrap().revision;
    assert!(s.revoke(BOT, 1).unwrap());
    assert!(s.account(BOT, 1).unwrap().is_none());
    assert!(s.prefs(BOT, 1).unwrap().is_none());
    assert_eq!(
        s.outbox_row(q).unwrap().unwrap().status,
        OutboxStatus::Dropped
    );
    assert!(s.claim_next_due(T0 + 10).unwrap().is_none());
    assert!(s.settings().unwrap().revision > rev);
    assert!(!s.revoke(BOT, 1).unwrap());
    // re-pairing with a fresh code starts clean (no stale overrides)
    let y = s.create_session(BOT, T0 + 1, TTL).unwrap();
    let (b, _) = pending(&s, &y.code, 1, T0 + 1);
    s.decide(b, true, T0 + 2, Role::Viewer).unwrap();
    assert!(s.account(BOT, 1).unwrap().unwrap().overrides.is_empty());
    assert!(matches!(
        s.set_role(BOT, 77, Role::Owner),
        Err(StoreError::NotFound)
    ));
}

#[test]
fn accounts_are_isolated_by_bot_and_bot_change_revokes_sessions() {
    let (_d, s) = open();
    let x = s.create_session(BOT, T0, TTL).unwrap();
    let (a, _) = pending(&s, &x.code, 1, T0);
    s.decide(a, true, T0, Role::Viewer).unwrap();
    assert!(s.accounts(BOT + 1).unwrap().is_empty());
    assert!(s.account(BOT + 1, 1).unwrap().is_none());

    let y = s.create_session(BOT, T0 + 1, TTL).unwrap();
    let (b, _) = pending(&s, &y.code, 2, T0 + 1);
    // the code is not valid for another bot
    assert_eq!(
        s.submit_request(BOT + 1, &y.code, &ident(3), T0 + 1)
            .unwrap(),
        SubmitOutcome::InvalidCode(CodeFailure::Unknown)
    );
    assert_eq!(s.invalidate_for_bot_change(BOT + 1, T0 + 2).unwrap(), 1);
    assert_eq!(
        s.get_request(b).unwrap().unwrap().state,
        RequestState::Invalidated
    );
    assert_eq!(s.invalidate_for_bot_change(BOT + 1, T0 + 2).unwrap(), 0);
    // the old bot's account is still stored but invisible to the new bot
    assert_eq!(s.accounts(BOT).unwrap().len(), 1);
    assert!(s.accounts(BOT + 1).unwrap().is_empty());
}

#[test]
fn pairing_switch_and_pending_cap() {
    let (_d, s) = open();
    let x = s.create_session(BOT, T0, TTL).unwrap();
    s.set_pairing_allowed(false).unwrap();
    assert_eq!(
        s.submit_request(BOT, &x.code, &ident(1), T0).unwrap(),
        SubmitOutcome::PairingDisabled
    );
    s.set_pairing_allowed(true).unwrap();
    for u in 1..=8 {
        pending(&s, &x.code, u, T0);
    }
    assert_eq!(
        s.submit_request(BOT, &x.code, &ident(9), T0).unwrap(),
        SubmitOutcome::TooManyPending
    );
    // an existing requester is still idempotent when the cap is reached
    assert!(!pending(&s, &x.code, 1, T0).1);
    assert_eq!(
        s.submit_request(BOT, "not-a-real-code", &ident(9), T0)
            .unwrap(),
        SubmitOutcome::InvalidCode(CodeFailure::Unknown)
    );
}

#[test]
fn cursor_is_monotonic_and_per_bot() {
    let (_d, s) = open();
    assert_eq!(s.cursor(BOT).unwrap(), None);
    assert!(s.commit_cursor(BOT, 10, T0).unwrap());
    assert!(!s.commit_cursor(BOT, 9, T0 + 1).unwrap());
    assert!(!s.commit_cursor(BOT, 10, T0 + 1).unwrap());
    let at = |update_id, committed_at_ms| {
        Some(Position {
            update_id,
            committed_at_ms,
        })
    };
    assert_eq!(s.cursor(BOT).unwrap(), at(10, T0));
    assert!(s.commit_cursor(BOT, 11, T0 + 2).unwrap());
    assert_eq!(s.cursor(BOT).unwrap(), at(11, T0 + 2));
    assert_eq!(s.cursor(BOT + 1).unwrap(), None);
    assert!(s.commit_cursor(BOT + 1, 3, T0).unwrap());
    // A new sequence may start lower.
    s.restart_cursor(BOT, 4, T0 + 3).unwrap();
    assert_eq!(s.cursor(BOT).unwrap(), at(4, T0 + 3));
    assert!(s.commit_cursor(BOT, 5, T0 + 4).unwrap());
    assert_eq!(s.cursor(BOT + 1).unwrap(), at(3, T0));
}

#[test]
fn outbox_is_bounded_and_recovers_to_unknown() {
    let (_d, s) = open();
    for i in 0..510 {
        s.enqueue(BOT, 1, "notification", &format!("m{i}"), 1, T0 + i)
            .unwrap();
    }
    let c = s.outbox_counts().unwrap();
    assert_eq!((c.queued, c.evicted), (500, 10));
    let first = s.claim_next_due(T0 + 1000).unwrap().unwrap();
    assert_eq!(
        (first.text.as_str(), first.attempts, first.status),
        ("m10", 1, OutboxStatus::Sending)
    );
    let second = s.claim_next_due(T0 + 1000).unwrap().unwrap();
    assert!(s.mark_retry(second.id, "rate_limited", T0 + 5000).unwrap());
    assert!(!s.mark_sent(second.id).unwrap(), "no longer sending");
    assert!(s.claim_next_due(T0 + 1000).unwrap().unwrap().id > second.id);
    // crash: rows left sending must not be re-sent
    assert_eq!(s.recover_outbox().unwrap(), 2);
    assert_eq!(
        s.outbox_row(first.id).unwrap().unwrap().status,
        OutboxStatus::Unknown
    );
    assert!(!s.mark_sent(first.id).unwrap());
    let c = s.outbox_counts().unwrap();
    assert_eq!((c.sending, c.unknown, c.queued), (0, 2, 498));
    assert_eq!(s.purge_outbox(T0 + 100_000).unwrap(), 2);
    let long = "é".repeat(5000);
    let id = s.enqueue(BOT, 1, "reply", &long, 1, T0).unwrap();
    assert_eq!(
        s.outbox_row(id).unwrap().unwrap().text.chars().count(),
        4096
    );
}

#[test]
fn activity_is_bounded_sanitized_and_paged() {
    let (_d, s) = open();
    let secret = "123456:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw";
    let id = s
        .record_activity(
            T0,
            "pairing",
            "ok",
            Some(77),
            &format!("tok {secret}\u{7}\n end"),
        )
        .unwrap();
    let e = &s.list_activity(10, None).unwrap()[0];
    assert_eq!(e.id, id);
    assert_eq!(e.summary, "tok 123456:[redacted] end");
    for i in 0..1010 {
        s.record_activity(T0 + i, "t", "ok", None, &"x ".repeat(300))
            .unwrap();
    }
    let all = s.list_activity(200, None).unwrap();
    assert_eq!(all.len(), 200);
    assert!(all.iter().all(|e| e.summary.chars().count() <= 200));
    let page = s.list_activity(5, Some(all[4].id)).unwrap();
    assert_eq!(page[0].id, all[4].id - 1);
    assert_eq!(s.purge_activity(T0 + 1_000_000).unwrap(), 1000);
    let json = serde_json::to_value(e).unwrap();
    assert_eq!(json["userId"], "77");
}

#[test]
fn views_serialize_ids_as_decimal_strings() {
    let (_d, s) = open();
    let x = s.create_session(BOT, T0, TTL).unwrap();
    let big = 9_007_199_254_740_993_i64; // beyond 2^53
    let (a, _) = pending(&s, &x.code, big, T0);
    let r = s.get_request(a).unwrap().unwrap();
    let v = serde_json::to_value(&r).unwrap();
    assert_eq!(v["identity"]["userId"], "9007199254740993");
    assert_eq!(v["requestId"], a.to_string());
    assert_eq!(v["state"], "pending");
    let back: codemcp_telegram::store::PairingRequest = serde_json::from_value(v).unwrap();
    assert_eq!(back, r);
}

#[test]
fn identity_is_sanitized_and_bounded() {
    let (_d, s) = open();
    let x = s.create_session(BOT, T0, TTL).unwrap();
    let mut id = ident(5);
    id.first_name = format!("A\u{0}\u{202e}B\n{}", "z".repeat(500));
    id.username = Some("\u{1}".into());
    let SubmitOutcome::Pending { request, .. } = s.submit_request(BOT, &x.code, &id, T0).unwrap()
    else {
        panic!()
    };
    assert!(request.identity.first_name.chars().count() <= 128);
    assert!(!request.identity.first_name.contains('\n'));
    assert_eq!(request.identity.username, None);
}

#[test]
fn settings_features_and_revision() {
    let (_d, s) = open();
    let st = s.settings().unwrap();
    assert_eq!(
        (st.enabled, st.pairing_allowed, st.notifications_enabled),
        (false, true, true)
    );
    assert_eq!(st.revision, 0);
    let r1 = s.set_enabled(true).unwrap();
    let r2 = s.set_feature("monitoring.logs", true).unwrap();
    assert!(r2 > r1 && r1 > 0);
    assert!(s.feature_enabled("monitoring.logs", false).unwrap());
    assert!(s.feature_enabled("telegram.help", true).unwrap());
    assert_eq!(s.features().unwrap().len(), 1);
    s.set_bot_identity(BOT, "my_bot", T0).unwrap();
    let st = s.settings().unwrap();
    assert!(st.enabled && st.bot.as_ref().unwrap().username == "my_bot");
    s.set_notifications_enabled(false).unwrap();
    assert!(!s.settings().unwrap().notifications_enabled);
}

#[test]
fn file_never_contains_code_or_secrets() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("telegram.db");
    let s = Store::open(&path).unwrap();
    let x = s.create_session(BOT, T0, TTL).unwrap();
    let (a, _) = pending(&s, &x.code, 1, T0);
    // present the code and decide so that every table is touched
    s.decide(a, true, T0, Role::Viewer).unwrap();
    s.set_bot_identity(BOT, "my_bot", T0).unwrap();
    assert_eq!(x.code.len(), 22);
    assert!(
        x.code
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    );
    let wal = dir.path().join("telegram.db-wal");
    let before = std::fs::read(&path).unwrap();
    let wal_bytes = std::fs::read(&wal).unwrap_or_default();
    s.checkpoint().unwrap();
    let after = std::fs::read(&path).unwrap();
    for blob in [before, wal_bytes, after] {
        assert!(!blob.windows(22).any(|w| w == x.code.as_bytes()));
    }
}

#[test]
fn migration_sets_version_and_reopen_is_a_noop() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("sub").join("telegram.db");
    let s = Store::open(&path).unwrap();
    s.set_enabled(true).unwrap();
    drop(s);
    let version = |p: &std::path::Path| -> i64 {
        rusqlite::Connection::open(p)
            .unwrap()
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .unwrap()
    };
    assert_eq!(version(&path), 4);
    let s = Store::open(&path).unwrap();
    let st = s.settings().unwrap();
    assert!(st.enabled);
    assert_eq!(st.revision, 1);
    assert_eq!(version(&path), 4);
    drop(s);
    let c = rusqlite::Connection::open(&path).unwrap();
    c.pragma_update(None, "user_version", 99).unwrap();
    drop(c);
    assert!(matches!(
        Store::open(&path),
        Err(StoreError::UnsupportedVersion(99))
    ));
}

#[test]
fn language_is_initialised_once_and_changed_on_purpose() {
    let dir = tempfile::tempdir().unwrap();
    let s = Store::open(&dir.path().join("telegram.db")).unwrap();
    assert_eq!(s.settings().unwrap().language, None);
    assert!(s.init_language("vi").unwrap());
    // A later editor language never overrides what is already set.
    assert!(!s.init_language("en").unwrap());
    assert_eq!(s.settings().unwrap().language.as_deref(), Some("vi"));
    s.set_language("en").unwrap();
    assert_eq!(s.settings().unwrap().language.as_deref(), Some("en"));
    assert!(s.set_language("fr").is_err());
    assert!(s.init_language("xx").is_err());
}

#[test]
fn a_version_1_database_upgrades_in_place() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("telegram.db");
    let s = Store::open(&path).unwrap();
    s.set_enabled(true).unwrap();
    s.commit_cursor(BOT, 10, T0).unwrap();
    drop(s);
    let c = rusqlite::Connection::open(&path).unwrap();
    c.execute_batch(
        "ALTER TABLE settings DROP COLUMN language; ALTER TABLE cursors DROP COLUMN committed_at_ms;",
    )
    .unwrap();
    c.pragma_update(None, "user_version", 1).unwrap();
    drop(c);
    let s = Store::open(&path).unwrap();
    let st = s.settings().unwrap();
    assert!(st.enabled);
    assert_eq!(st.language, None);
    // The position is kept and counts as new, not as expired.
    let at = s.cursor(BOT).unwrap().unwrap();
    assert_eq!(at.update_id, 10);
    assert!(at.committed_at_ms > T0);
}

#[test]
fn corrupt_file_is_reported() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("telegram.db");
    std::fs::write(&path, vec![0x41u8; 8192]).unwrap();
    assert!(matches!(Store::open(&path), Err(StoreError::Corrupt)));
}

#[cfg(unix)]
#[test]
fn symlinked_path_is_refused_and_file_is_private() {
    use std::os::unix::fs::{PermissionsExt, symlink};
    let dir = tempfile::tempdir().unwrap();
    let real = dir.path().join("real.db");
    let link = dir.path().join("telegram.db");
    symlink(&real, &link).unwrap();
    assert!(matches!(Store::open(&link), Err(StoreError::UnsafePath(_))));
    let p = dir.path().join("own.db");
    drop(Store::open(&p).unwrap());
    assert_eq!(
        std::fs::metadata(&p).unwrap().permissions().mode() & 0o777,
        0o600
    );
}

#[test]
fn concurrent_submits_of_one_user_create_one_request() {
    for _ in 0..20 {
        let dir = tempfile::tempdir().unwrap();
        let s = Arc::new(Store::open(&dir.path().join("telegram.db")).unwrap());
        let x = s.create_session(BOT, T0, TTL).unwrap();
        let gate = Arc::new(Barrier::new(4));
        let hs: Vec<_> = (0..4)
            .map(|_| {
                let (s, gate, code) = (s.clone(), gate.clone(), x.code.clone());
                thread::spawn(move || {
                    gate.wait();
                    s.submit_request(BOT, &code, &ident(1), T0).unwrap()
                })
            })
            .collect();
        let outs: Vec<_> = hs.into_iter().map(|h| h.join().unwrap()).collect();
        let created = outs
            .iter()
            .filter(|o| matches!(o, SubmitOutcome::Pending { created: true, .. }))
            .count();
        assert_eq!(created, 1);
        assert_eq!(s.pending_requests(T0).unwrap().len(), 1);
    }
}
