//! Telegram integration: a private-chat-only remote notification and monitoring interface managed entirely from
//! the VS Code Control Center.
//!
//! * [`TelegramManager`] owns the bot credential (memory only), the long-poll supervisor, the pairing flow, the
//!   account policy and the outbound queue.
//! * `telegram.*` administration is reachable only through [`Hub::handle`] from an authenticated window. It is never a
//!   tool, resource or prompt, and the eval bridge cannot name it.
//! * Telegram cannot change any setting: commands only read metadata (or, when explicitly enabled, stop an operation
//!   through the gateway's own operation authority).

mod admin;
mod commands;
mod events;
pub mod registry;

use crate::hub::Hub;
use codemcp_telegram::api::{ApiError, Client, ParseMode};
use codemcp_telegram::format;
use codemcp_telegram::ingress::{Command, Identity as TgIdentity, Inbound};
use codemcp_telegram::poller::{
    Cursor, CursorError, Handler, HandlerOutcome, Poller, PollerConfig, PollerHandle, PollerState,
};
use codemcp_telegram::store::{Account, AccountStatus, Identity, Store, SubmitOutcome};
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::Duration;
use tokio::sync::Notify;
use tokio::task::JoinHandle;

/// Test hooks. Empty in production.
#[doc(hidden)]
#[derive(Default, Clone)]
pub struct TelegramSeams {
    /// Bot API base (a loopback fake). Production uses the real HTTPS endpoint.
    pub base_url: Option<String>,
    /// Long-poll timeout in seconds.
    pub long_poll_secs: Option<u64>,
    /// Supervisor tick in milliseconds.
    pub supervise_ms: Option<u64>,
    /// Event watcher tick in milliseconds.
    pub watch_ms: Option<u64>,
    /// Backoff bounds in milliseconds.
    pub backoff_ms: Option<(u64, u64)>,
}

/// Pairing codes live this long.
pub(crate) const PAIRING_TTL_MS: i64 = 5 * 60 * 1000;
const REVIEW_TTL_MS: i64 = 10 * 60 * 1000;
const CALLBACK_TTL_MS: i64 = 2 * 60 * 1000;
const RATE_WINDOW_MS: i64 = 10_000;
const RATE_MAX: usize = 12;
const SEND_TIMEOUT: Duration = Duration::from_secs(20);

pub(crate) fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
}

fn random_token(bytes: usize) -> String {
    const A: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut b = vec![0u8; bytes];
    if getrandom::fill(&mut b).is_err() {
        // No randomness means no token: callers treat an empty id as unusable.
        return String::new();
    }
    b.iter()
        .map(|x| char::from(A[usize::from(x & 63)]))
        .collect()
}

/// The verified bot.
#[derive(Clone)]
pub(crate) struct Bot {
    pub id: i64,
    pub username: String,
    pub name: String,
}

/// The live pairing code. Plaintext exists only here, in memory.
pub(crate) struct Live {
    pub session_id: i64,
    pub code: String,
}

pub(crate) struct Review {
    pub window: String,
    pub token: String,
    pub expires_ms: i64,
}

pub(crate) struct StopCallback {
    pub user_id: i64,
    pub chat_id: i64,
    pub operation: String,
    pub expires_ms: i64,
}

#[derive(Default)]
pub(crate) struct Inner {
    pub token: Option<String>,
    pub client: Option<Client>,
    pub bot: Option<Bot>,
    pub state: &'static str,
    pub last_error: Option<&'static str>,
    pub last_success_ms: Option<i64>,
    pub retry_at_ms: Option<i64>,
    pub webhook_active: bool,
    pub live: Option<Live>,
    pub reviews: HashMap<i64, Review>,
    pub callbacks: HashMap<String, StopCallback>,
    pub rate: HashMap<i64, VecDeque<i64>>,
    pub auth_failed: bool,
    pub watch: events::WatchState,
    pub batches: HashMap<i64, Vec<String>>,
    pub recent: HashMap<(i64, String), i64>,
    pub sent_window: HashMap<i64, VecDeque<i64>>,
}

/// The Telegram integration of one gateway.
pub struct TelegramManager {
    pub(crate) hub: Weak<Hub>,
    pub(crate) store: Option<Arc<Store>>,
    pub(crate) seams: TelegramSeams,
    pub(crate) inner: Mutex<Inner>,
    poller: PollerHandle,
    wake: Notify,
    reconcile_lock: tokio::sync::Mutex<()>,
    pub(crate) rev: AtomicU64,
    tasks: Mutex<Vec<JoinHandle<()>>>,
}

