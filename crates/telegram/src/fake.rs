//! **FAKE** of the Telegram Bot API for tests: an in-process axum server on `127.0.0.1:0`. It implements
//! just enough of `getMe`, `getUpdates`, `sendMessage`, `answerCallbackQuery`, `setMyCommands`,
//! `getWebhookInfo` and `deleteWebhook` to drive the client, poller and gateway without any real network.

use std::collections::{HashMap, HashSet, VecDeque};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use axum::Router;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use serde_json::{Value, json};
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

/// A message the bot sent through the fake.
#[derive(Debug, Clone, PartialEq)]
pub struct SentMessage {
    /// Message id (stable across edits).
    pub message_id: i64,
    /// Target chat.
    pub chat_id: i64,
    /// Text.
    pub text: String,
    /// `parse_mode` when set.
    pub parse_mode: Option<String>,
    /// `reply_markup` when set.
    pub reply_markup: Option<Value>,
}

/// An `answerCallbackQuery` call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AnsweredCallback {
    /// Callback query id.
    pub id: String,
    /// Optional notification text.
    pub text: Option<String>,
    /// Whether it was shown as a modal alert.
    pub alert: bool,
}

/// A `setMyCommands` call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SetCommands {
    /// Scope type (`chat`, `all_private_chats`).
    pub scope: String,
    /// Language the list is restricted to.
    pub language_code: Option<String>,
    /// Chat scope (0 for a scope without a chat).
    pub chat_id: i64,
    /// `(command, description)` pairs.
    pub commands: Vec<(String, String)>,
}

#[derive(Default)]
struct Book {
    updates: Vec<Value>,
    sent: Vec<SentMessage>,
    answered: Vec<AnsweredCallback>,
    commands: Vec<SetCommands>,
    /// Every call of a method the fake only records (`method`, args), and every `editMessageText`.
    recorded: Vec<(String, Value)>,
    failures: HashMap<String, VecDeque<(u16, Value)>>,
    /// `sendMessage` calls whose text contains one of these fail with a 500 every time.
    failing_texts: Vec<String>,
    /// The next `sendMessage` whose text contains the first part answers 429 with this `retry_after`.
    limited_texts: Vec<(String, u64)>,
    /// `sendMessage` to these chats does not answer.
    stalled: HashSet<i64>,
    /// The next call of this method is answered only when it is let go.
    hold: Option<String>,
    /// That call has arrived.
    holding: bool,
    webhook_url: String,
    blocked: HashSet<i64>,
    calls: HashMap<String, usize>,
    offsets: Vec<i64>,
    limits: Vec<u64>,
    token: String,
    bot_id: i64,
    username: String,
}

struct Inner {
    state: Mutex<Book>,
    notify: Notify,
    inflight_polls: AtomicUsize,
    next_update_id: AtomicI64,
    next_message_id: AtomicI64,
}

impl Inner {
    fn lock(&self) -> MutexGuard<'_, Book> {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

/// Handle to a running fake Bot API. Dropping it shuts the server down.
pub struct FakeTelegram {
    inner: Arc<Inner>,
    addr: SocketAddr,
    shutdown: CancellationToken,
}

impl std::fmt::Debug for FakeTelegram {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FakeTelegram")
            .field("addr", &self.addr)
            .finish_non_exhaustive()
    }
}

impl Drop for FakeTelegram {
    fn drop(&mut self) {
        self.shutdown.cancel();
    }
}

fn envelope_error(status: u16, description: &str, retry_after: Option<u64>) -> (u16, Value) {
    let mut v = json!({"ok": false, "error_code": status, "description": description});
    if let Some(r) = retry_after {
        v["parameters"] = json!({"retry_after": r});
    }
    (status, v)
}

fn respond((status, body): (u16, Value)) -> Response {
    (
        StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
        axum::Json(body),
    )
        .into_response()
}

struct InflightGuard<'a>(&'a AtomicUsize);

impl Drop for InflightGuard<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

