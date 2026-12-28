//! Typed Telegram Bot API client.
//!
//! The bot token is part of every request URL, so neither [`Client`] nor any [`ApiError`] ever formats the
//! URL, the token or the underlying transport error text.

use std::fmt;
use std::time::Duration;

use reqwest::redirect::Policy;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::format;

/// Production Bot API origin.
const DEFAULT_BASE: &str = "https://api.telegram.org";
/// Default cap for a response body, enforced while streaming.
pub const DEFAULT_MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
/// How many times the response cap a `getUpdates` for a single update may take: there is no smaller batch to ask
/// for, and refusing it would block every update behind it.
const SINGLE_UPDATE_FACTOR: usize = 8;
/// Default timeout for ordinary (non long-poll) requests.
pub const DEFAULT_REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
/// Extra time granted on top of the long-poll timeout.
pub const POLL_SLACK: Duration = Duration::from_secs(10);
/// Largest batch Telegram returns for `getUpdates`.
pub const MAX_UPDATES_LIMIT: u8 = 100;

fn default_true() -> bool {
    // Fail closed: a user object without `is_bot` is treated as a bot.
    true
}

/// Telegram user.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct User {
    /// Unique identifier.
    pub id: i64,
    /// Whether the user is a bot (missing is treated as true).
    #[serde(default = "default_true")]
    pub is_bot: bool,
    /// First name.
    #[serde(default)]
    pub first_name: String,
    /// Last name.
    #[serde(default)]
    pub last_name: Option<String>,
    /// Username without `@`.
    #[serde(default)]
    pub username: Option<String>,
    /// IETF language tag.
    #[serde(default)]
    pub language_code: Option<String>,
}

/// Telegram chat.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Chat {
    /// Unique identifier.
    pub id: i64,
    /// `private`, `group`, `supergroup` or `channel`.
    #[serde(rename = "type")]
    pub chat_type: String,
    /// Username, when any.
    #[serde(default)]
    pub username: Option<String>,
}

/// Telegram message (only the fields the gateway inspects).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Message {
    /// Identifier inside the chat.
    pub message_id: i64,
    /// Sender.
    #[serde(default)]
    pub from: Option<User>,
    /// Channel/group the message was sent on behalf of.
    #[serde(default)]
    pub sender_chat: Option<Chat>,
    /// Chat the message belongs to.
    pub chat: Chat,
    /// Unix time.
    #[serde(default)]
    pub date: i64,
    /// Text content.
    #[serde(default)]
    pub text: Option<String>,
    /// Bot the message was sent through.
    #[serde(default)]
    pub via_bot: Option<User>,
    /// Present on forwarded messages.
    #[serde(default)]
    pub forward_origin: Option<Value>,
    /// Legacy forward marker.
    #[serde(default)]
    pub forward_date: Option<i64>,
}

/// Callback query from an inline keyboard button.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CallbackQuery {
    /// Query id used to answer it.
    pub id: String,
    /// Who pressed the button.
    pub from: User,
    /// The message holding the button.
    #[serde(default)]
    pub message: Option<Message>,
    /// Opaque data attached to the button.
    #[serde(default)]
    pub data: Option<String>,
}

/// One incoming update. Kinds other than `message` and `callback_query` land in [`Update::unknown`] so the
/// ingress filter can reject them without failing decode.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Update {
    /// Monotonic update id.
    pub update_id: i64,
    /// New message.
    #[serde(default)]
    pub message: Option<Message>,
    /// Button press.
    #[serde(default)]
    pub callback_query: Option<CallbackQuery>,
    /// Every other field (other update kinds).
    #[serde(flatten)]
    pub unknown: Map<String, Value>,
}

impl Update {
    /// Decodes one update. If its payload does not fit our DTOs the update survives as a bare id with no
    /// known payload (so it is rejected and its id still committed); without an id it is dropped.
    #[must_use]
    pub fn from_value(value: Value) -> Option<Self> {
        let update_id = value.get("update_id")?.as_i64()?;
        Some(serde_json::from_value(value).unwrap_or_else(|_| Self {
            update_id,
            message: None,
            callback_query: None,
            unknown: Map::new(),
        }))
    }
}

