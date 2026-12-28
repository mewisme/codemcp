//! Telegram integration: a private-chat-only remote notification and monitoring interface managed entirely from
//! the VS Code Control Center.
//!
//! * [`TelegramManager`] owns the bot credential (memory only), the long-poll supervisor, the pairing flow, the
//!   account policy and the outbound queue.
//! * `telegram.*` administration is reachable only through [`Hub::handle`] from an authenticated window. It is never a
//!   tool, resource or prompt, and the eval bridge cannot name it.
//! * Telegram cannot change any setting or the permission mode: commands read metadata, and, when explicitly enabled
//!   per account, decide approvals ([`approvals`]), stop work, and the confirmed controls of [`control`].

mod admin;
mod approvals;
mod commands;
mod control;
mod data;
mod events;
mod i18n;
mod lanes;
mod profile;
pub mod registry;
mod ui;

pub(crate) use approvals::{ApprovalNotice, RebindNotice};

use crate::hub::Hub;
use crate::operations::Refusal;
use codemcp_telegram::api::{ApiError, Client, ParseMode};
use codemcp_telegram::format;
use codemcp_telegram::ingress::{Command, Identity as TgIdentity, Inbound};
use codemcp_telegram::poller::{
    Cursor, CursorError, Handler, HandlerOutcome, Poller, PollerConfig, PollerHandle, PollerState,
    Position,
};
use codemcp_telegram::store::{
    AccountStatus, DecisionMessage, Identity, Store, StoreError, SubmitOutcome,
};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, Weak};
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
    /// Inbound messages one account may send per ten seconds.
    pub rate_max: Option<usize>,
    /// Milliseconds between two refreshes of a live message.
    pub live_ms: Option<u64>,
}

/// Pairing codes live this long.
pub(crate) const PAIRING_TTL_MS: i64 = 5 * 60 * 1000;
const REVIEW_TTL_MS: i64 = 10 * 60 * 1000;
const CALLBACK_TTL_MS: i64 = 2 * 60 * 1000;
const RATE_WINDOW_MS: i64 = 10_000;
const RATE_MAX: usize = 20;
/// Single-use buttons kept at once; past it the oldest give way.
const CALLBACK_MAX: usize = 256;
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

/// The text of `key` in the language of `lang` (a Telegram language code).
fn say(lang: Option<&str>, key: &str) -> &'static str {
    i18n::get(format::is_vi(lang), key)
}

/// What a stop button acts on.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Target {
    Operation(String),
    /// A subagent run.
    Run(String),
}

/// A change the bot can make beyond stopping work, each behind its own capability and a confirmation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Control {
    /// Release the workspace that was active, as activation `generation`, when the button was made; with `stop`, stop
    /// the work that can be stopped first.
    Release {
        stop: bool,
        generation: i64,
        name: String,
    },
    /// Make the workspace of another open window the active one.
    Activate { window: String, name: String },
    /// Probe the chosen browser backend.
    BrowserTest,
    /// Close every browser session.
    BrowserClose,
}

impl Control {
    /// The capability that allows it.
    pub(crate) fn capability(&self) -> &'static str {
        match self {
            Self::Release { .. } => "workspace.release",
            Self::Activate { .. } => "workspace.activate",
            Self::BrowserTest | Self::BrowserClose => "browser.control",
        }
    }
}

/// The step a single-use button performs.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Act {
    /// Show the confirmation for `Target`.
    StopSelect(Target),
    /// Do it.
    StopConfirm(Target),
    /// Show the confirmation for a control.
    ControlSelect(Control),
    /// Do it.
    ControlConfirm(Control),
}

/// A single-use button bound to one account, one chat and a short lifetime.
pub(crate) struct ActionToken {
    pub user_id: i64,
    pub chat_id: i64,
    pub action: Act,
    pub expires_ms: i64,
    /// Order of minting, to find the oldest.
    seq: u64,
}

/// What one account sent lately.
#[derive(Default)]
pub(crate) struct Rate {
    seen: VecDeque<i64>,
    /// When the account was last told that messages are being dropped.
    warned_ms: Option<i64>,
}