struct StoreCursor {
    store: Arc<Store>,
    bot_id: i64,
}

impl Cursor for StoreCursor {
    fn load(&self) -> Result<Option<i64>, CursorError> {
        self.store.cursor(self.bot_id).map_err(|_| CursorError)
    }
    fn commit(&self, update_id: i64) -> Result<(), CursorError> {
        self.store
            .commit_cursor(self.bot_id, update_id)
            .map(drop)
            .map_err(|_| CursorError)
    }
}

struct Ingest(Arc<TelegramManager>);

impl Handler for Ingest {
    fn handle(&self, inbound: Inbound) -> impl Future<Output = HandlerOutcome> + Send {
        let m = Arc::clone(&self.0);
        async move { m.on_inbound(inbound).await }
    }
}

fn to_store_identity(i: &TgIdentity) -> Identity {
    Identity {
        user_id: i.user_id,
        chat_id: i.chat_id,
        username: i.username.clone(),
        first_name: i.first_name.clone(),
        last_name: i.last_name.clone(),
        language_code: i.language_code.clone(),
    }
}

impl TelegramManager {
    /// Opens the store (a failure leaves the integration unavailable, never the gateway).
    pub fn open(hub: Weak<Hub>, state_dir: &Path, seams: TelegramSeams) -> Arc<Self> {
        let store = Store::open(&state_dir.join("telegram.db"))
            .ok()
            .map(Arc::new);
        if let Some(s) = &store {
            let _ = s.recover_outbox();
        }
        Arc::new(Self {
            hub,
            store,
            seams,
            inner: Mutex::new(Inner {
                state: "disabled",
                ..Inner::default()
            }),
            poller: PollerHandle::new(),
            wake: Notify::new(),
            reconcile_lock: tokio::sync::Mutex::new(()),
            rev: AtomicU64::new(1),
            tasks: Mutex::new(Vec::new()),
        })
    }

    pub(crate) fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Starts the supervisor, the sender and the event watcher.
    pub fn start(self: &Arc<Self>) {
        let mut t = self
            .tasks
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let tick = Duration::from_millis(self.seams.supervise_ms.unwrap_or(10_000));
        let me = Arc::clone(self);
        t.push(tokio::spawn(async move {
            loop {
                me.reconcile().await;
                tokio::select! {
                    () = me.wake.notified() => {}
                    () = tokio::time::sleep(tick) => {}
                }
            }
        }));
        let me = Arc::clone(self);
        t.push(tokio::spawn(async move { me.run_sender().await }));
        let me = Arc::clone(self);
        t.push(tokio::spawn(async move { me.run_watcher().await }));
    }

    /// Stops everything (gateway shutdown). Pending Telegram work is abandoned; the cursor was never advanced
    /// past unprocessed updates.
    pub async fn shutdown(&self) {
        self.poller.stop().await;
        let tasks: Vec<_> = self
            .tasks
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .drain(..)
            .collect();
        for t in tasks {
            t.abort();
        }
    }

    /// Tells every window that something changed; the windows refetch over IPC.
    pub(crate) fn changed(&self) {
        let rev = self.rev.fetch_add(1, Ordering::SeqCst) + 1;
        let Some(hub) = self.hub.upgrade() else {
            return;
        };
        let pending = self
            .store
            .as_ref()
            .and_then(|s| s.pending_requests(now_ms()).ok())
            .map_or(0, |p| p.len());
        let review = hub.telegram_review_window();
        hub.broadcast_event(
            "telegram.changed",
            &json!({"revision": rev, "pending": pending, "reviewWindow": review}),
        );
    }

    // ---------------------------------------------------------------- lifecycle

    fn client_for(&self, token: &str) -> Result<Client, ApiError> {
        match &self.seams.base_url {
            Some(base) => Client::with_base_url(base, token),
            None => Client::new(token),
        }
    }

    fn set_state(&self, state: &'static str, err: Option<&'static str>) {
        let mut g = self.lock();
        let changed = g.state != state || g.last_error != err;
        g.state = state;
        g.last_error = err;
        if state == "connected" {
            g.retry_at_ms = None;
        }
        drop(g);
        if changed {
            self.changed();
        }
    }

