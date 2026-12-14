//! Strict private-chat ingress filter and command parser.
//!
//! [`classify`] runs before any command parsing. Everything that is not a plain text message (or a button
//! press) from a human in their own private chat is rejected, and a rejection never produces a reply.

use crate::api::{CallbackQuery, Chat, Message, Update, User};
use crate::format::sanitize_display;

/// Longest text that is parsed as a command (characters); longer text is [`Command::Unknown`].
pub const MAX_COMMAND_TEXT_CHARS: usize = 256;
/// Longest callback payload accepted (Telegram's own limit).
pub const MAX_CALLBACK_DATA_BYTES: usize = 64;
const MAX_NAME_CHARS: usize = 64;
const MAX_USERNAME_CHARS: usize = 32;
const MAX_LANG_CHARS: usize = 16;

/// Who sent an accepted update, sanitized and length bounded.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Identity {
    /// Telegram user id (positive).
    pub user_id: i64,
    /// Private chat id (equals `user_id`).
    pub chat_id: i64,
    /// Username without `@`.
    pub username: Option<String>,
    /// First name (never empty).
    pub first_name: String,
    /// Last name.
    pub last_name: Option<String>,
    /// Language tag.
    pub language_code: Option<String>,
}

/// A parsed bot command.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Command {
    /// `/start [code]`; `malformed` when an argument is present but not a valid code token.
    Start {
        /// The code token.
        code: Option<String>,
        /// An argument was present but invalid.
        malformed: bool,
    },
    /// `/code [code]`.
    Code {
        /// The code token.
        code: Option<String>,
        /// An argument was present but invalid.
        malformed: bool,
    },
    /// `/help`.
    Help,
    /// `/help <topic>`: one command explained (`topic` is a lowercase ASCII word, validated by the caller).
    HelpTopic(String),
    /// `/menu`.
    Menu,
    /// `/me`.
    Me,
    /// `/ping`.
    Ping,
    /// `/notify`.
    Notify,
    /// `/connections`.
    Connections,
    /// `/recent`.
    Recent,
    /// `/usage`.
    Usage,
    /// `/health`.
    Health,
    /// `/accounts`.
    Accounts,
    /// `/status`.
    Status,
    /// `/workspace`.
    Workspace,
    /// `/agents` or `/tasks`.
    Agents,
    /// `/operations`.
    Operations,
    /// `/logs`.
    Logs,
    /// `/permissions`.
    Permissions,
    /// `/browser`.
    Browser,
    /// `/providers`.
    Providers,
    /// `/approvals`.
    Approvals,
    /// `/stop`.
    Stop,
    /// `/execute`.
    Execute,
    /// `/settings`.
    Settings,
    /// Anything else (including non-command text, oversized text, other bots' commands).
    Unknown,
    /// Inline button press.
    Callback {
        /// Callback query id (needed to answer it).
        id: String,
        /// Opaque button data.
        data: String,
    },
}

/// An accepted, parsed update.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Inbound {
    /// Update id.
    pub update_id: i64,
    /// Sender.
    pub identity: Identity,
    /// Parsed command.
    pub command: Command,
    /// Id of the message (for a callback: the message holding the button).
    pub message_id: i64,
}

/// Why an update was dropped silently.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RejectReason {
    /// Update kind other than a plain message or callback query (edited, channel, inline, business...).
    UnsupportedKind,
    /// Neither a message nor a callback query could be read.
    NoPayload,
    /// Both payloads at once.
    Ambiguous,
    /// Chat is not `private`.
    NotPrivate,
    /// No `from`.
    MissingSender,
    /// Sender is a bot.
    BotSender,
    /// Sender id is not a valid user id.
    InvalidSender,
    /// `from.id` differs from `chat.id`.
    SenderChatMismatch,
    /// Sent on behalf of a chat.
    SenderChat,
    /// Sent through an inline bot.
    ViaBot,
    /// Forwarded message.
    Forwarded,
    /// No text.
    NonText,
    /// Callback without an accessible message.
    MissingMessage,
    /// Callback without usable data.
    BadCallbackData,
}

/// Outcome of [`classify`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Ingress {
    /// A private human message or button press.
    Accepted(Inbound),
    /// Dropped; never answer.
    Rejected(RejectReason),
}