/// Bot command shown in the Telegram menu.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BotCommand {
    /// Lowercase command without `/`.
    pub command: String,
    /// Description, 3-256 chars.
    pub description: String,
}

/// Text copied to the clipboard by a "copy" button.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CopyText {
    /// The text, 1-256 characters.
    pub text: String,
}

/// Inline keyboard button: a callback, a link or a copy-to-clipboard action.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InlineButton {
    /// Label.
    pub text: String,
    /// Opaque data, at most 64 bytes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub callback_data: Option<String>,
    /// An `https` or `tg` link.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    /// Copies the text on tap.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub copy_text: Option<CopyText>,
    /// Colour: `primary`, `success` or `danger` (clients that do not know it ignore it).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub style: Option<String>,
}

impl InlineButton {
    /// A button that sends `data` back to the bot.
    #[must_use]
    pub fn callback(text: impl Into<String>, data: impl Into<String>) -> Self {
        Self {
            text: text.into(),
            callback_data: Some(data.into()),
            url: None,
            copy_text: None,
            style: None,
        }
    }

    /// A button that opens `url`.
    #[must_use]
    pub fn link(text: impl Into<String>, url: impl Into<String>) -> Self {
        Self {
            text: text.into(),
            callback_data: None,
            url: Some(url.into()),
            copy_text: None,
            style: None,
        }
    }

    /// A button that copies `value` to the clipboard.
    #[must_use]
    pub fn copy(text: impl Into<String>, value: impl Into<String>) -> Self {
        Self {
            text: text.into(),
            callback_data: None,
            url: None,
            copy_text: Some(CopyText { text: value.into() }),
            style: None,
        }
    }

    /// Colours the button (`primary`, `success` or `danger`).
    #[must_use]
    pub fn styled(mut self, style: &str) -> Self {
        self.style = Some(style.to_owned());
        self
    }
}

/// Where a command list or menu button applies.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CommandScope {
    /// Every private chat (the default for people who are not paired).
    AllPrivateChats,
    /// One chat.
    Chat(i64),
}

impl CommandScope {
    fn json(self) -> Value {
        match self {
            Self::AllPrivateChats => json!({ "type": "all_private_chats" }),
            Self::Chat(id) => json!({ "type": "chat", "chat_id": id }),
        }
    }
}

/// Inline keyboard attached to a message.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InlineKeyboardMarkup {
    /// Rows of buttons.
    pub inline_keyboard: Vec<Vec<InlineButton>>,
}

/// Message text formatting.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ParseMode {
    /// Telegram HTML subset (use [`format::html_escape`] for dynamic text).
    Html,
}

/// Result of `getWebhookInfo`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct WebhookInfo {
    /// Webhook URL; empty when none is set.
    #[serde(default)]
    pub url: String,
    /// Updates waiting for delivery.
    #[serde(default)]
    pub pending_update_count: i64,
}

impl WebhookInfo {
    /// Whether a webhook is configured (which blocks `getUpdates`).
    #[must_use]
    pub fn is_active(&self) -> bool {
        !self.url.is_empty()
    }
}

/// Failure of a Bot API call. Messages never contain the token or URL.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ApiError {
    /// 401: the token is invalid or revoked.
    #[error("telegram rejected the bot credential")]
    Unauthorized,
    /// 403: the user blocked the bot or the bot may not message the chat.
    #[error("telegram refused the request (forbidden or blocked by the user)")]
    Forbidden,
    /// 409: another poller is active or a webhook is set.
    #[error("telegram reports a conflicting consumer (webhook: {webhook})")]
    Conflict {
        /// True when a webhook (not another poller) caused it.
        webhook: bool,
    },
    /// 429: slow down.
    #[error("telegram rate limit, retry after {retry_after_secs}s")]
    RateLimited {
        /// Seconds to wait.
        retry_after_secs: u64,
    },
    /// 5xx from Telegram, or a 401 or 404 that did not come from the Bot API.
    #[error("telegram server error ({0})")]
    Server(u16),
    /// No connection could be made: the request was never sent.
    #[error("network error talking to telegram")]
    Network,
    /// The connection broke after the request may have been sent: Telegram may have carried it out.
    #[error("the connection to telegram broke before it answered")]
    Interrupted,
    /// The request timed out.
    #[error("request to telegram timed out")]
    Timeout,
    /// 400 with a sanitized description.
    #[error("telegram rejected the request: {0}")]
    BadRequest(String),
    /// The response could not be decoded.
    #[error("unexpected telegram response")]
    Decode,
    /// The response exceeded the size cap.
    #[error("telegram response exceeded the size limit")]
    TooLarge,
    /// The client could not be configured (bad token shape or base URL).
    #[error("invalid telegram client configuration: {0}")]
    InvalidConfig(&'static str),
}