async fn handle(
    State(inner): State<Arc<Inner>>,
    Path((bot, method)): Path<(String, String)>,
    body: Bytes,
) -> Response {
    if bot.strip_prefix("bot") != Some(inner.lock().token.as_str()) {
        return respond(envelope_error(401, "Unauthorized", None));
    }
    let args: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    let held = {
        let mut st = inner.lock();
        *st.calls.entry(method.clone()).or_default() += 1;
        let queued = st
            .failures
            .get_mut(&method)
            .and_then(VecDeque::pop_front)
            .or_else(|| st.failures.get_mut("*").and_then(VecDeque::pop_front));
        if let Some((status, body)) = queued {
            return respond((status, body));
        }
        if method == "sendMessage" {
            let text = args["text"].as_str().unwrap_or_default();
            if let Some(i) = st
                .limited_texts
                .iter()
                .position(|(n, _)| text.contains(n.as_str()))
            {
                let (_, secs) = st.limited_texts.remove(i);
                return respond(envelope_error(429, "Too Many Requests", Some(secs)));
            }
            if st.failing_texts.iter().any(|n| text.contains(n.as_str())) {
                return respond(envelope_error(500, "Internal Server Error: injected", None));
            }
        }
        st.hold
            .take_if(|m| *m == method)
            .inspect(|_| st.holding = true)
            .is_some()
    };
    if held {
        // The answer is the one that was true when the call arrived.
        let answer = dispatch(&inner, &method, &args).await;
        loop {
            let changed = inner.notify.notified();
            if !inner.lock().holding {
                break;
            }
            changed.await;
        }
        return respond(answer);
    }
    if method == "sendMessage" {
        let chat = args["chat_id"].as_i64().unwrap_or_default();
        loop {
            let changed = inner.notify.notified();
            if !inner.lock().stalled.contains(&chat) {
                break;
            }
            changed.await;
        }
    }
    respond(dispatch(&inner, &method, &args).await)
}

async fn dispatch(inner: &Inner, method: &str, args: &Value) -> (u16, Value) {
    let ok = |result: Value| (200, json!({"ok": true, "result": result}));
    match method {
        "getMe" => {
            let st = inner.lock();
            ok(json!({
                "id": st.bot_id, "is_bot": true, "first_name": "FakeBot", "username": st.username
            }))
        }
        "getUpdates" => get_updates(inner, args).await,
        "sendMessage" => {
            let chat_id = args["chat_id"].as_i64().unwrap_or_default();
            let text = args["text"].as_str().unwrap_or_default().to_owned();
            let parse_mode = args["parse_mode"].as_str().map(str::to_owned);
            if parse_mode.as_deref() == Some("HTML") && !html_is_valid(&text) {
                return envelope_error(
                    400,
                    "Bad Request: can't parse entities: unsupported or unbalanced HTML",
                    None,
                );
            }
            let mut st = inner.lock();
            if st.blocked.contains(&chat_id) {
                return envelope_error(403, "Forbidden: bot was blocked by the user", None);
            }
            let message_id = inner.next_message_id.fetch_add(1, Ordering::SeqCst);
            st.sent.push(SentMessage {
                message_id,
                chat_id,
                text: text.clone(),
                parse_mode,
                reply_markup: args.get("reply_markup").cloned(),
            });
            drop(st);
            ok(json!({
                "message_id": message_id,
                "date": 0, "chat": {"id": chat_id, "type": "private"}, "text": text
            }))
        }
        "editMessageText" => {
            let chat_id = args["chat_id"].as_i64().unwrap_or_default();
            let message_id = args["message_id"].as_i64().unwrap_or_default();
            let text = args["text"].as_str().unwrap_or_default().to_owned();
            let parse_mode = args["parse_mode"].as_str().map(str::to_owned);
            if parse_mode.as_deref() == Some("HTML") && !html_is_valid(&text) {
                return envelope_error(
                    400,
                    "Bad Request: can't parse entities: unsupported or unbalanced HTML",
                    None,
                );
            }
            let markup = args.get("reply_markup").cloned();
            let mut st = inner.lock();
            st.recorded.push((method.to_owned(), args.clone()));
            let Some(m) = st
                .sent
                .iter_mut()
                .find(|m| m.chat_id == chat_id && m.message_id == message_id)
            else {
                return envelope_error(400, "Bad Request: message to edit not found", None);
            };
            if m.text == text && m.reply_markup == markup {
                return envelope_error(
                    400,
                    "Bad Request: message is not modified: specified new message content and reply markup are exactly the same as a current content and reply markup of the message",
                    None,
                );
            }
            m.text = text;
            m.parse_mode = parse_mode;
            m.reply_markup = markup;
            drop(st);
            ok(
                json!({"message_id": message_id, "date": 0, "chat": {"id": chat_id, "type": "private"}}),
            )
        }
        "deleteMessage" => {
            let chat_id = args["chat_id"].as_i64().unwrap_or_default();
            let message_id = args["message_id"].as_i64().unwrap_or_default();
            inner
                .lock()
                .sent
                .retain(|m| !(m.chat_id == chat_id && m.message_id == message_id));
            ok(json!(true))
        }
        "sendChatAction"
        | "deleteMyCommands"
        | "setChatMenuButton"
        | "setMyDescription"
        | "setMyShortDescription" => {
            inner
                .lock()
                .recorded
                .push((method.to_owned(), args.clone()));
            ok(json!(true))
        }
        "answerCallbackQuery" => {
            inner.lock().answered.push(AnsweredCallback {
                id: args["callback_query_id"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned(),
                text: args["text"].as_str().map(str::to_owned),
                alert: args["show_alert"].as_bool().unwrap_or(false),
            });
            ok(json!(true))
        }
        "setMyCommands" => {
            let commands = args["commands"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .map(|c| {
                            (
                                c["command"].as_str().unwrap_or_default().to_owned(),
                                c["description"].as_str().unwrap_or_default().to_owned(),
                            )
                        })
                        .collect()
                })
                .unwrap_or_default();
            inner.lock().commands.push(SetCommands {
                scope: args["scope"]["type"]
                    .as_str()
                    .unwrap_or("default")
                    .to_owned(),
                language_code: args["language_code"].as_str().map(str::to_owned),
                chat_id: args["scope"]["chat_id"].as_i64().unwrap_or_default(),
                commands,
            });
            ok(json!(true))
        }
        "getWebhookInfo" => {
            let url = inner.lock().webhook_url.clone();
            ok(json!({"url": url, "has_custom_certificate": false, "pending_update_count": 0}))
        }
        "deleteWebhook" => {
            inner.lock().webhook_url.clear();
            ok(json!(true))
        }
        _ => envelope_error(404, "Not Found", None),
    }
}