#[derive(Default)]
pub(crate) struct Inner {
    /// The bot's configured message language (`en`/`vi`), mirrored from the store.
    pub language: Option<String>,
    pub token: Option<String>,
    /// Raised whenever the token is replaced or removed. What was asked with an earlier one no longer counts.
    epoch: u64,
    /// Why the private storage is not open.
    pub storage_reason: Option<&'static str>,
    pub client: Option<Client>,
    pub bot: Option<Bot>,
    pub state: &'static str,
    pub last_error: Option<&'static str>,
    pub last_success_ms: Option<i64>,
    pub retry_at_ms: Option<i64>,
    pub webhook_active: bool,
    pub live: Option<Live>,
    pub reviews: HashMap<i64, Review>,
    pub callbacks: HashMap<String, ActionToken>,
    callback_seq: u64,
    /// Decision messages an earlier run of the gateway never settled.
    leftovers: Vec<DecisionMessage>,
    /// Approval requests that can be decided from a chat, by approval id.
    pub approvals: HashMap<String, approvals::PendingApproval>,
    /// Messages that refresh themselves: (bot, chat, message) -> generation of the refreshing task.
    pub live_views: HashMap<(i64, i64, i64), u64>,
    pub live_gen: u64,
    /// Signature of the command list last pushed to each chat, so an unchanged list is not sent again.
    pub surface: HashMap<i64, u64>,
    /// Signature of the profile texts and default commands last pushed for the current bot.
    pub profile_sig: Option<u64>,
    pub rate: HashMap<i64, Rate>,
    pub auth_failed: bool,
    pub watch: events::WatchState,
    /// Commands and presses waiting behind the one in progress, by user; an entry exists while its task runs.
    lanes: HashMap<i64, VecDeque<lanes::Job>>,
    /// Users with a control in progress.
    controls: HashSet<i64>,
    pub batches: HashMap<i64, events::Batch>,
    pub recent: HashMap<(i64, String), i64>,
    pub sent_window: HashMap<i64, VecDeque<i64>>,
}

/// The Telegram integration of one gateway.
pub struct TelegramManager {
    pub(crate) hub: Weak<Hub>,
    /// Set once the private storage could be opened.
    pub(crate) store: OnceLock<Arc<Store>>,
    db: PathBuf,
    pub(crate) seams: TelegramSeams,
    /// When the manager (so the gateway) started, in Unix milliseconds.
    pub(crate) started_ms: i64,
    pub(crate) inner: Mutex<Inner>,
    poller: PollerHandle,
    /// Wakes the task that pushes command lists and profile texts to Telegram.
    pub(crate) surface_dirty: Notify,
    reconcile_lock: tokio::sync::Mutex<()>,
    pub(crate) rev: AtomicU64,
    tasks: Mutex<Vec<JoinHandle<()>>>,
}

struct StoreCursor {
    store: Arc<Store>,
    bot_id: i64,
}

impl Cursor for StoreCursor {
    fn load(&self) -> Result<Option<Position>, CursorError> {
        self.store.cursor(self.bot_id).map_err(|_| CursorError)
    }
    fn commit(&self, update_id: i64) -> Result<(), CursorError> {
        self.store
            .commit_cursor(self.bot_id, update_id, now_ms())
            .map(drop)
            .map_err(|_| CursorError)
    }
    fn restart(&self, update_id: i64) -> Result<(), CursorError> {
        self.store
            .restart_cursor(self.bot_id, update_id, now_ms())
            .map_err(|_| CursorError)
    }
}

struct Ingest(Arc<TelegramManager>);

impl Handler for Ingest {
    fn handle(&self, inbound: Inbound) -> impl Future<Output = HandlerOutcome> + Send {
        let m = Arc::clone(&self.0);
        async move { m.on_inbound(inbound) }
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

/// The code the status gives for a private storage that could not be opened.
fn storage_reason(e: &StoreError) -> &'static str {
    match e {
        StoreError::Corrupt | StoreError::Invalid => "corrupt",
        StoreError::UnsupportedVersion(_) => "newer_version",
        StoreError::UnsafePath(_) => "unsafe_path",
        StoreError::Io(_) => "io",
        _ => "database",
    }
}

impl TelegramManager {
    /// Opens the store (a failure leaves the integration unavailable, never the gateway).
    pub fn open(hub: Weak<Hub>, state_dir: &Path, seams: TelegramSeams) -> Arc<Self> {
        let db = state_dir.join("telegram.db");
        let opened = Store::open(&db);
        let me = Arc::new(Self {
            hub,
            store: OnceLock::new(),
            db,
            seams,
            started_ms: now_ms(),
            inner: Mutex::new(Inner {
                state: "disabled",
                ..Inner::default()
            }),
            poller: PollerHandle::new(),
            surface_dirty: Notify::new(),
            reconcile_lock: tokio::sync::Mutex::new(()),
            rev: AtomicU64::new(1),
            tasks: Mutex::new(Vec::new()),
        });
        me.adopt_store(opened);
        me
    }