impl ApiError {
    /// Whether this is Telegram's harmless "message is not modified" answer to an edit.
    #[must_use]
    pub fn is_not_modified(&self) -> bool {
        matches!(self, Self::BadRequest(d) if d.to_ascii_lowercase().contains("not modified"))
    }

    /// Whether Telegram refused the text because its markup could not be parsed.
    #[must_use]
    pub fn is_parse_error(&self) -> bool {
        matches!(self, Self::BadRequest(d) if d.to_ascii_lowercase().contains("parse entities"))
    }

    /// Stable machine code for status surfaces (`unauthorized|forbidden|conflict|webhook_active|
    /// rate_limited|server|network|bad_request|invalid_config`).
    #[must_use]
    pub fn safe_code(&self) -> &'static str {
        match self {
            Self::Unauthorized => "unauthorized",
            Self::Forbidden => "forbidden",
            Self::Conflict { webhook: true } => "webhook_active",
            Self::Conflict { webhook: false } => "conflict",
            Self::RateLimited { .. } => "rate_limited",
            Self::Server(_) | Self::Decode | Self::TooLarge => "server",
            Self::Network | Self::Interrupted | Self::Timeout => "network",
            Self::BadRequest(_) => "bad_request",
            Self::InvalidConfig(_) => "invalid_config",
        }
    }
}

#[derive(Deserialize)]
struct Envelope<T> {
    ok: bool,
    result: Option<T>,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    error_code: Option<u16>,
    #[serde(default)]
    parameters: Option<ResponseParameters>,
}

#[derive(Deserialize)]
struct ResponseParameters {
    #[serde(default)]
    retry_after: Option<u64>,
}

fn is_loopback_host(host: &str) -> bool {
    matches!(host, "127.0.0.1" | "localhost" | "[::1]" | "::1")
}

fn valid_token(token: &str) -> bool {
    let Some((id, secret)) = token.split_once(':') else {
        return false;
    };
    !id.is_empty()
        && id.len() <= 20
        && id.bytes().all(|b| b.is_ascii_digit())
        && (1..=128).contains(&secret.len())
        && secret
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn map_transport(e: &reqwest::Error) -> ApiError {
    // A connection that takes too long is a connect error and a timeout at once; nothing was sent.
    if e.is_connect() {
        ApiError::Network
    } else if e.is_timeout() {
        ApiError::Timeout
    } else {
        ApiError::Interrupted
    }
}

/// Bot API client for one bot token.
#[derive(Clone)]
pub struct Client {
    http: reqwest::Client,
    base: String,
    token: String,
    request_timeout: Duration,
    max_response_bytes: usize,
}

impl fmt::Debug for Client {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Client")
            .field("token", &"<redacted>")
            .field("request_timeout", &self.request_timeout)
            .field("max_response_bytes", &self.max_response_bytes)
            .finish_non_exhaustive()
    }
}

impl Client {
    /// Client for the production Bot API (HTTPS only, no redirects).
    ///
    /// # Errors
    /// [`ApiError::InvalidConfig`] when the token shape is invalid or the HTTP stack cannot start.
    pub fn new(token: &str) -> Result<Self, ApiError> {
        Self::build(DEFAULT_BASE, token, true)
    }