fn identity(user: &User, chat: &Chat, bot_id: i64) -> Result<Identity, RejectReason> {
    if chat.chat_type != "private" {
        return Err(RejectReason::NotPrivate);
    }
    if user.is_bot || user.id == bot_id {
        return Err(RejectReason::BotSender);
    }
    if user.id <= 0 {
        return Err(RejectReason::InvalidSender);
    }
    if user.id != chat.id {
        return Err(RejectReason::SenderChatMismatch);
    }
    let clean = |s: &Option<String>, max| {
        s.as_deref()
            .map(|s| sanitize_display(s, max))
            .filter(|s| !s.is_empty())
    };
    let mut first_name = sanitize_display(&user.first_name, MAX_NAME_CHARS);
    if first_name.is_empty() {
        first_name = "Telegram user".to_owned();
    }
    Ok(Identity {
        user_id: user.id,
        chat_id: chat.id,
        username: clean(&user.username, MAX_USERNAME_CHARS),
        first_name,
        last_name: clean(&user.last_name, MAX_NAME_CHARS),
        language_code: clean(&user.language_code, MAX_LANG_CHARS),
    })
}

fn from_message(
    update_id: i64,
    msg: &Message,
    bot_id: i64,
    bot_username: &str,
) -> Result<Inbound, RejectReason> {
    if msg.chat.chat_type != "private" {
        return Err(RejectReason::NotPrivate);
    }
    let from = msg.from.as_ref().ok_or(RejectReason::MissingSender)?;
    if msg.sender_chat.is_some() {
        return Err(RejectReason::SenderChat);
    }
    if msg.via_bot.is_some() {
        return Err(RejectReason::ViaBot);
    }
    if msg.forward_origin.is_some() || msg.forward_date.is_some() {
        return Err(RejectReason::Forwarded);
    }
    let identity = identity(from, &msg.chat, bot_id)?;
    let text = msg.text.as_deref().ok_or(RejectReason::NonText)?;
    Ok(Inbound {
        update_id,
        identity,
        command: parse_command(text, bot_username),
        message_id: msg.message_id,
    })
}

fn from_callback(update_id: i64, cq: &CallbackQuery, bot_id: i64) -> Result<Inbound, RejectReason> {
    let msg = cq.message.as_ref().ok_or(RejectReason::MissingMessage)?;
    let identity = identity(&cq.from, &msg.chat, bot_id)?;
    let data = cq.data.as_deref().ok_or(RejectReason::BadCallbackData)?;
    if data.is_empty() || data.len() > MAX_CALLBACK_DATA_BYTES || cq.id.is_empty() {
        return Err(RejectReason::BadCallbackData);
    }
    Ok(Inbound {
        update_id,
        identity,
        command: Command::Callback {
            id: cq.id.clone(),
            data: data.to_owned(),
        },
        message_id: msg.message_id,
    })
}

/// Decides whether an update may reach the handler. Runs before any command parsing.
///
/// `bot_id` and `bot_username` identify this bot (`/cmd@bot_username` is only honoured for its own name).
#[must_use]
pub fn classify(update: &Update, bot_id: i64, bot_username: &str) -> Ingress {
    if !update.unknown.is_empty() {
        return Ingress::Rejected(RejectReason::UnsupportedKind);
    }
    let result = match (&update.message, &update.callback_query) {
        (Some(_), Some(_)) => Err(RejectReason::Ambiguous),
        (None, None) => Err(RejectReason::NoPayload),
        (Some(m), None) => from_message(update.update_id, m, bot_id, bot_username),
        (None, Some(c)) => from_callback(update.update_id, c, bot_id),
    };
    match result {
        Ok(inbound) => Ingress::Accepted(inbound),
        Err(reason) => Ingress::Rejected(reason),
    }
}