    /// Brings the runtime in line with the persisted switches and the credential in memory.
    pub(crate) async fn reconcile(self: &Arc<Self>) {
        let _serial = self.reconcile_lock.lock().await;
        let Some(store) = self.store.clone() else {
            return;
        };
        let Ok(settings) = store.settings() else {
            return;
        };
        let (token, auth_failed) = {
            let g = self.lock();
            (g.token.clone(), g.auth_failed)
        };
        let Some(token) = token.filter(|_| settings.enabled) else {
            self.poller.stop().await;
            let mut g = self.lock();
            g.client = None;
            g.live = None;
            let state = if settings.enabled {
                "needs_token"
            } else {
                "disabled"
            };
            drop(g);
            self.set_state(state, None);
            return;
        };
        if auth_failed {
            return;
        }
        if self.poller.is_running() {
            return;
        }
        let client = {
            let existing = self.lock().client.clone();
            match existing {
                Some(c) => c,
                None => match self.client_for(&token) {
                    Ok(c) => c,
                    Err(_) => {
                        self.set_state("unavailable", Some("server"));
                        return;
                    }
                },
            }
        };
        self.set_state("starting", None);
        let me = match client.get_me().await {
            Ok(u) => u,
            Err(ApiError::Unauthorized) => {
                self.lock().auth_failed = true;
                self.set_state("auth_failed", Some("unauthorized"));
                return;
            }
            Err(e) => {
                self.set_state("reconnecting", Some(e.safe_code()));
                return;
            }
        };
        let name = {
            let mut n = me.first_name.clone();
            if n.is_empty() {
                n = me.username.clone().unwrap_or_default();
            }
            format::sanitize_display(&n, 64)
        };
        let bot = Bot {
            id: me.id,
            username: me.username.clone().unwrap_or_default(),
            name,
        };
        if bot.username.is_empty() {
            self.set_state("unavailable", Some("bad_request"));
            return;
        }
        self.adopt_bot(&store, &bot);
        match client.get_webhook_info().await {
            Ok(w) if w.is_active() => {
                self.lock().webhook_active = true;
                self.set_state("conflict", Some("webhook_active"));
                return;
            }
            Ok(_) => self.lock().webhook_active = false,
            Err(e) => {
                self.set_state("reconnecting", Some(e.safe_code()));
                return;
            }
        }
        let mut cfg = PollerConfig::new(bot.id, bot.username.clone());
        if let Some(s) = self.seams.long_poll_secs {
            cfg.long_poll_secs = s;
        }
        if let Some((lo, hi)) = self.seams.backoff_ms {
            cfg.backoff_min = Duration::from_millis(lo);
            cfg.backoff_max = Duration::from_millis(hi);
            cfg.conflict_backoff = Duration::from_millis(hi);
        }
        let cursor = Arc::new(StoreCursor {
            store: Arc::clone(&store),
            bot_id: bot.id,
        });
        let handler = Arc::new(Ingest(Arc::clone(self)));
        {
            let mut g = self.lock();
            g.client = Some(client.clone());
            g.bot = Some(bot);
        }
        if let Ok(rx) = self.poller.start(Poller::new(cfg), client, cursor, handler) {
            let me = Arc::clone(self);
            tokio::spawn(async move { me.follow_poller(rx).await });
        }
        self.changed();
    }

    /// Records the verified bot and, when it differs from the previous one, retires everything bound to the old bot.
    fn adopt_bot(&self, store: &Store, bot: &Bot) {
        let now = now_ms();
        let previous = store.settings().ok().and_then(|s| s.bot);
        if previous.as_ref().is_some_and(|p| p.bot_id != bot.id) {
            let _ = store.invalidate_for_bot_change(bot.id, now);
            let _ = store.record_activity(
                now,
                "bot",
                "changed",
                None,
                "bot identity changed; earlier pairings are isolated",
            );
            self.lock().live = None;
        }
        let _ = store.set_bot_identity(bot.id, &bot.username, now);
    }

    async fn follow_poller(self: Arc<Self>, mut rx: tokio::sync::watch::Receiver<PollerState>) {
        loop {
            let s = *rx.borrow_and_update();
            match s {
                // `getMe` and `getWebhookInfo` already succeeded before the poller was started, so the bot is verified;
                // a failing poll moves the state to `reconnecting`, never the other way round without a success.
                PollerState::Starting => self.set_state("connected", None),
                PollerState::Connected { last_ok_ms } => {
                    {
                        let mut g = self.lock();
                        g.last_success_ms = i64::try_from(last_ok_ms).ok();
                    }
                    self.set_state("connected", None);
                }
                PollerState::Reconnecting { code, retry_at_ms } => {
                    self.lock().retry_at_ms = i64::try_from(retry_at_ms).ok();
                    self.set_state("reconnecting", Some(code));
                }
                PollerState::AuthFailed => {
                    self.lock().auth_failed = true;
                    self.set_state("auth_failed", Some("unauthorized"));
                    if let Some(st) = &self.store {
                        let _ = st.record_activity(
                            now_ms(),
                            "bot",
                            "auth_failed",
                            None,
                            "Telegram rejected the bot token",
                        );
                    }
                    self.security_notice("Telegram rejected the bot token. Update it in VS Code.");
                }
                PollerState::Conflict { webhook } => {
                    self.lock().webhook_active = webhook;
                    self.set_state(
                        "conflict",
                        Some(if webhook {
                            "webhook_active"
                        } else {
                            "conflict"
                        }),
                    );
                }
            }
            if rx.changed().await.is_err() {
                break;
            }
        }
    }