    /// Test seam: a client for `base` (https, or http on a loopback host only). Not for production use.
    ///
    /// # Errors
    /// [`ApiError::InvalidConfig`] for a bad token, an unparsable base or a non-loopback http base.
    pub fn with_base_url(base: &str, token: &str) -> Result<Self, ApiError> {
        let url = reqwest::Url::parse(base).map_err(|_| ApiError::InvalidConfig("base url"))?;
        let host = url.host_str().unwrap_or_default();
        match url.scheme() {
            "https" => {}
            "http" if is_loopback_host(host) => {}
            _ => {
                return Err(ApiError::InvalidConfig(
                    "base url must be https or loopback http",
                ));
            }
        }
        if !url.username().is_empty() || url.password().is_some() || url.query().is_some() {
            return Err(ApiError::InvalidConfig("base url"));
        }
        Self::build(base, token, false)
    }

    fn build(base: &str, token: &str, https_only: bool) -> Result<Self, ApiError> {
        if !valid_token(token) {
            return Err(ApiError::InvalidConfig("token format"));
        }
        let mut builder = reqwest::Client::builder()
            .redirect(Policy::none())
            .https_only(https_only)
            .connect_timeout(Duration::from_secs(10))
            .user_agent("codemcp-telegram");
        if !https_only {
            builder = builder.no_proxy();
        }
        let http = builder
            .build()
            .map_err(|_| ApiError::InvalidConfig("http client"))?;
        Ok(Self {
            http,
            base: base.trim_end_matches('/').to_owned(),
            token: token.to_owned(),
            request_timeout: DEFAULT_REQUEST_TIMEOUT,
            max_response_bytes: DEFAULT_MAX_RESPONSE_BYTES,
        })
    }

    /// Overrides the timeout of non long-poll requests.
    #[must_use]
    pub fn with_request_timeout(mut self, timeout: Duration) -> Self {
        self.request_timeout = timeout;
        self
    }

    /// Overrides the response size cap.
    #[must_use]
    pub fn with_max_response_bytes(mut self, max: usize) -> Self {
        self.max_response_bytes = max;
        self
    }

    fn scrub(&self, text: &str) -> String {
        format::sanitize_display(&text.replace(&self.token, "***"), 200)
    }

    fn classify(&self, code: u16, description: Option<&str>, retry_after: Option<u64>) -> ApiError {
        let description = description.unwrap_or_default();
        match code {
            401 | 404 => ApiError::Unauthorized,
            403 => ApiError::Forbidden,
            409 => ApiError::Conflict {
                webhook: description.to_ascii_lowercase().contains("webhook"),
            },
            429 => ApiError::RateLimited {
                retry_after_secs: retry_after.unwrap_or(1).max(1),
            },
            500..=599 => ApiError::Server(code),
            400 => ApiError::BadRequest(self.scrub(description)),
            _ => ApiError::Decode,
        }
    }

    async fn call<T, B>(&self, method: &str, body: &B, timeout: Duration) -> Result<T, ApiError>
    where
        T: DeserializeOwned,
        B: Serialize + ?Sized,
    {
        self.call_within(method, body, timeout, self.max_response_bytes)
            .await
    }

    async fn call_within<T, B>(
        &self,
        method: &str,
        body: &B,
        timeout: Duration,
        cap: usize,
    ) -> Result<T, ApiError>
    where
        T: DeserializeOwned,
        B: Serialize + ?Sized,
    {
        let url = format!("{}/bot{}/{}", self.base, self.token, method);
        let mut resp = self
            .http
            .post(url)
            .timeout(timeout)
            .json(body)
            .send()
            .await
            .map_err(|e| map_transport(&e))?;
        let status = resp.status();
        if resp.content_length().is_some_and(|l| l > cap as u64) {
            return Err(ApiError::TooLarge);
        }
        let mut buf: Vec<u8> = Vec::new();
        while let Some(chunk) = resp.chunk().await.map_err(|e| map_transport(&e))? {
            if buf.len().saturating_add(chunk.len()) > cap {
                return Err(ApiError::TooLarge);
            }
            buf.extend_from_slice(&chunk);
        }
        match serde_json::from_slice::<Envelope<T>>(&buf) {
            Ok(Envelope {
                ok: true,
                result: Some(result),
                ..
            }) => Ok(result),
            Ok(Envelope {
                ok: true,
                result: None,
                ..
            }) => Err(ApiError::Decode),
            // Only the Bot API itself can reject the token. A proxy or a broken front end answers with a page.
            Ok(Envelope {
                error_code: None, ..
            })
            | Err(_)
                if matches!(status.as_u16(), 401 | 404) =>
            {
                Err(ApiError::Server(status.as_u16()))
            }
            Ok(env) => Err(self.classify(
                env.error_code.unwrap_or(status.as_u16()),
                env.description.as_deref(),
                env.parameters.and_then(|p| p.retry_after),
            )),
            Err(_) if status.is_success() => Err(ApiError::Decode),
            Err(_) => Err(self.classify(status.as_u16(), None, None)),
        }
    }

