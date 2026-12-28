//! Poller semantics against the in-process fake Bot API.
#![cfg(feature = "fake")]

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use codemcp_telegram::api::Client;
use codemcp_telegram::fake::FakeTelegram;
use codemcp_telegram::ingress::Inbound;
use codemcp_telegram::poller::{
    Cursor, CursorError, Handler, HandlerOutcome, Poller, PollerConfig, PollerHandle, PollerState,
    Position, StartError,
};
use serde_json::json;
use tokio::sync::watch;

const TOKEN: &str = "123456:TEST_fake_token_value";

type Log = Arc<Mutex<Vec<String>>>;

struct MemCursor {
    value: Mutex<Option<Position>>,
    log: Log,
}

impl MemCursor {
    fn set(&self, id: i64) {
        *self.value.lock().unwrap() = Some(Position {
            update_id: id,
            committed_at_ms: now_ms() as i64,
        });
    }

    fn id(&self) -> Option<i64> {
        self.value.lock().unwrap().map(|p| p.update_id)
    }
}

impl Cursor for MemCursor {
    fn load(&self) -> Result<Option<Position>, CursorError> {
        Ok(*self.value.lock().unwrap())
    }
    fn commit(&self, id: i64) -> Result<(), CursorError> {
        assert!(self.id().is_some_and(|c| c < id), "commit only moves up");
        self.log.lock().unwrap().push(format!("c{id}"));
        self.set(id);
        Ok(())
    }
    fn restart(&self, id: i64) -> Result<(), CursorError> {
        self.log.lock().unwrap().push(format!("r{id}"));
        self.set(id);
        Ok(())
    }
}

struct ScriptHandler {
    log: Log,
    script: Mutex<VecDeque<HandlerOutcome>>,
}

impl Handler for ScriptHandler {
    async fn handle(&self, inbound: Inbound) -> HandlerOutcome {
        self.log
            .lock()
            .unwrap()
            .push(format!("h{}", inbound.update_id));
        self.script
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(HandlerOutcome::Done)
    }
}

struct Rig {
    fake: FakeTelegram,
    log: Log,
    cursor: Arc<MemCursor>,
    handler: Arc<ScriptHandler>,
    handle: PollerHandle,
    rx: watch::Receiver<PollerState>,
}

fn config() -> PollerConfig {
    let mut c = PollerConfig::new(777, "FakeBot");
    c.long_poll_secs = 1;
    c.backoff_min = Duration::from_millis(20);
    c.backoff_max = Duration::from_millis(80);
    c.conflict_backoff = Duration::from_millis(100);
    c
}

async fn rig(cursor: Option<i64>, script: &[HandlerOutcome], cfg: PollerConfig) -> Rig {
    let fake = FakeTelegram::start(TOKEN, 777, "FakeBot").await;
    start_on(fake, cursor, script, cfg)
}

fn start_on(
    fake: FakeTelegram,
    cursor: Option<i64>,
    script: &[HandlerOutcome],
    cfg: PollerConfig,
) -> Rig {
    let at = cursor.map(|update_id| Position {
        update_id,
        committed_at_ms: now_ms() as i64,
    });
    let client = fake.client();
    start_from(fake, client, at, script, cfg)
}

fn start_from(
    fake: FakeTelegram,
    client: Client,
    cursor: Option<Position>,
    script: &[HandlerOutcome],
    cfg: PollerConfig,
) -> Rig {
    let log: Log = Arc::default();
    let cursor = Arc::new(MemCursor {
        value: Mutex::new(cursor),
        log: log.clone(),
    });
    let handler = Arc::new(ScriptHandler {
        log: log.clone(),
        script: Mutex::new(script.iter().copied().collect()),
    });
    let handle = PollerHandle::new();
    let rx = handle
        .start(Poller::new(cfg), client, cursor.clone(), handler.clone())
        .unwrap();
    Rig {
        fake,
        log,
        cursor,
        handler,
        handle,
        rx,
    }
}