    /// Takes the opened storage into use, or notes why there is none. Returns whether either is new.
    fn adopt_store(&self, opened: Result<Store, StoreError>) -> bool {
        let store = match opened {
            Ok(s) => s,
            Err(e) => {
                let reason = storage_reason(&e);
                return self.lock().storage_reason.replace(reason) != Some(reason);
            }
        };
        let _ = store.recover_outbox();
        {
            let mut g = self.lock();
            g.storage_reason = None;
            g.language = store.settings().ok().and_then(|x| x.language);
            // Read before anything can be sent, so it holds only what an earlier run left open.
            g.leftovers = store.open_decisions().unwrap_or_default();
        }
        self.store.set(Arc::new(store)).is_ok()
    }

    /// Tries again to open a storage that was busy or could not be read. A damaged, newer or unsafe one stays closed:
    /// only a person can change that. The caller holds `reconcile_lock`.
    async fn reopen_store(&self) {
        if !matches!(self.lock().storage_reason, Some("io" | "database")) {
            return;
        }
        let db = self.db.clone();
        // It may wait seconds for another program to let go of the file.
        let Ok(opened) = tokio::task::spawn_blocking(move || Store::open(&db)).await else {
            return;
        };
        if self.adopt_store(opened) {
            self.changed();
        }
    }

    /// The language of the bot's own messages: the one configured in VS Code, else (never set) the language
    /// the Telegram user reports.
    pub(crate) fn lang(&self, fallback: Option<&str>) -> Option<String> {
        self.lock()
            .language
            .clone()
            .or_else(|| fallback.map(str::to_owned))
    }