    /// `getMe`: verifies the token and returns the bot's identity.
    ///
    /// # Errors
    /// [`ApiError`].
    pub async fn get_me(&self) -> Result<User, ApiError> {
        self.call("getMe", &json!({}), self.request_timeout).await
    }

    /// `getUpdates` long poll for `message` and `callback_query` updates only.
    ///
    /// `offset` confirms every update below it. `limit` is clamped to 1..=100. Updates that cannot be
    /// decoded keep their id but carry no payload; updates without an id are dropped.
    ///
    /// # Errors
    /// [`ApiError`]; [`ApiError::TooLarge`] when the batch exceeds the size cap (ask for fewer updates; a
    /// request for a single update has a larger cap).
    pub async fn get_updates(
        &self,
        offset: i64,
        timeout_secs: u64,
        limit: u8,
    ) -> Result<Vec<Update>, ApiError> {
        let limit = limit.clamp(1, MAX_UPDATES_LIMIT);
        let body = json!({
            "offset": offset,
            "timeout": timeout_secs,
            "limit": limit,
            "allowed_updates": ["message", "callback_query"],
        });
        let timeout = Duration::from_secs(timeout_secs).saturating_add(POLL_SLACK);
        let cap = if limit == 1 {
            self.max_response_bytes.saturating_mul(SINGLE_UPDATE_FACTOR)
        } else {
            self.max_response_bytes
        };
        let raw: Vec<Value> = self.call_within("getUpdates", &body, timeout, cap).await?;
        Ok(raw.into_iter().filter_map(Update::from_value).collect())
    }

    /// `sendMessage` without link previews.
    ///
    /// # Errors
    /// [`ApiError`].
    pub async fn send_message(
        &self,
        chat_id: i64,
        text: &str,
        parse_mode: Option<ParseMode>,
        reply_markup: Option<&InlineKeyboardMarkup>,
    ) -> Result<Message, ApiError> {
        let mut body = json!({
            "chat_id": chat_id,
            "text": text,
            "link_preview_options": { "is_disabled": true },
        });
        if let Some(ParseMode::Html) = parse_mode {
            body["parse_mode"] = json!("HTML");
        }
        if let Some(markup) = reply_markup {
            body["reply_markup"] = serde_json::to_value(markup).map_err(|_| ApiError::Decode)?;
        }
        self.call("sendMessage", &body, self.request_timeout).await
    }

    /// `answerCallbackQuery` (stops the client-side spinner). `alert` shows a modal the person must dismiss
    /// instead of a toast.
    ///
    /// # Errors
    /// [`ApiError`].
    pub async fn answer_callback_query(
        &self,
        callback_query_id: &str,
        text: Option<&str>,
        alert: bool,
    ) -> Result<(), ApiError> {
        let mut body = json!({ "callback_query_id": callback_query_id });
        if let Some(text) = text {
            body["text"] = json!(format::truncate(text, 200));
            if alert {
                body["show_alert"] = json!(true);
            }
        }
        self.call::<bool, _>("answerCallbackQuery", &body, self.request_timeout)
            .await
            .map(drop)
    }