fn valid_code(token: &str) -> bool {
    (16..=64).contains(&token.len())
        && token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn code_args(args: &[&str]) -> (Option<String>, bool) {
    match args {
        [] => (None, false),
        [one] if valid_code(one) => (Some((*one).to_owned()), false),
        _ => (None, true),
    }
}

/// Parses message text into a [`Command`]. Strict: commands are separated by single ASCII spaces, the
/// optional `@bot` suffix must name this bot, and only a code token of `[A-Za-z0-9_-]{16,64}` is a code.
#[must_use]
pub fn parse_command(text: &str, bot_username: &str) -> Command {
    if text.chars().count() > MAX_COMMAND_TEXT_CHARS || !text.starts_with('/') {
        return Command::Unknown;
    }
    let mut parts = text.split(' ');
    let head = parts.next().unwrap_or_default();
    let args: Vec<&str> = parts.collect();
    let head = &head[1..];
    let name = match head.split_once('@') {
        Some((name, bot)) if bot.eq_ignore_ascii_case(bot_username) && !bot.is_empty() => name,
        Some(_) => return Command::Unknown,
        None => head,
    };
    match name.to_ascii_lowercase().as_str() {
        "start" => {
            let (code, malformed) = code_args(&args);
            Command::Start { code, malformed }
        }
        "code" => {
            let (code, malformed) = code_args(&args);
            Command::Code { code, malformed }
        }
        "help" | "commands" => match args.as_slice() {
            [] => Command::Help,
            [topic]
                if topic.len() <= 16
                    && topic
                        .trim_start_matches('/')
                        .bytes()
                        .all(|b| b.is_ascii_alphabetic()) =>
            {
                Command::HelpTopic(topic.trim_start_matches('/').to_ascii_lowercase())
            }
            _ => Command::Help,
        },
        "menu" => Command::Menu,
        "me" | "whoami" => Command::Me,
        "ping" => Command::Ping,
        "notify" | "notifications" | "mute" => Command::Notify,
        "connections" => Command::Connections,
        "recent" | "history" => Command::Recent,
        "usage" => Command::Usage,
        "health" => Command::Health,
        "accounts" => Command::Accounts,
        "status" => Command::Status,
        "workspace" => Command::Workspace,
        "agents" | "tasks" => Command::Agents,
        "operations" => Command::Operations,
        "logs" | "activity" => Command::Logs,
        "permissions" => Command::Permissions,
        "browser" => Command::Browser,
        "providers" => Command::Providers,
        "approvals" => Command::Approvals,
        "stop" => Command::Stop,
        "execute" => Command::Execute,
        "settings" => Command::Settings,
        _ => Command::Unknown,
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::*;

    const BOT: i64 = 999;
    const NAME: &str = "CodeMcpBot";
    const CODE: &str = "AbCdEfGhIjKlMnOpQrStUv";

    fn up(v: Value) -> Update {
        serde_json::from_value(v).unwrap()
    }

    fn msg(extra: Value) -> Value {
        let mut m = json!({
            "message_id": 1, "date": 1,
            "from": {"id": 42, "is_bot": false, "first_name": "Ann"},
            "chat": {"id": 42, "type": "private"},
            "text": "/help"
        });
        for (k, v) in extra.as_object().unwrap() {
            if v.is_null() {
                m.as_object_mut().unwrap().remove(k);
            } else {
                m[k] = v.clone();
            }
        }
        m
    }

    fn rejected(v: Value) -> RejectReason {
        match classify(&up(v), BOT, NAME) {
            Ingress::Rejected(r) => r,
            Ingress::Accepted(i) => panic!("accepted {i:?}"),
        }
    }

    #[test]
    fn accepts_plain_private_text() {
        let Ingress::Accepted(i) = classify(
            &up(json!({"update_id": 5, "message": msg(json!({}))})),
            BOT,
            NAME,
        ) else {
            panic!("rejected")
        };
        assert_eq!(i.update_id, 5);
        assert_eq!(i.identity.user_id, 42);
        assert_eq!(i.identity.first_name, "Ann");
        assert_eq!(i.command, Command::Help);
    }

    #[test]
    fn rejects_everything_but_private_human_text() {
        let m = |e: Value| json!({"update_id": 1, "message": msg(e)});
        for chat in ["group", "supergroup", "channel"] {
            assert_eq!(
                rejected(m(json!({"chat": {"id": 42, "type": chat}}))),
                RejectReason::NotPrivate
            );
        }
        assert_eq!(
            rejected(m(json!({"from": null}))),
            RejectReason::MissingSender
        );
        assert_eq!(
            rejected(m(
                json!({"from": {"id": 42, "is_bot": true, "first_name": "b"}})
            )),
            RejectReason::BotSender
        );
        assert_eq!(
            rejected(m(
                json!({"from": {"id": 43, "is_bot": false, "first_name": "b"}})
            )),
            RejectReason::SenderChatMismatch
        );
        assert_eq!(
            rejected(m(json!({
                "from": {"id": -5, "is_bot": false, "first_name": "b"},
                "chat": {"id": -5, "type": "private"}
            }))),
            RejectReason::InvalidSender
        );
        assert_eq!(
            rejected(m(json!({"sender_chat": {"id": -100, "type": "channel"}}))),
            RejectReason::SenderChat
        );
        assert_eq!(
            rejected(m(
                json!({"via_bot": {"id": 7, "is_bot": true, "first_name": "v"}})
            )),
            RejectReason::ViaBot
        );
        assert_eq!(
            rejected(m(
                json!({"forward_origin": {"type": "user"}, "forward_date": 1})
            )),
            RejectReason::Forwarded
        );
        assert_eq!(rejected(m(json!({"text": null}))), RejectReason::NonText);
    }

    #[test]
    fn rejects_other_update_kinds() {
        let m = msg(json!({}));
        for kind in [
            "edited_message",
            "channel_post",
            "edited_channel_post",
            "business_message",
            "edited_business_message",
        ] {
            assert_eq!(
                rejected(json!({"update_id": 1, kind: m.clone()})),
                RejectReason::UnsupportedKind,
                "{kind}"
            );
        }
        for kind in [
            "inline_query",
            "my_chat_member",
            "chat_member",
            "business_connection",
        ] {
            assert_eq!(
                rejected(json!({"update_id": 1, kind: {"x": 1}})),
                RejectReason::UnsupportedKind,
                "{kind}"
            );
        }
        // A valid message smuggled next to another kind is still rejected.
        assert_eq!(
            rejected(json!({"update_id": 1, "message": m, "edited_message": {"x": 1}})),
            RejectReason::UnsupportedKind
        );
        assert_eq!(rejected(json!({"update_id": 1})), RejectReason::NoPayload);
    }

    fn cb(extra: Value) -> Value {
        let mut c = json!({
            "id": "cbid", "from": {"id": 42, "is_bot": false, "first_name": "Ann"},
            "message": {"message_id": 9, "date": 1, "chat": {"id": 42, "type": "private"}},
            "data": "ok:1"
        });
        for (k, v) in extra.as_object().unwrap() {
            if v.is_null() {
                c.as_object_mut().unwrap().remove(k);
            } else {
                c[k] = v.clone();
            }
        }
        json!({"update_id": 3, "callback_query": c})
    }

    #[test]
    fn callbacks_follow_the_same_rules() {
        let Ingress::Accepted(i) = classify(&up(cb(json!({}))), BOT, NAME) else {
            panic!("rejected")
        };
        assert_eq!(
            i.command,
            Command::Callback {
                id: "cbid".into(),
                data: "ok:1".into()
            }
        );
        assert_eq!(i.message_id, 9);
        assert_eq!(
            rejected(cb(
                json!({"message": {"message_id": 1, "date": 1, "chat": {"id": -1, "type": "group"}}})
            )),
            RejectReason::NotPrivate
        );
        assert_eq!(
            rejected(cb(json!({"message": null}))),
            RejectReason::MissingMessage
        );
        assert_eq!(
            rejected(cb(
                json!({"from": {"id": 43, "is_bot": false, "first_name": "x"}})
            )),
            RejectReason::SenderChatMismatch
        );
        assert_eq!(
            rejected(cb(
                json!({"from": {"id": 42, "is_bot": true, "first_name": "x"}})
            )),
            RejectReason::BotSender
        );
        assert_eq!(
            rejected(cb(json!({"data": null}))),
            RejectReason::BadCallbackData
        );
        assert_eq!(
            rejected(cb(json!({"data": "x".repeat(65)}))),
            RejectReason::BadCallbackData
        );
    }

    #[test]
    fn identity_is_sanitized_and_bounded() {
        let v = json!({"update_id": 1, "message": msg(json!({
            "from": {"id": 42, "is_bot": false, "first_name": format!("A\u{202E}{}", "b".repeat(200)),
                     "last_name": "\u{200B}", "username": "ann_x", "language_code": "vi"}
        }))});
        let Ingress::Accepted(i) = classify(&up(v), BOT, NAME) else {
            panic!("rejected")
        };
        assert_eq!(i.identity.first_name.chars().count(), 64);
        assert!(!i.identity.first_name.contains('\u{202E}'));
        assert_eq!(i.identity.last_name, None);
        assert_eq!(i.identity.username.as_deref(), Some("ann_x"));
        assert_eq!(i.identity.language_code.as_deref(), Some("vi"));
    }

    #[test]
    fn command_table() {
        let c = |t: &str| parse_command(t, NAME);
        let ok = |code: &str| Command::Start {
            code: Some(code.into()),
            malformed: false,
        };
        assert_eq!(
            c("/start"),
            Command::Start {
                code: None,
                malformed: false
            }
        );
        assert_eq!(c(&format!("/start {CODE}")), ok(CODE));
        assert_eq!(c(&format!("/start@codemcpbot {CODE}")), ok(CODE));
        assert_eq!(c(&format!("/start@CodeMcpBot {CODE}")), ok(CODE));
        assert_eq!(
            c(&format!("/start@codemcpbot_other {CODE}")),
            Command::Unknown
        );
        assert_eq!(c("/start@"), Command::Unknown);
        assert_eq!(
            c(&format!("/code {CODE}")),
            Command::Code {
                code: Some(CODE.into()),
                malformed: false
            }
        );
        // malformed codes
        let bad = Command::Start {
            code: None,
            malformed: true,
        };
        assert_eq!(c("/start short"), bad);
        assert_eq!(c(&format!("/start  {CODE}")), bad);
        assert_eq!(c(&format!("/start {CODE} extra")), bad);
        assert_eq!(c(&format!("/start {CODE} ")), bad);
        assert_eq!(c(&format!("/start {CODE}\t")), bad);
        assert_eq!(c(&format!("/start {}", "a".repeat(65))), bad);
        assert_eq!(c("/start aaaaaaaaaaaaaaa!"), bad);
        assert_eq!(c("/start aaaaaaaaaaaaaaaé"), bad);
        assert_eq!(
            c(&format!("/start {}", "a".repeat(16))),
            ok(&"a".repeat(16))
        );
        assert_eq!(
            c(&format!("/start {}", "a".repeat(64))),
            ok(&"a".repeat(64))
        );
        assert_eq!(c(&format!("/start {}", "a".repeat(15))), bad);
        // simple commands
        for (t, want) in [
            ("/help", Command::Help),
            ("/help status", Command::HelpTopic("status".to_owned())),
            ("/help /stop", Command::HelpTopic("stop".to_owned())),
            ("/help a b", Command::Help),
            ("/help st4tus", Command::Help),
            ("/menu", Command::Menu),
            ("/me", Command::Me),
            ("/ping", Command::Ping),
            ("/notify", Command::Notify),
            ("/mute", Command::Notify),
            ("/connections", Command::Connections),
            ("/recent", Command::Recent),
            ("/usage", Command::Usage),
            ("/health", Command::Health),
            ("/accounts", Command::Accounts),
            ("/status", Command::Status),
            ("/workspace", Command::Workspace),
            ("/agents", Command::Agents),
            ("/tasks", Command::Agents),
            ("/operations", Command::Operations),
            ("/logs", Command::Logs),
            ("/activity", Command::Logs),
            ("/permissions", Command::Permissions),
            ("/browser", Command::Browser),
            ("/providers", Command::Providers),
            ("/approvals", Command::Approvals),
            ("/stop", Command::Stop),
            ("/execute", Command::Execute),
            ("/settings", Command::Settings),
            ("/HELP", Command::Help),
            ("/help@CodeMcpBot", Command::Help),
            ("/nope", Command::Unknown),
            ("/", Command::Unknown),
            ("help", Command::Unknown),
            (" /help", Command::Unknown),
            ("", Command::Unknown),
        ] {
            assert_eq!(c(t), want, "{t:?}");
        }
        // bare token is never a code
        assert_eq!(c(CODE), Command::Unknown);
        // oversize
        assert_eq!(c(&format!("/help {}", "x".repeat(300))), Command::Unknown);
        assert_eq!(
            c(&format!("/start {CODE}{}", " ".repeat(260))),
            Command::Unknown
        );
    }
}