async fn until(what: &str, mut cond: impl FnMut() -> bool) {
    for _ in 0..500 {
        if cond() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("timed out waiting for {what}");
}

async fn state(
    rx: &mut watch::Receiver<PollerState>,
    what: &str,
    pred: impl Fn(&PollerState) -> bool,
) {
    let reached = matches!(
        tokio::time::timeout(Duration::from_secs(8), rx.wait_for(|s| pred(s))).await,
        Ok(Ok(_))
    );
    assert!(
        reached,
        "timed out waiting for state {what}, now {:?}",
        *rx.borrow()
    );
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}

fn events(r: &Rig) -> Vec<String> {
    r.log.lock().unwrap().clone()
}

#[tokio::test]
async fn commit_follows_handler_in_id_order() {
    let r = rig(None, &[], config()).await;
    for _ in 0..3 {
        r.fake.push_private_message(42, "/help");
    }
    until("3 commits", || events(&r).len() == 6).await;
    assert_eq!(events(&r), ["h1", "r1", "h2", "c2", "h3", "c3"]);
    assert_eq!(r.cursor.id(), Some(3));
    until("offset 4 requested", || {
        r.fake.requested_offsets().contains(&4)
    })
    .await;
    r.handle.stop().await;
}

#[tokio::test]
async fn rejected_updates_are_committed_without_reaching_the_handler() {
    let r = rig(None, &[], config()).await;
    r.fake.push_update(
        json!({"channel_post": {"message_id": 1, "chat": {"id": -5, "type": "channel"}}}),
    );
    r.fake.push_private_message(42, "/help");
    until("the second commit", || events(&r).contains(&"c2".into())).await;
    assert_eq!(events(&r), ["r1", "h2", "c2"]);
    r.handle.stop().await;
}

#[tokio::test]
async fn a_page_of_a_proxy_does_not_stop_the_poller() {
    let r = rig(None, &[], config()).await;
    r.fake
        .fail_next("getUpdates", 401, json!("<html>sign in</html>"));
    r.fake
        .fail_next("getUpdates", 404, json!("<html>not found</html>"));
    r.fake.push_private_message(42, "/help");
    until("the update", || events(&r).contains(&"r1".to_string())).await;
    assert!(r.handle.is_running());
    r.handle.stop().await;
}

#[tokio::test]
async fn retry_does_not_commit_and_redelivers() {
    let r = rig(None, &[HandlerOutcome::Retry], config()).await;
    r.fake.push_private_message(42, "/help");
    r.fake.push_private_message(42, "/status");
    until("commit", || events(&r).contains(&"c2".to_string())).await;
    assert_eq!(events(&r), ["h1", "h1", "r1", "h2", "c2"]);
    let _ = &r.handler;
    r.handle.stop().await;
}

fn upd(id: i64) -> serde_json::Value {
    json!({"update_id": id, "message": {
        "message_id": id, "date": 0,
        "from": {"id": 42, "is_bot": false, "first_name": "A"},
        "chat": {"id": 42, "type": "private"}, "text": "/help"}})
}

/// Makes the next poll answer with these updates whatever its offset is, as the real server does for an offset
/// far above a new sequence.
fn serve(fake: &FakeTelegram, ids: &[i64]) {
    let updates: Vec<_> = ids.iter().map(|id| upd(*id)).collect();
    fake.fail_next("getUpdates", 200, json!({"ok": true, "result": updates}));
}

#[tokio::test]
async fn a_sequence_that_restarts_lower_is_handled_once_and_the_cursor_follows() {
    let fake = FakeTelegram::start(TOKEN, 777, "FakeBot").await;
    serve(&fake, &[6, 5]);
    // The last update of a batch sent again is not a new sequence.
    serve(&fake, &[6]);
    let r = start_on(fake, Some(1000), &[], config());
    until("both updates", || events(&r).contains(&"c6".into())).await;
    until("the next offset", || {
        r.fake.requested_offsets().contains(&7)
    })
    .await;
    assert_eq!(events(&r), ["h5", "r5", "h6", "c6"]);
    assert_eq!(r.cursor.id(), Some(6));
    // The new sequence goes on.
    r.fake.push_update(upd(7));
    until("the third update", || events(&r).contains(&"c7".into())).await;
    r.handle.stop().await;
}

#[tokio::test]
async fn a_cursor_older_than_the_sequence_lifetime_asks_from_the_start() {
    let day = 24 * 3_600_000;
    for (age, first_offset) in [(5 * day, 1001), (7 * day, 0)] {
        let fake = FakeTelegram::start(TOKEN, 777, "FakeBot").await;
        let client = fake.client();
        let at = Position {
            update_id: 1000,
            committed_at_ms: now_ms() as i64 - age,
        };
        let r = start_from(fake, client, Some(at), &[], config());
        until("a poll", || !r.fake.requested_offsets().is_empty()).await;
        assert_eq!(r.fake.requested_offsets()[0], first_offset);
        if first_offset == 0 {
            r.fake.push_update(upd(5));
            r.fake.push_update(upd(6));
            until("both updates", || events(&r).contains(&"c6".into())).await;
            assert_eq!(events(&r), ["h5", "r5", "h6", "c6"]);
            until("the next offset", || {
                r.fake.requested_offsets().contains(&7)
            })
            .await;
        }
        r.handle.stop().await;
    }
}

#[tokio::test]
async fn a_batch_without_progress_waits_before_the_next_poll() {
    let fake = FakeTelegram::start(TOKEN, 777, "FakeBot").await;
    for _ in 0..200 {
        serve(&fake, &[5]);
    }
    let mut cfg = config();
    cfg.backoff_min = Duration::from_millis(400);
    cfg.backoff_max = Duration::from_millis(400);
    let r = start_on(fake, Some(5), &[], cfg);
    tokio::time::sleep(Duration::from_millis(900)).await;
    let polls = r.fake.call_count("getUpdates");
    assert!((1..=5).contains(&polls), "{polls} polls in 900 ms");
    assert!(events(&r).is_empty());
    r.handle.stop().await;
}

#[tokio::test]
async fn an_oversized_backlog_is_worked_off_in_smaller_batches() {
    let fake = FakeTelegram::start(TOKEN, 777, "FakeBot").await;
    for i in 0..40 {
        // One update alone is above the cap of a batch.
        let len = if i == 20 { 9000 } else { 1000 };
        fake.push_private_message(42, &"x".repeat(len));
    }
    fake.push_private_message(42, "/help");
    let client = fake.client().with_max_response_bytes(4096);
    let r = start_from(fake, client, None, &[], config());
    until("the end of the backlog", || {
        events(&r).contains(&"c41".into())
    })
    .await;
    let handled = events(&r).iter().filter(|e| e.starts_with('h')).count();
    assert_eq!(handled, 41, "each update once");
    let limits = r.fake.requested_limits();
    assert_eq!(limits[..4], [100, 50, 25, 12], "{limits:?}");
    assert!(limits.contains(&1), "{limits:?}");
    until("the full batch size again", || {
        r.fake.requested_limits().last() == Some(&100)
    })
    .await;
    r.handle.stop().await;
}

#[tokio::test]
async fn old_and_duplicate_ids_are_skipped() {
    let fake = FakeTelegram::start(TOKEN, 777, "FakeBot").await;
    // A misbehaving server ignores the offset and repeats ids, out of order.
    fake.fail_next(
        "getUpdates",
        200,
        json!({"ok": true, "result": [upd(6), upd(4), upd(6), upd(5), upd(7)]}),
    );
    let r = start_on(fake, Some(5), &[], config());
    until("c7", || events(&r).contains(&"c7".to_string())).await;
    assert_eq!(events(&r), ["h6", "c6", "h7", "c7"]);
    assert_eq!(
        r.fake.requested_offsets().first(),
        Some(&8),
        "scripted poll bypasses the fake"
    );
    until("offset 8", || r.fake.requested_offsets().contains(&8)).await;
    r.handle.stop().await;
}

#[tokio::test]
async fn unauthorized_stops_without_spinning() {
    let fake = FakeTelegram::start(TOKEN, 777, "FakeBot").await;
    fake.fail_next(
        "getUpdates",
        401,
        json!({"ok": false, "error_code": 401, "description": "Unauthorized"}),
    );
    let mut r = start_on(fake, None, &[], config());
    state(&mut r.rx, "AuthFailed", |s| *s == PollerState::AuthFailed).await;
    until("task exit", || !r.handle.is_running()).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(r.fake.call_count("getUpdates"), 1);
    assert_eq!(*r.rx.borrow(), PollerState::AuthFailed);
}

#[tokio::test]
async fn conflict_is_reported_and_recovers() {
    let fake = FakeTelegram::start(TOKEN, 777, "FakeBot").await;
    fake.set_webhook("https://example.invalid/hook");
    let mut r = start_on(fake, None, &[], config());
    state(&mut r.rx, "webhook conflict", |s| {
        *s == PollerState::Conflict { webhook: true }
    })
    .await;
    r.fake.client().delete_webhook().await.unwrap();
    state(&mut r.rx, "connected", |s| {
        matches!(s, PollerState::Connected { .. })
    })
    .await;
    r.handle.stop().await;

    let fake = FakeTelegram::start(TOKEN, 777, "FakeBot").await;
    fake.fail_next("getUpdates", 409, json!({"ok": false, "error_code": 409, "description": "Conflict: terminated by other getUpdates request"}));
    let mut r = start_on(fake, None, &[], config());
    state(&mut r.rx, "poller conflict", |s| {
        *s == PollerState::Conflict { webhook: false }
    })
    .await;
    state(&mut r.rx, "connected", |s| {
        matches!(s, PollerState::Connected { .. })
    })
    .await;
    r.handle.stop().await;
}

#[tokio::test]
async fn rate_limit_waits_for_retry_after() {
    let fake = FakeTelegram::start(TOKEN, 777, "FakeBot").await;
    fake.rate_limit_next(1);
    let before = now_ms();
    let mut r = start_on(fake, None, &[], config());
    state(&mut r.rx, "rate limited", |s| {
        matches!(
            s,
            PollerState::Reconnecting {
                code: "rate_limited",
                ..
            }
        )
    })
    .await;
    let PollerState::Reconnecting { retry_at_ms, .. } = *r.rx.borrow() else {
        unreachable!()
    };
    assert!(retry_at_ms >= before + 900, "{retry_at_ms} vs {before}");
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(
        r.fake.call_count("getUpdates"),
        1,
        "polled again before retry_after elapsed"
    );
    state(&mut r.rx, "connected", |s| {
        matches!(s, PollerState::Connected { .. })
    })
    .await;
    r.handle.stop().await;
}

#[tokio::test]
async fn server_errors_back_off_and_recover() {
    let fake = FakeTelegram::start(TOKEN, 777, "FakeBot").await;
    for _ in 0..3 {
        fake.fail_next(
            "getUpdates",
            500,
            json!({"ok": false, "error_code": 500, "description": "Internal"}),
        );
    }
    let mut r = start_on(fake, None, &[], config());
    state(&mut r.rx, "server", |s| {
        matches!(s, PollerState::Reconnecting { code: "server", .. })
    })
    .await;
    state(&mut r.rx, "connected", |s| {
        matches!(s, PollerState::Connected { .. })
    })
    .await;
    assert!(r.fake.call_count("getUpdates") >= 4);
    r.handle.stop().await;
}

#[tokio::test]
async fn cancellation_aborts_an_inflight_long_poll_promptly() {
    let mut cfg = config();
    cfg.long_poll_secs = 25;
    let r = rig(None, &[], cfg).await;
    until("poll in flight", || r.fake.call_count("getUpdates") == 1).await;
    let started = std::time::Instant::now();
    tokio::time::timeout(Duration::from_secs(2), r.handle.stop())
        .await
        .expect("stop hung");
    assert!(started.elapsed() < Duration::from_secs(1));
    assert!(!r.handle.is_running());
}

#[tokio::test]
async fn only_one_poller_per_handle() {
    let r = rig(None, &[], config()).await;
    let again = r.handle.start(
        Poller::new(config()),
        r.fake.client(),
        r.cursor.clone(),
        r.handler.clone(),
    );
    assert_eq!(again.unwrap_err(), StartError::AlreadyRunning);
    assert!(r.fake.call_count("getUpdates") <= 1);
    r.handle.stop().await;
    // After a stop the handle can start again.
    let rx = r.handle.start(
        Poller::new(config()),
        r.fake.client(),
        r.cursor.clone(),
        r.handler.clone(),
    );
    assert!(rx.is_ok());
    r.handle.stop().await;
}