    /// `editMessageText`: replaces the text and keyboard of a message the bot sent. Telegram answers 400
    /// "message is not modified" when nothing changed; that is reported as [`ApiError::BadRequest`] and
    /// [`ApiError::is_not_modified`] recognises it.
    ///
    /// # Errors
    /// [`ApiError`].
    pub async fn edit_message_text(
        &self,
        chat_id: i64,
        message_id: i64,
        text: &str,
        parse_mode: Option<ParseMode>,
        reply_markup: Option<&InlineKeyboardMarkup>,
    ) -> Result<(), ApiError> {
        let mut body = json!({
            "chat_id": chat_id,
            "message_id": message_id,
            "text": text,
            "link_preview_options": { "is_disabled": true },
        });
        if let Some(ParseMode::Html) = parse_mode {
            body["parse_mode"] = json!("HTML");
        }
        // An absent keyboard removes the old one: say so explicitly.
        body["reply_markup"] = match reply_markup {
            Some(m) => serde_json::to_value(m).map_err(|_| ApiError::Decode)?,
            None => json!({ "inline_keyboard": [] }),
        };
        self.call::<Value, _>("editMessageText", &body, self.request_timeout)
            .await
            .map(drop)
    }

    /// `deleteMessage`.
    ///
    /// # Errors
    /// [`ApiError`].
    pub async fn delete_message(&self, chat_id: i64, message_id: i64) -> Result<(), ApiError> {
        let body = json!({ "chat_id": chat_id, "message_id": message_id });
        self.call::<bool, _>("deleteMessage", &body, self.request_timeout)
            .await
            .map(drop)
    }

    /// `sendChatAction` with `typing`.
    ///
    /// # Errors
    /// [`ApiError`].
    pub async fn send_typing(&self, chat_id: i64) -> Result<(), ApiError> {
        let body = json!({ "chat_id": chat_id, "action": "typing" });
        self.call::<bool, _>("sendChatAction", &body, self.request_timeout)
            .await
            .map(drop)
    }

    /// `setMyCommands` for a scope. `language_code` restricts the list to people whose Telegram language
    /// matches; `None` is the fallback for everyone else.
    ///
    /// # Errors
    /// [`ApiError`].
    pub async fn set_my_commands(
        &self,
        commands: &[BotCommand],
        scope: CommandScope,
        language_code: Option<&str>,
    ) -> Result<(), ApiError> {
        let mut body = json!({ "commands": commands, "scope": scope.json() });
        if let Some(l) = language_code {
            body["language_code"] = json!(l);
        }
        self.call::<bool, _>("setMyCommands", &body, self.request_timeout)
            .await
            .map(drop)
    }

    /// `deleteMyCommands` for a scope (the chat falls back to the broader list).
    ///
    /// # Errors
    /// [`ApiError`].
    pub async fn delete_my_commands(
        &self,
        scope: CommandScope,
        language_code: Option<&str>,
    ) -> Result<(), ApiError> {
        let mut body = json!({ "scope": scope.json() });
        if let Some(l) = language_code {
            body["language_code"] = json!(l);
        }
        self.call::<bool, _>("deleteMyCommands", &body, self.request_timeout)
            .await
            .map(drop)
    }

    /// `setChatMenuButton` to the commands menu of one chat.
    ///
    /// # Errors
    /// [`ApiError`].
    pub async fn set_commands_menu_button(&self, chat_id: i64) -> Result<(), ApiError> {
        let body = json!({ "chat_id": chat_id, "menu_button": { "type": "commands" } });
        self.call::<bool, _>("setChatMenuButton", &body, self.request_timeout)
            .await
            .map(drop)
    }

    /// `setMyDescription` (shown on an empty chat) for a language; `None` language is the fallback.
    ///
    /// # Errors
    /// [`ApiError`].
    pub async fn set_my_description(
        &self,
        description: &str,
        language_code: Option<&str>,
    ) -> Result<(), ApiError> {
        let mut body = json!({ "description": description });
        if let Some(l) = language_code {
            body["language_code"] = json!(l);
        }
        self.call::<bool, _>("setMyDescription", &body, self.request_timeout)
            .await
            .map(drop)
    }

    /// `setMyShortDescription` (shown on the bot's profile).
    ///
    /// # Errors
    /// [`ApiError`].
    pub async fn set_my_short_description(
        &self,
        description: &str,
        language_code: Option<&str>,
    ) -> Result<(), ApiError> {
        let mut body = json!({ "short_description": description });
        if let Some(l) = language_code {
            body["language_code"] = json!(l);
        }
        self.call::<bool, _>("setMyShortDescription", &body, self.request_timeout)
            .await
            .map(drop)
    }