/// A strict check of the subset of HTML that Telegram accepts: balanced known tags, no stray `<`, and `&`
/// only as part of an entity. A message that fails here would be rejected by the real API.
fn html_is_valid(text: &str) -> bool {
    const TAGS: [&str; 16] = [
        "b",
        "strong",
        "i",
        "em",
        "u",
        "ins",
        "s",
        "strike",
        "del",
        "code",
        "pre",
        "a",
        "blockquote",
        "tg-spoiler",
        "tg-time",
        "span",
    ];
    let bytes = text.as_bytes();
    let mut stack: Vec<&str> = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'<' => {
                let Some(end) = text[i..].find('>') else {
                    return false;
                };
                let inner = &text[i + 1..i + end];
                if let Some(name) = inner.strip_prefix('/') {
                    if stack.pop() != Some(name) {
                        return false;
                    }
                } else {
                    let name = inner.split(' ').next().unwrap_or_default();
                    if !TAGS.contains(&name) {
                        return false;
                    }
                    stack.push(name);
                }
                i += end + 1;
            }
            b'&' => {
                let Some(semi) = text[i..].find(';') else {
                    return false;
                };
                let ent = &text[i + 1..i + semi];
                let known = matches!(ent, "amp" | "lt" | "gt" | "quot")
                    || ent
                        .strip_prefix('#')
                        .is_some_and(|d| !d.is_empty() && d.bytes().all(|b| b.is_ascii_digit()));
                if !known {
                    return false;
                }
                i += semi + 1;
            }
            _ => i += 1,
        }
    }
    stack.is_empty()
}