    /// The text of `key` in the configured language (see `locales/*.toml`).
    pub(crate) fn m(&self, key: &str) -> &'static str {
        i18n::get(format::is_vi(self.lang(None).as_deref()), key)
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
            // Failed attempts in a row; each one doubles the wait, up to eight ticks.
            let mut failures = 0u32;
            loop {
                me.reconcile().await;
                failures = if me.attempt_failed() { failures + 1 } else { 0 };
                tokio::time::sleep(tick * (1 << failures.saturating_sub(1).min(3))).await;
            }
        }));
        let me = Arc::clone(self);
        t.push(tokio::spawn(async move { me.run_surface().await }));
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
        self.surface_dirty.notify_one();
        let Some(hub) = self.hub.upgrade() else {
            return;
        };
        let pending = self
            .store
            .get()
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

    /// Whether the token is still the one of `epoch`.
    fn current(&self, epoch: u64) -> bool {
        self.lock().epoch == epoch
    }

    /// Replaces or removes the token and forgets everything learned with the one before. The poller of the old token
    /// is stopped by the caller afterwards: nothing starts it again for an earlier epoch.
    fn replace_token(&self, token: Option<String>) {
        let mut g = self.lock();
        g.epoch += 1;
        g.token = token;
        g.client = None;
        g.bot = None;
        g.live = None;
        g.auth_failed = false;
        g.webhook_active = false;
        g.last_error = None;
    }

    /// Notes that Telegram rejected the token of `epoch`. False when that is not the token any more.
    fn token_rejected(&self, epoch: u64) -> bool {
        {
            let mut g = self.lock();
            if g.epoch != epoch {
                return false;
            }
            g.auth_failed = true;
        }
        self.set_state(epoch, "auth_failed", Some("unauthorized"));
        true
    }

    /// Whether the last attempt to bring the bot up failed, so that only another attempt can change that.
    fn attempt_failed(&self) -> bool {
        self.store.get().is_none()
            || (!self.poller.is_running()
                && matches!(
                    self.lock().state,
                    "conflict" | "reconnecting" | "unavailable"
                ))
    }

    /// Publishes a state found with the token of `epoch`; one of an earlier token is dropped.
    fn set_state(&self, epoch: u64, state: &'static str, err: Option<&'static str>) {
        let mut g = self.lock();
        if g.epoch != epoch {
            return;
        }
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
        if self.store.get().is_none() {
            self.reopen_store().await;
        }
        let Some(store) = self.store.get().cloned() else {
            return;
        };
        let Ok(settings) = store.settings() else {
            return;
        };
        let (token, client, auth_failed, epoch, first_try) = {
            let g = self.lock();
            (
                g.token.clone(),
                g.client.clone(),
                g.auth_failed,
                g.epoch,
                g.last_error.is_none(),
            )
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
            self.set_state(epoch, state, None);
            return;
        };
        if auth_failed {
            // Switching the bot off and on does not make the token good again.
            self.set_state(epoch, "auth_failed", Some("unauthorized"));
            return;
        }
        if self.poller.is_running() {
            return;
        }
        let client = match client {
            Some(c) => c,
            None => match self.client_for(&token) {
                Ok(c) => c,
                Err(_) => {
                    self.set_state(epoch, "unavailable", Some("server"));
                    return;
                }
            },
        };
        // A failure stays on screen until an attempt ends differently.
        if first_try {
            self.set_state(epoch, "starting", None);
        }
        let me = match client.get_me().await {
            Ok(u) => u,
            Err(ApiError::Unauthorized) => {
                self.token_rejected(epoch);
                return;
            }
            Err(e) => {
                self.set_state(epoch, "reconnecting", Some(e.safe_code()));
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
            self.set_state(epoch, "unavailable", Some("bad_request"));
            return;
        }
        if !self.current(epoch) {
            return;
        }
        self.adopt_bot(&store, &bot);
        let leftovers = std::mem::take(&mut self.lock().leftovers);
        if !leftovers.is_empty() {
            let (me, client, bot_id) = (Arc::clone(self), client.clone(), bot.id);
            tokio::spawn(async move { me.close_leftovers(client, bot_id, leftovers).await });
        }
        let webhook = client.get_webhook_info().await;
        if !self.current(epoch) {
            return;
        }
        match webhook {
            Ok(w) if w.is_active() => {
                self.lock().webhook_active = true;
                self.set_state(epoch, "conflict", Some("webhook_active"));
                return;
            }
            Ok(_) => self.lock().webhook_active = false,
            Err(e) => {
                self.set_state(epoch, "reconnecting", Some(e.safe_code()));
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
        let started = {
            // Under one lock: whoever replaces the token afterwards finds this poller running and stops it.
            let mut g = self.lock();
            if g.epoch != epoch {
                return;
            }
            g.client = Some(client.clone());
            g.bot = Some(bot);
            self.poller.start(Poller::new(cfg), client, cursor, handler)
        };
        if let Ok(rx) = started {
            let me = Arc::clone(self);
            tokio::spawn(async move { me.follow_poller(epoch, rx).await });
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

    async fn follow_poller(
        self: Arc<Self>,
        epoch: u64,
        mut rx: tokio::sync::watch::Receiver<PollerState>,
    ) {
        while self.current(epoch) {
            let s = *rx.borrow_and_update();
            match s {
                // `getMe` and `getWebhookInfo` already succeeded before the poller was started, so the bot is verified;
                // a failing poll moves the state to `reconnecting`, never the other way round without a success.
                PollerState::Starting => self.set_state(epoch, "connected", None),
                PollerState::Connected { last_ok_ms } => {
                    {
                        let mut g = self.lock();
                        g.last_success_ms = i64::try_from(last_ok_ms).ok();
                    }
                    self.set_state(epoch, "connected", None);
                }
                PollerState::Reconnecting { code, retry_at_ms } => {
                    self.lock().retry_at_ms = i64::try_from(retry_at_ms).ok();
                    self.set_state(epoch, "reconnecting", Some(code));
                }
                PollerState::AuthFailed => {
                    if !self.token_rejected(epoch) {
                        break;
                    }
                    if let Some(st) = self.store.get() {
                        let _ = st.record_activity(
                            now_ms(),
                            "bot",
                            "auth_failed",
                            None,
                            "Telegram rejected the bot token",
                        );
                    }
                    self.security_notice("notice.token_rejected");
                }
                PollerState::Conflict { webhook } => {
                    self.lock().webhook_active = webhook;
                    self.set_state(
                        epoch,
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

    /// Sends a screen as a new message. Falls back to plain text when Telegram refuses the markup, so the
    /// person still gets the words. Returns the id of the new message.
    pub(in crate::telegram) async fn send_view(
        &self,
        chat_id: i64,
        view: &ui::View,
    ) -> Result<i64, ApiError> {
        let client = self.lock().client.clone().ok_or(ApiError::Network)?;
        let markup = view.markup();
        let sent = tokio::time::timeout(
            SEND_TIMEOUT,
            client.send_message(chat_id, &view.html, Some(ParseMode::Html), markup.as_ref()),
        )
        .await
        .unwrap_or(Err(ApiError::Timeout));
        match sent {
            Err(e) if e.is_parse_error() => tokio::time::timeout(
                SEND_TIMEOUT,
                client.send_message(
                    chat_id,
                    &format::strip_html(&view.html),
                    None,
                    markup.as_ref(),
                ),
            )
            .await
            .unwrap_or(Err(ApiError::Timeout))
            .map(|m| m.message_id),
            other => other.map(|m| m.message_id),
        }
    }

    /// Shows a screen in the message whose button was pressed, or in a new message when that one can no longer be
    /// edited. Only for an answer to a press: anything that edits by itself uses [`Self::edit_view`].
    pub(in crate::telegram) async fn show_view(
        &self,
        chat_id: i64,
        message_id: i64,
        view: &ui::View,
    ) -> Result<(), ApiError> {
        match self.edit_view(chat_id, message_id, view).await {
            Err(ApiError::BadRequest(_)) => self.send_view(chat_id, view).await.map(drop),
            other => other,
        }
    }

    /// Replaces the content of a message with a screen. An unchanged screen is a success; a message that can no
    /// longer be edited is an error.
    pub(in crate::telegram) async fn edit_view(
        &self,
        chat_id: i64,
        message_id: i64,
        view: &ui::View,
    ) -> Result<(), ApiError> {
        let client = self.lock().client.clone().ok_or(ApiError::Network)?;
        let markup = view.markup();
        let edit = |text: String, mode: Option<ParseMode>| {
            let client = client.clone();
            let markup = markup.clone();
            async move {
                tokio::time::timeout(
                    SEND_TIMEOUT,
                    client.edit_message_text(chat_id, message_id, &text, mode, markup.as_ref()),
                )
                .await
                .unwrap_or(Err(ApiError::Timeout))
            }
        };
        match edit(view.html.clone(), Some(ParseMode::Html)).await {
            Ok(()) => Ok(()),
            Err(e) if e.is_not_modified() => Ok(()),
            Err(e) if e.is_parse_error() => {
                match edit(format::strip_html(&view.html), None).await {
                    Err(e) if e.is_not_modified() => Ok(()),
                    other => other,
                }
            }
            Err(e) => Err(e),
        }
    }

    /// Mints a single-use button token for `act`, or `None` when no randomness is available.
    pub(crate) fn mint(&self, user_id: i64, chat_id: i64, act: Act) -> Option<String> {
        let token = random_token(12);
        if token.is_empty() {
            return None;
        }
        let now = now_ms();
        let mut g = self.lock();
        g.callbacks.retain(|_, c| c.expires_ms > now);
        while g.callbacks.len() >= CALLBACK_MAX {
            let Some(oldest) = g
                .callbacks
                .iter()
                .min_by_key(|(_, c)| c.seq)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            g.callbacks.remove(&oldest);
        }
        g.callback_seq += 1;
        let seq = g.callback_seq;
        g.callbacks.insert(
            token.clone(),
            ActionToken {
                user_id,
                chat_id,
                action: act,
                expires_ms: now + CALLBACK_TTL_MS,
                seq,
            },
        );
        Some(token)
    }

    /// How long one real round trip to the Bot API takes (`getMe`), or `None` when it fails or is too slow.
    pub(crate) async fn api_latency_ms(&self) -> Option<u64> {
        let client = self.lock().client.clone()?;
        let t = std::time::Instant::now();
        tokio::time::timeout(Duration::from_secs(5), client.get_me())
            .await
            .ok()?
            .ok()?;
        u64::try_from(t.elapsed().as_millis()).ok()
    }

    /// Answers a button press (stops the spinner). `alert` shows a modal instead of a toast.
    pub(crate) async fn answer_callback(&self, id: &str, text: Option<&str>, alert: bool) {
        let client = self.lock().client.clone();
        if let Some(c) = client {
            let _ =
                tokio::time::timeout(SEND_TIMEOUT, c.answer_callback_query(id, text, alert)).await;
        }
    }

    fn reply_later(self: &Arc<Self>, chat_id: i64, text: String) {
        let me = Arc::clone(self);
        tokio::spawn(async move {
            let _ = me.send_text(chat_id, &text, None).await;
        });
    }

    // ---------------------------------------------------------------- inbound

    /// `None` when the message may be handled. Otherwise it is dropped, and the value says whether this is the
    /// drop to answer: one per account per window.
    fn rate_limited(&self, user: i64) -> Option<bool> {
        let now = now_ms();
        let mut g = self.lock();
        if g.rate.len() > 2048 {
            g.rate.clear();
        }
        let r = g.rate.entry(user).or_default();
        while r.seen.front().is_some_and(|t| now - *t > RATE_WINDOW_MS) {
            r.seen.pop_front();
        }
        if r.seen.len() >= self.seams.rate_max.unwrap_or(RATE_MAX) {
            let warn = r.warned_ms.is_none_or(|t| now - t > RATE_WINDOW_MS);
            if warn {
                r.warned_ms = Some(now);
            }
            return Some(warn);
        }
        r.seen.push_back(now);
        None
    }

    /// Handles one update. It never waits: the next update may be the approval someone is about to miss.
    fn on_inbound(self: &Arc<Self>, inbound: Inbound) -> HandlerOutcome {
        let Some(store) = self.store.get().cloned() else {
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
        if let Some(warn) = self.rate_limited(id.user_id) {
            // A disabled account hears nothing, here as everywhere.
            let warn = warn
                && !matches!(
                    store.account(bot.id, id.user_id),
                    Ok(Some(a)) if a.status != AccountStatus::Paired
                );
            let text = warn.then(|| {
                say(
                    self.lang(id.language_code.as_deref()).as_deref(),
                    "manager.slow_down_a_little_too_many",
                )
            });
            // A button must never be left spinning, even when there is nothing more to say.
            if let Command::Callback { id: cb, .. } = &inbound.command {
                let me = Arc::clone(self);
                let cb = cb.clone();
                tokio::spawn(async move { me.answer_callback(&cb, text, false).await });
            } else if let Some(text) = text {
                self.reply_later(id.chat_id, text.to_owned());
            }
            return HandlerOutcome::Done;
        }
        let lang = self.lang(id.language_code.as_deref());
        let lang = lang.as_deref();
        let account = match store.account(bot.id, id.user_id) {
            Ok(a) => a,
            Err(_) => return HandlerOutcome::Retry,
        };
        // An account that was switched off gets no answer to anything, a pairing code included.
        if account
            .as_ref()
            .is_some_and(|a| a.status != AccountStatus::Paired)
        {
            return HandlerOutcome::Done;
        }
        match &inbound.command {
            Command::Start { code: Some(c), .. } | Command::Code { code: Some(c), .. } => {
                if account.is_some() {
                    self.reply_later(id.chat_id, self.m("pairing.already_paired").to_owned());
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
                self.reply_later(id.chat_id, say(lang, "pairing.invalid_code").to_owned());
                return HandlerOutcome::Done;
            }
            _ => {}
        }
        let Some(account) = account else {
            if let Command::Callback { id: cb, .. } = &inbound.command {
                let me = Arc::clone(self);
                let (cb, text) = (cb.clone(), say(lang, "pairing.not_paired_help"));
                tokio::spawn(async move { me.answer_callback(&cb, Some(text), true).await });
            } else {
                self.reply_later(id.chat_id, say(lang, "pairing.not_paired_help").to_owned());
            }
            return HandlerOutcome::Done;
        };
        let _ = store.touch_last_seen(bot.id, id.user_id, now_ms());
        self.dispatch(&store, bot, account, inbound);
        HandlerOutcome::Done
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
        let lang = self.lang(id.language_code.as_deref());
        let lang = lang.as_deref();
        if !allowed {
            self.reply_later(
                id.chat_id,
                self.m("manager.new_pairings_are_switched_off_in")
                    .to_owned(),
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
                self.reply_later(id.chat_id, say(lang, "pairing.awaiting").to_owned());
                if created {
                    let _ = store.record_activity(
                        now,
                        "pairing",
                        "requested",
                        Some(id.user_id),
                        "pairing requested; waiting for approval in VS Code",
                    );
                    let _ = request;
                    self.security_notice("notice.pairing_requested");
                    self.changed();
                }
            }
            SubmitOutcome::DeniedForSession => {
                self.reply_later(id.chat_id, say(lang, "pairing.denied").to_owned());
            }
            SubmitOutcome::AlreadyPaired => {
                self.reply_later(id.chat_id, self.m("pairing.already_paired").to_owned());
            }
            SubmitOutcome::InvalidCode(_) | SubmitOutcome::PairingDisabled => {
                self.reply_later(id.chat_id, say(lang, "pairing.invalid_code").to_owned());
            }
            SubmitOutcome::TooManyPending => {
                self.reply_later(
                    id.chat_id,
                    self.m("manager.too_many_pairing_requests_are_waiting")
                        .to_owned(),
                );
            }
        }
        HandlerOutcome::Done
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

    /// Every subagent run, newest first. A run view holds neither its task nor its result; its `progress` is written
    /// by the model and is not shown in a chat.
    pub(crate) fn telegram_runs(&self) -> Vec<Value> {
        self.subagents.views()
    }

    /// Cancels one subagent run for the owner and returns the state it reached.
    pub(crate) fn telegram_run_cancel(&self, id: &str) -> Result<String, Refusal> {
        let v = self.subagents.cancel_run(id).ok_or(Refusal::RunGone)?;
        Ok(match v["state"].as_str() {
            // It was asked to stop and ends when the step in flight does.
            None | Some("running") => "cancelling".to_owned(),
            Some(s) => s.to_owned(),
        })
    }

    /// One sample of the gateway for the notification watcher: what failed since the audit entry `since`, or nothing
    /// of the past when there was no sample before (`None`).
    pub(crate) async fn telegram_probe(self: &Arc<Self>, since: Option<u64>) -> events::Probe {
        let lease = self.lease().ok();
        let active = lease
            .as_ref()
            .is_some_and(|l| l.state == codemcp_coordinator::State::Active);
        let workspace = self.telegram_workspace().map(|(w, _)| w).filter(|_| active);
        let audit = self.audit.list(200);
        let last_seq = since.unwrap_or(0);
        let mut audit_seq = last_seq;
        let mut failures = Vec::new();
        for e in audit["events"].as_array().into_iter().flatten().rev() {
            let seq = e["seq"].as_u64().unwrap_or(0);
            if seq <= last_seq {
                continue;
            }
            audit_seq = audit_seq.max(seq);
            if since.is_none() {
                continue;
            }
            let outcome = e["outcome"].as_str().unwrap_or("ok");
            if outcome != "ok" && !matches!(outcome, "ApprovalDenied" | "Cancelled") {
                failures.push(events::Failure {
                    tool: e["tool"].as_str().unwrap_or("tool").to_owned(),
                    code: outcome.to_owned(),
                    category: e["category"].as_str().unwrap_or("").to_owned(),
                    ms: e["durationMs"].as_u64().unwrap_or(0),
                    operation_id: e["operationId"].as_str().unwrap_or("").to_owned(),
                    summary: String::new(),
                    reason: String::new(),
                });
            }
        }
        // What failed and why comes from the trace; a flood is described by its first few calls only.
        for f in failures.iter_mut().take(5) {
            (f.summary, f.reason) = self.telegram_failure_detail(&f.operation_id).await;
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
        let runs = self
            .telegram_runs()
            .iter()
            .map(|r| events::RunSeen {
                id: r["runId"].as_str().unwrap_or("").to_owned(),
                title: r["title"].as_str().map(str::to_owned),
                state: r["state"].as_str().unwrap_or("").to_owned(),
            })
            .collect();
        events::Probe {
            lease_active: active,
            workspace,
            generation: lease.map_or(0, |l| l.generation),
            windows: self.telegram_window_count(),
            approvals,
            failures,
            audit_seq,
            runs,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_full_button_table_gives_up_the_oldest_and_keeps_the_newest() {
        let dir = std::env::temp_dir().join(format!("codemcp-tg-mint-{}", random_token(8)));
        let m = TelegramManager::open(Weak::new(), &dir, TelegramSeams::default());
        let minted: Vec<String> = (0..CALLBACK_MAX + 10)
            .map(|i| {
                let user = i64::try_from(i % 3).unwrap();
                m.mint(user, user, Act::ControlSelect(Control::BrowserClose))
                    .unwrap()
            })
            .collect();
        let g = m.lock();
        assert_eq!(g.callbacks.len(), CALLBACK_MAX);
        assert!(minted[..10].iter().all(|t| !g.callbacks.contains_key(t)));
        assert!(minted[10..].iter().all(|t| g.callbacks.contains_key(t)));
        drop(g);
        drop(m);
        let _ = std::fs::remove_dir_all(dir);
    }
}