    /// `getWebhookInfo`.
    ///
    /// # Errors
    /// [`ApiError`].
    pub async fn get_webhook_info(&self) -> Result<WebhookInfo, ApiError> {
        self.call("getWebhookInfo", &json!({}), self.request_timeout)
            .await
    }

    /// `deleteWebhook` keeping pending updates. Only on explicit owner action.
    ///
    /// # Errors
    /// [`ApiError`].
    pub async fn delete_webhook(&self) -> Result<(), ApiError> {
        let body = json!({ "drop_pending_updates": false });
        self.call::<bool, _>("deleteWebhook", &body, self.request_timeout)
            .await
            .map(drop)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unknown_update_kinds_decode_without_payload() {
        let u: Update = serde_json::from_value(json!({
            "update_id": 7,
            "edited_message": {"message_id": 1, "chat": {"id": 1, "type": "private"}}
        }))
        .unwrap();
        assert!(u.message.is_none() && u.callback_query.is_none());
        assert!(u.unknown.contains_key("edited_message"));
    }

    #[test]
    fn undecodable_payload_keeps_the_id() {
        let u = Update::from_value(json!({"update_id": 9, "message": {"oops": true}})).unwrap();
        assert_eq!(u.update_id, 9);
        assert!(u.message.is_none() && u.unknown.is_empty());
        assert!(Update::from_value(json!({"message": {}})).is_none());
    }

    #[test]
    fn missing_is_bot_fails_closed() {
        let u: User = serde_json::from_value(json!({"id": 5, "first_name": "x"})).unwrap();
        assert!(u.is_bot);
    }

    #[test]
    fn token_shape_is_validated() {
        assert!(Client::new("123456:TEST_fake_token_value").is_ok());
        for bad in ["", "abc", "12:", ":abc", "12:a/b", "12:a b", "1x:abc"] {
            assert!(Client::new(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn base_url_seam_is_restricted() {
        let t = "123456:TEST_fake_token_value";
        assert!(Client::with_base_url("http://127.0.0.1:9", t).is_ok());
        assert!(Client::with_base_url("https://example.com", t).is_ok());
        assert!(Client::with_base_url("http://example.com", t).is_err());
        assert!(Client::with_base_url("ftp://127.0.0.1", t).is_err());
    }

    #[test]
    fn debug_and_errors_never_contain_the_token() {
        let token = "123456:TEST_fake_token_value";
        let c = Client::new(token).unwrap();
        assert!(!format!("{c:?}").contains("TEST_fake"));
        assert!(!format!("{c:?}").contains("123456"));
        let leaky = format!("Bad Request: wrong bot {token} here");
        let errs = [
            c.classify(400, Some(&leaky), None),
            c.classify(401, None, None),
            c.classify(403, None, None),
            c.classify(409, Some("Conflict: webhook is active"), None),
            c.classify(429, None, Some(5)),
            c.classify(502, None, None),
            ApiError::Network,
            ApiError::Interrupted,
            ApiError::Timeout,
            ApiError::Decode,
            ApiError::TooLarge,
        ];
        for e in errs {
            for s in [e.to_string(), format!("{e:?}")] {
                assert!(!s.contains(token) && !s.contains("TEST_fake"), "{s}");
            }
        }
    }

    #[test]
    fn classification_and_codes() {
        let c = Client::new("123456:TEST_fake_token_value").unwrap();
        assert_eq!(c.classify(401, None, None).safe_code(), "unauthorized");
        assert_eq!(
            c.classify(409, Some("terminated by other getUpdates"), None)
                .safe_code(),
            "conflict"
        );
        assert_eq!(
            c.classify(
                409,
                Some("can't use getUpdates while webhook is active"),
                None
            )
            .safe_code(),
            "webhook_active"
        );
        assert_eq!(
            c.classify(429, None, Some(9)),
            ApiError::RateLimited {
                retry_after_secs: 9
            }
        );
        assert_eq!(c.classify(503, None, None), ApiError::Server(503));
        assert_eq!(ApiError::Timeout.safe_code(), "network");
    }
}