async fn get_updates(inner: &Inner, args: &Value) -> (u16, Value) {
    if !inner.lock().webhook_url.is_empty() {
        return envelope_error(
            409,
            "Conflict: can't use getUpdates method while webhook is active; use deleteWebhook to delete the webhook first",
            None,
        );
    }
    if inner.inflight_polls.fetch_add(1, Ordering::SeqCst) > 0 {
        inner.inflight_polls.fetch_sub(1, Ordering::SeqCst);
        return envelope_error(
            409,
            "Conflict: terminated by other getUpdates request; make sure that only one bot instance is running",
            None,
        );
    }
    let _guard = InflightGuard(&inner.inflight_polls);
    let offset = args["offset"].as_i64().unwrap_or(0);
    let asked = args["limit"].as_u64().unwrap_or(100);
    let limit = asked.clamp(1, 100) as usize;
    let timeout = Duration::from_secs(args["timeout"].as_u64().unwrap_or(0).min(60));
    let deadline = tokio::time::Instant::now() + timeout;
    {
        let mut st = inner.lock();
        st.offsets.push(offset);
        st.limits.push(asked);
    }
    loop {
        let notified = inner.notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        {
            let mut st = inner.lock();
            if offset > 0 {
                st.updates
                    .retain(|u| u["update_id"].as_i64().unwrap_or(0) >= offset);
            }
            let batch: Vec<Value> = st.updates.iter().take(limit).cloned().collect();
            if !batch.is_empty() {
                return (200, json!({"ok": true, "result": batch}));
            }
        }
        tokio::select! {
            () = &mut notified => {}
            () = tokio::time::sleep_until(deadline) => {
                return (200, json!({"ok": true, "result": []}));
            }
        }
    }
}