    // ---------------------------------------------------------------- sending

    /// Sends plain text to a private chat. Bounded by a timeout; never blocks the poller or the Hub.
    pub(crate) async fn send_text(
        &self,
        chat_id: i64,
        text: &str,
        markup: Option<&codemcp_telegram::api::InlineKeyboardMarkup>,
    ) -> Result<(), ApiError> {
        let client = self.lock().client.clone().ok_or(ApiError::Network)?;
        let mut last = Ok(());
        for part in format::split_message(text, 4000) {
            let r = tokio::time::timeout(
                SEND_TIMEOUT,
                client.send_message(chat_id, &part, None::<ParseMode>, markup),
            )
            .await
            .unwrap_or(Err(ApiError::Timeout))
            .map(drop);
            if r.is_err() {
                last = r;
                break;
            }
        }
        last
    }

    fn reply_later(self: &Arc<Self>, chat_id: i64, text: String) {
        let me = Arc::clone(self);
        tokio::spawn(async move {
            let _ = me.send_text(chat_id, &text, None).await;
        });
    }

    // ---------------------------------------------------------------- inbound

    fn rate_limited(&self, user: i64) -> bool {
        let now = now_ms();
        let mut g = self.lock();
        if g.rate.len() > 2048 {
            g.rate.clear();
        }
        let q = g.rate.entry(user).or_default();
        while q.front().is_some_and(|t| now - *t > RATE_WINDOW_MS) {
            q.pop_front();
        }
        if q.len() >= RATE_MAX {
            return true;
        }
        q.push_back(now);
        false
    }

    async fn on_inbound(self: &Arc<Self>, inbound: Inbound) -> HandlerOutcome {
        let Some(store) = self.store.clone() else {
            return HandlerOutcome::Retry;
        };
        let Some(bot) = self.lock().bot.clone() else {
            return HandlerOutcome::Retry;
        };
        let settings = match store.settings() {
            Ok(s) if s.enabled => s,
            Ok(_) => return HandlerOutcome::Done,
            Err(_) => return HandlerOutcome::Retry,
        };
        let id = &inbound.identity;
        if self.rate_limited(id.user_id) {
            return HandlerOutcome::Done;
        }
        let lang = id.language_code.clone();
        let lang = lang.as_deref();
        let account = match store.account(bot.id, id.user_id) {
            Ok(a) => a,
            Err(_) => return HandlerOutcome::Retry,
        };
        match &inbound.command {
            Command::Start { code: Some(c), .. } | Command::Code { code: Some(c), .. } => {
                if account.is_some() {
                    self.reply_later(id.chat_id, "This chat is already paired.".to_owned());
                    return HandlerOutcome::Done;
                }
                return self.on_pairing_code(&store, &bot, &inbound, c, settings.pairing_allowed);
            }
            Command::Start {
                malformed: true, ..
            }
            | Command::Code {
                malformed: true, ..
            } => {
                self.reply_later(id.chat_id, format::invalid_code(lang).to_owned());
                return HandlerOutcome::Done;
            }
            _ => {}
        }
        let Some(account) = account else {
            self.reply_later(id.chat_id, format::not_paired_help(lang).to_owned());
            return HandlerOutcome::Done;
        };
        if account.status != AccountStatus::Paired {
            return HandlerOutcome::Done;
        }
        let _ = store.touch_last_seen(bot.id, id.user_id, now_ms());
        self.handle_command(&store, &bot, &account, inbound).await
    }