impl FakeTelegram {
    /// Starts the fake for a bot with `token`, `bot_id` and `username` on a random loopback port.
    ///
    /// # Panics
    /// When the loopback listener cannot be bound.
    pub async fn start(token: &str, bot_id: i64, username: &str) -> Self {
        let inner = Arc::new(Inner {
            state: Mutex::new(Book {
                token: token.to_owned(),
                bot_id,
                username: username.to_owned(),
                ..Book::default()
            }),
            notify: Notify::new(),
            inflight_polls: AtomicUsize::new(0),
            next_update_id: AtomicI64::new(1),
            next_message_id: AtomicI64::new(1000),
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind loopback");
        let addr = listener.local_addr().expect("local addr");
        let app = Router::new()
            .route("/{bot}/{method}", post(handle))
            .with_state(inner.clone());
        let shutdown = CancellationToken::new();
        let token = shutdown.clone();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app)
                .with_graceful_shutdown(token.cancelled_owned())
                .await;
        });
        Self {
            inner,
            addr,
            shutdown,
        }
    }

    /// Base URL to pass to [`crate::api::Client::with_base_url`].
    #[must_use]
    pub fn base_url(&self) -> String {
        format!("http://{}", self.addr)
    }

    /// A client already pointed at this fake.
    ///
    /// # Panics
    /// Never for a well-formed token.
    #[must_use]
    pub fn client(&self) -> crate::api::Client {
        let token = self.inner.lock().token.clone();
        crate::api::Client::with_base_url(&self.base_url(), &token).expect("fake client")
    }

    /// From now on the server knows only this other bot. Messages already sent stay.
    pub fn become_bot(&self, token: &str, bot_id: i64, username: &str) {
        let mut st = self.inner.lock();
        st.token = token.to_owned();
        st.bot_id = bot_id;
        st.username = username.to_owned();
    }

    /// Queues a raw update; assigns `update_id` when absent. Returns the id.
    pub fn push_update(&self, mut update: Value) -> i64 {
        let id = match update["update_id"].as_i64() {
            Some(id) => id,
            None => {
                let id = self.inner.next_update_id.fetch_add(1, Ordering::SeqCst);
                update["update_id"] = json!(id);
                id
            }
        };
        self.inner.lock().updates.push(update);
        self.inner.notify.notify_waiters();
        id
    }

    /// Queues a text message from a human in their own private chat (`chat.id == user_id`).
    pub fn push_private_message(&self, user_id: i64, text: &str) -> i64 {
        self.push_update(json!({
            "message": {
                "message_id": self.inner.next_message_id.fetch_add(1, Ordering::SeqCst),
                "date": 0,
                "from": {"id": user_id, "is_bot": false, "first_name": "Test",
                         "username": format!("user{user_id}"), "language_code": "en"},
                "chat": {"id": user_id, "type": "private"},
                "text": text
            }
        }))
    }

    /// Queues a button press in the user's private chat (on a message with id 1).
    pub fn push_callback(&self, user_id: i64, callback_id: &str, data: &str) -> i64 {
        self.push_callback_on(user_id, callback_id, data, 1)
    }

    /// Queues a button press on the bot message `message_id`.
    pub fn push_callback_on(
        &self,
        user_id: i64,
        callback_id: &str,
        data: &str,
        message_id: i64,
    ) -> i64 {
        self.push_update(json!({
            "callback_query": {
                "id": callback_id,
                "from": {"id": user_id, "is_bot": false, "first_name": "Test"},
                "message": {"message_id": message_id, "date": 0, "chat": {"id": user_id, "type": "private"}},
                "data": data
            }
        }))
    }

    /// Calls of the methods the fake only records (`sendChatAction`, `deleteMyCommands`,
    /// `setChatMenuButton`, `setMyDescription`, `setMyShortDescription`): `(method, arguments)`.
    #[must_use]
    pub fn recorded_calls(&self) -> Vec<(String, Value)> {
        self.inner.lock().recorded.clone()
    }

    /// Messages sent by the bot so far.
    #[must_use]
    pub fn sent_messages(&self) -> Vec<SentMessage> {
        self.inner.lock().sent.clone()
    }

    /// `answerCallbackQuery` calls so far.
    #[must_use]
    pub fn answered_callbacks(&self) -> Vec<AnsweredCallback> {
        self.inner.lock().answered.clone()
    }

    /// `setMyCommands` calls so far.
    #[must_use]
    pub fn set_commands(&self) -> Vec<SetCommands> {
        self.inner.lock().commands.clone()
    }

    /// Offsets requested by `getUpdates`, in order.
    #[must_use]
    pub fn requested_offsets(&self) -> Vec<i64> {
        self.inner.lock().offsets.clone()
    }

    /// The `limit` of each `getUpdates`, in order.
    #[must_use]
    pub fn requested_limits(&self) -> Vec<u64> {
        self.inner.lock().limits.clone()
    }

    /// Number of calls received for `method` (Bot API spelling, e.g. `getUpdates`).
    #[must_use]
    pub fn call_count(&self, method: &str) -> usize {
        self.inner.lock().calls.get(method).copied().unwrap_or(0)
    }

    /// Updates still queued (not yet confirmed by an offset).
    #[must_use]
    pub fn pending_updates(&self) -> usize {
        self.inner.lock().updates.len()
    }

    /// Makes the next call of `method` (`"*"` = any) answer with `status` and the raw JSON `body`.
    pub fn fail_next(&self, method: &str, status: u16, body: Value) {
        self.inner
            .lock()
            .failures
            .entry(method.to_owned())
            .or_default()
            .push_back((status, body));
    }

    /// Makes every `sendMessage` whose text contains `needle` answer 500 (nothing is recorded as sent).
    pub fn fail_sends_containing(&self, needle: &str) {
        self.inner.lock().failing_texts.push(needle.to_owned());
    }

    /// Makes the next `sendMessage` whose text contains `needle` answer 429 with `retry_after`, once.
    pub fn rate_limit_send_containing(&self, needle: &str, retry_after: u64) {
        self.inner
            .lock()
            .limited_texts
            .push((needle.to_owned(), retry_after));
    }

    /// Leaves every `sendMessage` to `chat_id` without an answer until [`Self::release_chat`].
    pub fn stall_chat(&self, chat_id: i64) {
        self.inner.lock().stalled.insert(chat_id);
    }

    /// Lets the messages held back by [`Self::stall_chat`] through.
    pub fn release_chat(&self, chat_id: i64) {
        self.inner.lock().stalled.remove(&chat_id);
        self.inner.notify.notify_waiters();
    }

    /// Holds back the answer to the next call of `method` until [`Self::release_held`].
    pub fn hold_next(&self, method: &str) {
        self.inner.lock().hold = Some(method.to_owned());
    }

    /// Whether a call is held back by [`Self::hold_next`].
    #[must_use]
    pub fn is_holding(&self) -> bool {
        self.inner.lock().holding
    }

    /// Lets the call held back by [`Self::hold_next`] through.
    pub fn release_held(&self) {
        self.inner.lock().holding = false;
        self.inner.notify.notify_waiters();
    }

    /// Makes the next call of any method answer 429 with `retry_after`.
    pub fn rate_limit_next(&self, retry_after: u64) {
        let (status, body) =
            envelope_error(429, "Too Many Requests: retry later", Some(retry_after));
        self.fail_next("*", status, body);
    }

    /// Sets the webhook URL reported by `getWebhookInfo` (non-empty blocks `getUpdates` with 409).
    pub fn set_webhook(&self, url: &str) {
        self.inner.lock().webhook_url = url.to_owned();
    }

    /// Makes `sendMessage` to `chat_id` fail with 403 (the user blocked the bot).
    pub fn block_user(&self, chat_id: i64) {
        self.inner.lock().blocked.insert(chat_id);
    }
}