    fn on_pairing_code(
        self: &Arc<Self>,
        store: &Store,
        bot: &Bot,
        inbound: &Inbound,
        code: &str,
        allowed: bool,
    ) -> HandlerOutcome {
        let id = &inbound.identity;
        let lang = id.language_code.as_deref();
        if !allowed {
            self.reply_later(
                id.chat_id,
                "New pairings are switched off in VS Code.".to_owned(),
            );
            return HandlerOutcome::Done;
        }
        let now = now_ms();
        let outcome = match store.submit_request(bot.id, code, &to_store_identity(id), now) {
            Ok(o) => o,
            Err(_) => return HandlerOutcome::Retry,
        };
        match outcome {
            SubmitOutcome::Pending { request, created } => {
                self.reply_later(
                    id.chat_id,
                    format::pairing_awaiting_approval(lang).to_owned(),
                );
                if created {
                    let _ = store.record_activity(
                        now,
                        "pairing",
                        "requested",
                        Some(id.user_id),
                        "pairing requested; waiting for approval in VS Code",
                    );
                    let _ = request;
                    self.security_notice("A Telegram user asked to pair. Review it in VS Code.");
                    self.changed();
                }
            }
            SubmitOutcome::DeniedForSession => {
                self.reply_later(id.chat_id, format::pairing_denied(lang).to_owned());
            }
            SubmitOutcome::AlreadyPaired => {
                self.reply_later(id.chat_id, "This chat is already paired.".to_owned());
            }
            SubmitOutcome::InvalidCode(_) | SubmitOutcome::PairingDisabled => {
                self.reply_later(id.chat_id, format::invalid_code(lang).to_owned());
            }
            SubmitOutcome::TooManyPending => {
                self.reply_later(
                    id.chat_id,
                    "Too many pairing requests are waiting. Try again later.".to_owned(),
                );
            }
        }
        HandlerOutcome::Done
    }

    /// Effective permission of `account` for `capability`, re-read from the store (so a change made a moment ago
    /// applies to work that was already queued).
    pub(crate) fn permitted(&self, store: &Store, account: &Account, capability: &str) -> bool {
        let Some(c) = registry::capability(capability) else {
            return false;
        };
        let Ok(Some(fresh)) = store.account(account.bot_id, account.user_id) else {
            return false;
        };
        let Ok(global) = store.features() else {
            return false;
        };
        registry::effective(c, &global, &fresh)
    }

    pub(crate) async fn stop_poller(&self) {
        self.poller.stop().await;
    }
}

impl Hub {
    /// Installs the Telegram manager (once, at startup).
    pub fn set_telegram(&self, m: Arc<TelegramManager>) {
        let _ = self.telegram.set(m);
    }

    /// The Telegram manager, when installed.
    pub fn telegram_manager(&self) -> Option<&Arc<TelegramManager>> {
        self.telegram.get()
    }

    /// Managed agents for `/agents`: ids and states only.
    pub(crate) fn telegram_agents(&self) -> Option<Value> {
        self.managed()?.owner_list(&json!({"limit": 50})).ok()
    }

    /// One sample of the gateway for the notification watcher.
    pub(crate) async fn telegram_probe(self: &Arc<Self>, last_seq: u64) -> events::Probe {
        let lease = self.lease().ok();
        let active = lease
            .as_ref()
            .is_some_and(|l| l.state == codemcp_coordinator::State::Active);
        let workspace = self.telegram_workspace().map(|(w, _)| w).filter(|_| active);
        let audit = self.audit.list(200);
        let mut audit_seq = last_seq;
        let mut failures = Vec::new();
        for e in audit["events"].as_array().into_iter().flatten().rev() {
            let seq = e["seq"].as_u64().unwrap_or(0);
            if seq <= last_seq {
                continue;
            }
            audit_seq = audit_seq.max(seq);
            let outcome = e["outcome"].as_str().unwrap_or("ok");
            if outcome != "ok" && !matches!(outcome, "ApprovalDenied" | "Cancelled") {
                failures.push((
                    seq,
                    e["tool"].as_str().unwrap_or("tool").to_owned(),
                    outcome.to_owned(),
                    e["category"].as_str().unwrap_or("").to_owned(),
                    e["durationMs"].as_u64().unwrap_or(0),
                ));
            }
        }
        let approvals = self.ops.pending_json()["pending"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|a| {
                (
                    a["approvalId"].as_str().unwrap_or("").to_owned(),
                    a["tool"].as_str().unwrap_or("").to_owned(),
                    a["ingress"].as_str().unwrap_or("").to_owned(),
                )
            })
            .collect();
        let agents = self
            .telegram_agents()
            .map(|v| {
                v["agents"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|a| {
                        (
                            a["id"].as_str().unwrap_or("").to_owned(),
                            a["state"].as_str().unwrap_or("").to_owned(),
                        )
                    })
                    .collect()
            })
            .unwrap_or_default();
        events::Probe {
            lease_active: active,
            workspace,
            generation: lease.map_or(0, |l| l.generation),
            windows: self.telegram_window_count(),
            approvals,
            failures,
            audit_seq,
            agents,
        }
    }
}
