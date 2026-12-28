//! Deciding approvals from Telegram.
//!
//! The gateway asks the editor window to show an approval prompt and waits for its answer
//! ([`crate::backend`]). When an account holds `approvals.decide`, the same request is also put in front of that
//! account here, with the exact thing that would run or be written (the same `summary` lines and `preview` text
//! the editor page shows), and the first answer wins. The decision travels back through the one pipeline that
//! already exists: it becomes the answer the window would have sent, so the permission-mode re-check, the session
//! grant rules and the audit are the same.
//!
//! Fail closed:
//!
//! * `Allow` buttons exist only when the request is shown completely: a request that carries a host-side subject
//!   (an edit proposal or a commit plan), a preview that is too big to send, or text that does not fit in a few
//!   messages can only be denied here and is allowed in VS Code.
//! * A button works only for an account that was sent the request, only while the request is still pending and only
//!   while the account still holds the capability.
//! * Control and bidirectional characters in the shown text are written out as `\u{..}`, so what the person reads
//!   is what runs.

use super::ui::screens::Ctx;
use super::ui::{L, View, esc, id_fits};
use super::{TelegramManager, now_ms, registry};
use crate::governance::{Decision, escape_display};
use codemcp_telegram::api::{ApiError, Client, InlineButton};
use codemcp_telegram::format;
use codemcp_telegram::store::{Account, AccountStatus, DecisionMessage, NotifyMode};
use serde_json::Value;
use std::sync::Arc;
use tokio::sync::oneshot;

/// Escaped characters of one message; Telegram's limit is 4096, and the markup around the text needs room.
const CHUNK: usize = 3400;
/// How many messages of preview text one request may take.
const MAX_CHUNKS: usize = 6;
/// Bytes the first message may take.
const HEAD_MAX: usize = 3600;
/// The stored kind of an approval's decision message. A second kind of decision gets its own name and uses the
/// same remember, forget and restart handling.
const KIND_APPROVAL: &str = "approval";

/// What an approval request is about, as the gateway knows it.
pub(crate) struct ApprovalNotice {
    pub approval_id: String,
    pub tool: String,
    pub category: String,
    pub principal: String,
    /// The subagent run that asks, if one does.
    pub run: Option<String>,
    pub transport: String,
    pub summary: Vec<String>,
    pub preview: Option<Value>,
    /// The request names a stored object only the editor can show (an edit proposal or a commit plan).
    pub has_subject: bool,
    /// What a session grant would cover; `None` when only "allow once" is offered.
    pub session_label: Option<&'static str>,
    pub expires_ms: i64,
    /// The request is to move a connection to the active workspace, not a tool call.
    pub rebind: Option<RebindNotice>,
}

/// A connection that asks to follow the owner to the active workspace.
pub(crate) struct RebindNotice {
    pub client: String,
    pub scopes: Vec<String>,
    /// Short, path-free names.
    pub from: Option<String>,
    pub to: String,
}

impl ApprovalNotice {
    /// What the message calls the request.
    fn title(&self, l: L) -> String {
        match &self.rebind {
            Some(_) => l.m("prompt.move_connection").to_owned(),
            None => self.tool.clone(),
        }
    }
}

/// One chat a request was sent to.
pub(crate) struct Recipient {
    bot_id: i64,
    pub user_id: i64,
    pub chat_id: i64,
    /// The message holding the decision buttons, once it is sent. A press counts only on this message.
    pub message_id: Option<i64>,
    pub vi: bool,
    /// "Allow once" is on this recipient's buttons: every part of the request reached this chat and the request
    /// is shown completely. Stays `false` when any preview message failed to send.
    allow_once: bool,
    /// "Allow for the session" is on this recipient's buttons (implies `allow_once`).
    allow_session: bool,
}

/// A request that can be decided here.
pub(crate) struct PendingApproval {
    tx: Option<oneshot::Sender<Decision>>,
    pub recipients: Vec<Recipient>,
    /// After this instant (ms) no button decides anything.
    expires_ms: i64,
    tool: String,
}

/// Held by the gateway while the request is pending. The answer arrives on `rx`; dropping it takes the request
/// down from every chat it was sent to.
pub(crate) struct ApprovalOffer {
    pub rx: oneshot::Receiver<Decision>,
    mgr: Arc<TelegramManager>,
    id: String,
}

impl Drop for ApprovalOffer {
    fn drop(&mut self) {
        let Ok(rt) = tokio::runtime::Handle::try_current() else {
            self.mgr.lock().approvals.remove(&self.id);
            return;
        };
        let (mgr, id) = (Arc::clone(&self.mgr), self.id.clone());
        rt.spawn(async move { mgr.close_approval(&id).await });
    }
}

/// The text of a request: a header with the summary, then the exact preview in pieces.
struct Plan {
    head: String,
    chunks: Vec<String>,
    /// Everything that would run or be written is shown.
    complete: bool,
    /// `sha256` and size of the previewed text, so the person can tell it is the same one the editor shows.
    digest: Option<String>,
}

/// Whether a character is invisible or can reorder text, so it is written out instead of shown.
pub(in crate::telegram) fn hidden(c: char) -> bool {
    (c.is_control() && c != '\n' && c != '\t')
        || matches!(
            c,
            '\u{00AD}'
                | '\u{061C}'
                | '\u{180E}'
                | '\u{200B}'..='\u{200F}'
                | '\u{202A}'..='\u{202E}'
                | '\u{2060}'..='\u{2064}'
                | '\u{2066}'..='\u{2069}'
                | '\u{FEFF}'
        )
}

fn visible(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        if hidden(c) {
            out.push_str(&format!("\\u{{{:04X}}}", c as u32));
        } else {
            out.push(c);
        }
    }
    out
}

/// Splits `text` into pieces whose escaped form fits one message.
fn pieces(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut len = 0usize;
    for c in visible(text).chars() {
        let e = format::html_escape(c.encode_utf8(&mut [0; 4])).len();
        if len + e > CHUNK {
            out.push(std::mem::take(&mut cur));
            len = 0;
        }
        cur.push(c);
        len += e;
    }
    if !cur.is_empty() || out.is_empty() {
        out.push(cur);
    }
    out
}

/// Replaces the part of a summary line that repeats the previewed text (`shown`, written as the summary writes it) by a
/// pointer to the preview. Only an exact repetition goes; whatever else the line says stays.
fn without_repeat(l: L, line: &str, shown: &str) -> String {
    /// Characters that find the repetition, and bytes that make it worth leaving out.
    const LEAD: usize = 64;
    const MIN: usize = 200;
    let lead = shown
        .char_indices()
        .nth(LEAD)
        .map_or(shown, |(i, _)| &shown[..i]);
    let Some(at) = line.find(lead).filter(|_| shown.len() >= MIN) else {
        return line.to_owned();
    };
    let same: usize = line[at..]
        .chars()
        .zip(shown.chars())
        .take_while(|(a, b)| a == b)
        .map(|(c, _)| c.len_utf8())
        .sum();
    if same < MIN {
        return line.to_owned();
    }
    format!(
        "{}⟦{}⟧{}",
        &line[..at],
        l.m("prompt.shown_in_full_below"),
        &line[at + same..]
    )
}

fn rebind_plan(l: L, r: &RebindNotice) -> Plan {
    let mut head = format!("<b>🛡 {}</b>\n", l.m("prompt.move_connection"));
    for (label, value) in [
        ("prompt.move_client", r.client.as_str()),
        ("prompt.move_scopes", &r.scopes.join(", ")),
        ("prompt.move_from", r.from.as_deref().unwrap_or("—")),
        ("prompt.move_to", r.to.as_str()),
    ] {
        head.push_str(&format!(
            "{}: <b>{}</b>\n",
            l.m(label),
            esc(&visible(value), 120)
        ));
    }
    head.push_str(l.m("prompt.move_effect"));
    Plan {
        head,
        chunks: Vec::new(),
        complete: true,
        digest: None,
    }
}

fn plan(l: L, n: &ApprovalNotice, workspace: Option<&str>) -> Plan {
    if let Some(r) = &n.rebind {
        return rebind_plan(l, r);
    }
    let mut head = format!("<b>🛡 {}</b>\n", l.m("prompt.approval_needed"));
    head.push_str(&format!(
        "<b>{}</b> · {} · {} {}\n",
        esc(&n.tool, 60),
        esc(&n.category, 16),
        l.m("prompt.via"),
        esc(&n.transport, 24)
    ));
    if let Some(w) = workspace {
        head.push_str(&format!("📁 {}\n", esc(w, 60)));
    }
    head.push_str(&format!(
        "{} {}\n",
        l.m("prompt.caller"),
        esc(&n.principal, 60)
    ));
    if let Some(r) = &n.run {
        head.push_str(&format!(
            "🤖 {} <code>{}</code>\n",
            l.m("prompt.subagent_run"),
            esc(r, 60)
        ));
    }
    let mut complete = !n.has_subject;
    // The previewed text, when all of it is here, and its pieces.
    let text = n
        .preview
        .as_ref()
        .filter(|p| p["complete"] == true)
        .and_then(|p| p["text"].as_str());
    let parts = text.map(pieces).unwrap_or_default();
    let with_summary = |lines: &[String]| {
        let body = lines
            .iter()
            .map(|line| format::html_escape(&visible(line)))
            .collect::<Vec<_>>()
            .join("\n");
        if body.is_empty() {
            head.clone()
        } else {
            format!("{head}<pre>{body}</pre>")
        }
    };
    let mut full = with_summary(&n.summary);
    if full.len() > HEAD_MAX
        && let Some(text) = text
        && parts.len() <= MAX_CHUNKS
    {
        let shown = escape_display(text);
        let lines: Vec<String> = n
            .summary
            .iter()
            .map(|line| without_repeat(l, line, &shown))
            .collect();
        full = with_summary(&lines);
    }
    let mut head = full;
    if head.len() > HEAD_MAX {
        complete = false;
        head = format!(
            "<b>🛡 {}</b>\n<b>{}</b>\n{}",
            l.m("prompt.approval_needed"),
            esc(&n.tool, 60),
            l.m("prompt.the_details_are_too_long_to")
        );
    }
    let mut chunks = Vec::new();
    let mut digest = None;
    if let Some(p) = &n.preview {
        let kind = p["kind"].as_str().unwrap_or("text");
        let mut label = format!("<b>{}</b>", esc(kind, 12));
        for (key, label_key) in [
            ("path", "prompt_label.path"),
            ("cwd", "prompt_label.folder"),
            ("shell", "prompt_label.shell"),
            ("runtime", "prompt_label.runtime"),
        ] {
            if let Some(v) = p[key].as_str().filter(|v| !v.is_empty()) {
                label.push_str(&format!(
                    " · {}: <code>{}</code>",
                    l.m(label_key),
                    esc(v, 200)
                ));
            }
        }
        if p["overwrite"] == true {
            label.push_str(&format!(" · {}", l.m("prompt.overwrites")));
        }
        let bytes = p["bytes"].as_u64().unwrap_or(0);
        let sha = p["sha256"].as_str().unwrap_or("");
        digest = Some(format!("{bytes} B · sha256 {}", &sha[..sha.len().min(16)]));
        match text {
            Some(_) => {
                if parts.len() > MAX_CHUNKS {
                    complete = false;
                }
                for (i, part) in parts.into_iter().take(MAX_CHUNKS).enumerate() {
                    let title = if i == 0 {
                        label.clone()
                    } else {
                        format!("<i>{} {}</i>", l.m("prompt.continued"), i + 1)
                    };
                    chunks.push(format!(
                        "{title}\n<pre>{}</pre>",
                        format::html_escape(&part)
                    ));
                }
                if !complete && !n.has_subject {
                    chunks.push(format!("<i>{}</i>", l.m("prompt.the_rest_is_too_long_to")));
                }
            }
            None => {
                complete = false;
                chunks.push(format!(
                    "{label}\n<i>{}</i>",
                    l.m("prompt.this_is_too_big_to_send")
                ));
            }
        }
    }
    Plan {
        head,
        chunks,
        complete,
        digest,
    }
}

/// The decision message. `allow` is whether the Allow buttons are offered: the request is complete and every
/// message of it was delivered to this chat; otherwise only Deny is shown, with a warning.
fn decision_view(l: L, n: &ApprovalNotice, p: &Plan, allow: bool, now: i64) -> View {
    let mut html = format!("<b>🛡 {}</b>", esc(&n.title(l), 60));
    if let Some(d) = &p.digest {
        html.push_str(&format!("\n<code>{}</code>", esc(d, 80)));
    }
    let left = (n.expires_ms - now).max(0);
    html.push_str(&format!(
        "\n<i>{} {}</i>",
        l.m("prompt.expires_in"),
        super::ui::span(l, left)
    ));
    if allow {
        if let Some(label) = n.session_label {
            html.push_str(&format!(
                "\n{} “{}”",
                l.m("prompt.session_grant"),
                esc(label, 80)
            ));
        }
    } else {
        html.push_str(&format!(
            "\n⚠️ {}",
            l.m("prompt.this_request_cannot_be_shown_completely")
        ));
    }
    let mut v = View::new(html);
    let id = &n.approval_id;
    if allow {
        let mut row = vec![
            InlineButton::callback(
                l.m(if n.rebind.is_some() {
                    "prompt.move_allow"
                } else {
                    "prompt.allow_once"
                }),
                format!("d:o:{id}"),
            )
            .styled("success"),
        ];
        if n.session_label.is_some() {
            row.push(InlineButton::callback(
                l.m("prompt.allow_for_session"),
                format!("d:s:{id}"),
            ));
        }
        v.rows.push(row);
    }
    v.rows.push(vec![
        InlineButton::callback(l.m("prompt.deny"), format!("d:d:{id}")).styled("danger"),
    ]);
    v
}

fn settled_view(l: L, tool: &str, line: &str) -> View {
    let mut v = View::new(format!("<b>🛡 {}</b>\n{line}", esc(tool, 60)));
    v.rows.push(vec![InlineButton::callback(
        l.m("prompt.approvals"),
        super::ui::Screen::Approvals.go(),
    )]);
    v
}

impl TelegramManager {
    /// Accounts that may decide approvals and want to hear about them now.
    fn approval_recipients(&self) -> Vec<Account> {
        let Some(store) = self.store.get() else {
            return Vec::new();
        };
        let Some(bot_id) = self.lock().bot.as_ref().map(|b| b.id) else {
            return Vec::new();
        };
        let Ok(settings) = store.settings() else {
            return Vec::new();
        };
        if !settings.enabled || !settings.notifications_enabled {
            return Vec::new();
        }
        let (Ok(accounts), Ok(global)) = (store.accounts(bot_id), store.features()) else {
            return Vec::new();
        };
        let Some(cap) = registry::capability("approvals.decide") else {
            return Vec::new();
        };
        let default_on = registry::event("approval.pending").is_some_and(|e| e.default_on);
        let now = now_ms();
        accounts
            .into_iter()
            .filter(|a| a.status == AccountStatus::Paired && registry::effective(cap, &global, a))
            .filter(|a| {
                let prefs = store
                    .prefs(bot_id, a.user_id)
                    .ok()
                    .flatten()
                    .unwrap_or_else(registry::default_prefs);
                prefs
                    .events
                    .get("approval.pending")
                    .copied()
                    .unwrap_or(default_on)
                    && prefs.mode != NotifyMode::Muted
                    && prefs.snoozed_until_ms.is_none_or(|t| t <= now)
                    && !prefs
                        .quiet_hours
                        .as_ref()
                        .is_some_and(|q| super::events::in_quiet_hours(q, now))
            })
            .collect()
    }

    /// Puts a pending approval in front of the accounts that may decide it. `None` when nobody can.
    pub(crate) fn offer_approval(self: &Arc<Self>, n: ApprovalNotice) -> Option<ApprovalOffer> {
        if !id_fits(&n.approval_id) {
            return None;
        }
        let accounts = self.approval_recipients();
        if accounts.is_empty() {
            return None;
        }
        let (tx, rx) = oneshot::channel();
        let recipients: Vec<Recipient> = accounts
            .iter()
            .map(|a| Recipient {
                bot_id: a.bot_id,
                user_id: a.user_id,
                chat_id: a.chat_id,
                message_id: None,
                vi: format::is_vi(self.lang(a.language_code.as_deref()).as_deref()),
                allow_once: false,
                allow_session: false,
            })
            .collect();
        let workspace = self
            .hub
            .upgrade()
            .and_then(|h| h.telegram_workspace())
            .map(|w| w.0);
        self.lock().approvals.insert(
            n.approval_id.clone(),
            PendingApproval {
                tx: Some(tx),
                recipients,
                expires_ms: n.expires_ms,
                tool: n.tool.clone(),
            },
        );
        let id = n.approval_id.clone();
        let me = Arc::clone(self);
        tokio::spawn(async move { me.send_approval(n, workspace).await });
        Some(ApprovalOffer {
            rx,
            mgr: Arc::clone(self),
            id,
        })
    }

    /// Whether an approval still waits for an answer here.
    fn approval_open(&self, id: &str) -> bool {
        self.lock().approvals.contains_key(id)
    }

    /// Sends one message of a request, waiting as long as Telegram asks when it limits the rate, but not past the
    /// end of the request.
    async fn send_part(
        &self,
        n: &ApprovalNotice,
        chat_id: i64,
        view: impl Fn() -> View,
    ) -> Result<i64, ApiError> {
        loop {
            let sent = self.send_view(chat_id, &view()).await;
            let Err(ApiError::RateLimited { retry_after_secs }) = sent else {
                return sent;
            };
            let wait = std::time::Duration::from_secs(retry_after_secs);
            let left = u128::try_from(n.expires_ms - now_ms()).unwrap_or(0);
            if wait.as_millis() >= left {
                return sent;
            }
            tokio::time::sleep(wait).await;
            if !self.approval_open(&n.approval_id) {
                return sent;
            }
        }
    }

    /// Sends a request to each chat on its own, so that a chat that is limited or slow delays no other one.
    async fn send_approval(self: Arc<Self>, n: ApprovalNotice, workspace: Option<String>) {
        let targets: Vec<(i64, i64, i64, bool)> = {
            let g = self.lock();
            let Some(e) = g.approvals.get(&n.approval_id) else {
                return;
            };
            e.recipients
                .iter()
                .map(|r| (r.bot_id, r.user_id, r.chat_id, r.vi))
                .collect()
        };
        let n = Arc::new(n);
        for (bot_id, user_id, chat_id, vi) in targets {
            let (me, n, workspace) = (Arc::clone(&self), Arc::clone(&n), workspace.clone());
            tokio::spawn(async move {
                let p = plan(L { vi }, &n, workspace.as_deref());
                let sent = me.send_request(&n, &p, bot_id, user_id, chat_id, vi).await;
                // Nobody was asked in this chat: at least say that something waits, through the queue that retries.
                if sent.is_err() && me.approval_open(&n.approval_id) {
                    me.approval_notice(user_id, &n.tool, &n.transport);
                }
            });
        }
    }

    /// Puts one request into one chat. An error means the message with the buttons does not exist.
    async fn send_request(
        &self,
        n: &ApprovalNotice,
        p: &Plan,
        bot_id: i64,
        user_id: i64,
        chat_id: i64,
        vi: bool,
    ) -> Result<(), ApiError> {
        let l = L { vi };
        self.send_part(n, chat_id, || View::new(p.head.clone()))
            .await?;
        // Allow exists only for a chat that received the header and every preview message; one lost piece
        // leaves this chat with Deny alone.
        let mut shown = p.complete;
        for chunk in &p.chunks {
            if self
                .send_part(n, chat_id, || View::new(chunk.clone()))
                .await
                .is_err()
            {
                shown = false;
            }
        }
        let message_id = self
            .send_part(n, chat_id, || decision_view(l, n, p, shown, now_ms()))
            .await?;
        // Stored before the message id is published, so whoever settles the request forgets it afterwards.
        if let Some(store) = self.store.get() {
            let _ = store.remember_decision(bot_id, chat_id, message_id, KIND_APPROVAL);
        }
        let late = {
            let mut g = self.lock();
            match g.approvals.get_mut(&n.approval_id) {
                Some(e) => {
                    if let Some(r) = e
                        .recipients
                        .iter_mut()
                        .find(|r| r.user_id == user_id && r.chat_id == chat_id)
                    {
                        r.message_id = Some(message_id);
                        r.allow_once = shown;
                        r.allow_session = shown && n.session_label.is_some();
                    }
                    false
                }
                None => true,
            }
        };
        if late {
            // Decided before the buttons were on screen.
            let v = settled_view(
                l,
                &n.tool,
                &format!("<i>{}</i>", l.m("prompt.no_longer_waiting_it_was_decided")),
            );
            let _ = self.edit_view(chat_id, message_id, &v).await;
            self.forget_decision(bot_id, chat_id, message_id);
        }
        Ok(())
    }

    fn forget_decision(&self, bot_id: i64, chat_id: i64, message_id: i64) {
        if let Some(store) = self.store.get() {
            let _ = store.forget_decision(bot_id, chat_id, message_id);
        }
    }

    /// Decision messages an earlier run never settled: say so, take the buttons down and forget them. One try
    /// each; a message that cannot be edited is forgotten all the same.
    pub(super) async fn close_leftovers(
        &self,
        client: Client,
        bot_id: i64,
        leftovers: Vec<DecisionMessage>,
    ) {
        for d in leftovers {
            // Another bot's message ids mean nothing to this one.
            if d.bot_id == bot_id {
                // These are private chats: the chat id is the user id.
                let language = self
                    .store
                    .get()
                    .and_then(|s| s.account(bot_id, d.chat_id).ok().flatten())
                    .and_then(|a| a.language_code);
                let l = L {
                    vi: format::is_vi(self.lang(language.as_deref()).as_deref()),
                };
                let _ = tokio::time::timeout(
                    super::SEND_TIMEOUT,
                    client.edit_message_text(
                        d.chat_id,
                        d.message_id,
                        l.m("prompt.gateway_restarted"),
                        None,
                        None,
                    ),
                )
                .await;
            }
            self.forget_decision(d.bot_id, d.chat_id, d.message_id);
        }
    }

    /// The request is over (answered in the editor, expired or abandoned): its buttons come down everywhere.
    async fn close_approval(&self, id: &str) {
        let Some(e) = self.lock().approvals.remove(id) else {
            return;
        };
        for r in e.recipients {
            let Some(message_id) = r.message_id else {
                continue;
            };
            self.forget_decision(r.bot_id, r.chat_id, message_id);
            let l = L { vi: r.vi };
            let v = settled_view(
                l,
                &e.tool,
                &format!("<i>{}</i>", l.m("prompt.no_longer_waiting_it_was_decided")),
            );
            let _ = self.edit_view(r.chat_id, message_id, &v).await;
        }
    }

    /// A press on one of the decision buttons (`d:<o|s|d>:<approval id>`). Runs in the poll loop, so it decides at
    /// once and leaves everything that talks to Telegram to a task.
    pub(super) fn on_approval(
        self: &Arc<Self>,
        ctx: &Ctx<'_>,
        rest: &str,
        callback_id: &str,
        message_id: i64,
    ) {
        let l = ctx.l;
        let account = &ctx.account;
        let answer = |text: &'static str, alert: bool| self.answer_later(callback_id, text, alert);
        let Some((code, id)) = rest.split_once(':').filter(|(_, id)| id_fits(id)) else {
            answer(l.m("prompt.unknown_button"), false);
            return;
        };
        let decision = match code {
            "o" => Decision::AllowOnce,
            "s" => Decision::AllowSession,
            "d" => Decision::Deny,
            _ => {
                answer(l.m("prompt.unknown_button"), false);
                return;
            }
        };
        // The permission is read again now: an account that lost it cannot finish a request already on screen.
        if !ctx.can("approvals.decide") {
            let _ = ctx.store.record_activity(
                now_ms(),
                "command",
                "denied",
                Some(account.user_id),
                "approval",
            );
            answer(l.m("prompt.not_allowed"), true);
            return;
        }
        enum Taken {
            Gone,
            NotOffered,
            Won(oneshot::Sender<Decision>, Vec<Recipient>, String),
        }
        let taken = {
            let mut g = self.lock();
            // The press must come from the account and chat the request was sent to, on the very message that
            // carries its buttons, before the request expires.
            let now = now_ms();
            let allowed = g.approvals.get(id).and_then(|e| {
                if now >= e.expires_ms {
                    return None;
                }
                e.recipients
                    .iter()
                    .find(|r| {
                        r.user_id == account.user_id
                            && r.chat_id == account.chat_id
                            && r.message_id == Some(message_id)
                    })
                    .map(|r| match decision {
                        Decision::Deny => true,
                        Decision::AllowOnce => r.allow_once,
                        Decision::AllowSession => r.allow_session,
                    })
            });
            if let Some(allowed) = allowed {
                if !allowed {
                    Taken::NotOffered
                } else if let Some(mut e) = g.approvals.remove(id) {
                    match e.tx.take() {
                        Some(tx) => Taken::Won(tx, std::mem::take(&mut e.recipients), e.tool),
                        None => Taken::Gone,
                    }
                } else {
                    Taken::Gone
                }
            } else {
                Taken::Gone
            }
        };
        let (tx, recipients, tool) = match taken {
            Taken::Won(tx, r, t) => (tx, r, t),
            Taken::NotOffered => {
                answer(l.m("prompt.that_choice_is_not_offered_for"), true);
                return;
            }
            Taken::Gone => {
                answer(l.m("prompt.already_decided_or_it_expired"), true);
                let v = settled_view(
                    l,
                    "",
                    &format!("<i>{}</i>", l.m("prompt.no_longer_waiting_it_was_decided")),
                );
                self.edit_later(vec![(account.chat_id, message_id, v)]);
                return;
            }
        };
        let delivered = tx.send(decision).is_ok();
        let _ = ctx.store.record_activity(
            now_ms(),
            "command",
            if delivered { "ok" } else { "failed" },
            Some(account.user_id),
            "approval",
        );
        answer(
            if delivered {
                l.m("prompt.sent")
            } else {
                l.m("prompt.already_decided_in_vs_code")
            },
            !delivered,
        );
        let who = esc(&account.first_name, 30);
        let mut edits = Vec::new();
        for r in recipients {
            let Some(mid) = r.message_id else { continue };
            self.forget_decision(r.bot_id, r.chat_id, mid);
            let rl = L { vi: r.vi };
            let line = if !delivered {
                rl.m("prompt.no_longer_waiting_it_was_decided").to_owned()
            } else {
                let what = match decision {
                    Decision::AllowOnce => rl.m("prompt.allowed_once"),
                    Decision::AllowSession => rl.m("prompt.allowed_for_the_session"),
                    Decision::Deny => rl.m("prompt.denied"),
                };
                if r.user_id == account.user_id && r.chat_id == account.chat_id {
                    what.to_owned()
                } else {
                    format!("{what} · {who}")
                }
            };
            let v = settled_view(rl, &tool, &format!("<i>{line}</i>"));
            edits.push((r.chat_id, mid, v));
        }
        self.edit_later(edits);
    }

    /// Edits messages (chat, message, new content) without waiting for Telegram.
    fn edit_later(self: &Arc<Self>, edits: Vec<(i64, i64, View)>) {
        let me = Arc::clone(self);
        tokio::spawn(async move {
            for (chat_id, message_id, view) in edits {
                let _ = me.edit_view(chat_id, message_id, &view).await;
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn notice(summary: Vec<String>, preview: Option<Value>, subject: bool) -> ApprovalNotice {
        ApprovalNotice {
            approval_id: "apr-1-1".into(),
            tool: "run_command".into(),
            category: "execute".into(),
            principal: "client".into(),
            run: None,
            transport: "http".into(),
            summary,
            preview,
            has_subject: subject,
            session_label: Some("Allow this exact command for the session"),
            expires_ms: 0,
            rebind: None,
        }
    }

    #[test]
    fn a_move_names_both_workspaces_and_offers_no_session_grant() {
        let mut n = notice(Vec::new(), None, false);
        n.session_label = None;
        n.rebind = Some(RebindNotice {
            client: "Chat\u{202E}GPT".into(),
            scopes: vec!["read".into(), "write".into()],
            from: Some("workspace …1234".into()),
            to: "api <server>".into(),
        });
        let l = L { vi: false };
        let p = plan(l, &n, None);
        assert!(p.complete);
        assert!(p.head.contains("api &lt;server&gt;") && p.head.contains("…1234"));
        assert!(p.head.contains("read, write") && p.head.contains("\\u{202E}"));
        let v = decision_view(l, &n, &p, true, 0);
        assert_eq!(v.rows.iter().map(Vec::len).sum::<usize>(), 2);
    }

    #[test]
    fn hidden_and_bidirectional_characters_are_written_out() {
        assert_eq!(
            visible("a\u{202E}b\u{200B}c\u{7}\nd"),
            "a\\u{202E}b\\u{200B}c\\u{0007}\nd"
        );
    }

    #[test]
    fn pieces_fit_a_message_and_rebuild_the_text() {
        let text = "<&\">".repeat(2000);
        let parts = pieces(&text);
        assert!(parts.len() > 1);
        for p in &parts {
            assert!(format::html_escape(p).len() <= CHUNK);
        }
        assert_eq!(parts.concat(), text);
    }

    #[test]
    fn a_short_command_is_shown_whole_and_can_be_allowed() {
        let p = json!({"kind": "command", "bytes": 5, "sha256": "ab".repeat(32), "complete": true, "text": "ls -l", "cwd": "."});
        let plan = plan(
            L { vi: false },
            &notice(vec!["Command: ls -l".into()], Some(p), false),
            Some("repo"),
        );
        assert!(plan.complete);
        assert!(plan.chunks[0].contains("ls -l"));
    }

    struct NoReview;

    impl crate::governance::SubagentReview for NoReview {
        fn review_lines(&self, _args: &Value) -> Option<Vec<String>> {
            None
        }
    }

    /// The plan of a real call, from the summary and the preview the gateway makes of it.
    fn plan_of(tool: &str, args: &Value) -> Plan {
        let n = notice(
            crate::governance::summary(tool, args, &NoReview),
            crate::governance::approval_preview(tool, args),
            false,
        );
        plan(L { vi: false }, &n, Some("repo"))
    }

    #[test]
    fn code_that_fits_the_chat_can_be_allowed_whatever_its_length() {
        for code in [
            "x".repeat(100),
            "x".repeat(3700),
            "x".repeat(5000),
            "print(\"é\")\r\n".repeat(300),
            "ế<&\">".repeat(800),
            "ế<&\">".repeat(900),
        ] {
            let plan = plan_of("execute", &json!({"language": "py", "code": code}));
            assert!(plan.complete, "{} characters", code.chars().count());
            assert!(plan.head.len() <= HEAD_MAX);
            assert!(plan.head.contains("ARBITRARY CODE") && plan.head.contains("sha256"));
        }
        let command = "echo \"é\" && ".repeat(120);
        let args = json!({"command": command, "cwd": "sub/dir"});
        let plan = plan_of("run_command", &args);
        assert!(plan.complete);
        assert!(plan.head.contains("sub/dir"));
    }

    #[test]
    fn a_long_line_that_is_not_the_previewed_text_is_never_left_out() {
        let shown = "a".repeat(300);
        let l = L { vi: false };
        let other = format!("Directory: {}", "b".repeat(4000));
        assert_eq!(without_repeat(l, &other, &shown), other);
        let line = format!("Command: {shown} && rm -rf /");
        assert_eq!(
            without_repeat(l, &line, &shown),
            "Command: ⟦shown in full below⟧ && rm -rf /"
        );
        let p =
            json!({"kind": "command", "bytes": 300, "sha256": "", "complete": true, "text": shown});
        let n = notice(vec![format!("Command: {shown}"), other], Some(p), false);
        assert!(!plan(l, &n, None).complete);
    }

    #[test]
    fn a_request_of_a_subagent_run_names_the_run_and_an_ordinary_one_names_none() {
        for vi in [false, true] {
            let l = L { vi };
            let label = l.m("prompt.subagent_run");
            assert!(!label.is_empty() && label != "prompt.subagent_run");
            let mut n = notice(vec!["Command: ls".into()], None, false);
            let own = plan(l, &n, None).head;
            assert!(!own.contains(label) && !own.contains("sub-"), "{own}");
            n.run = Some("sub-0123<b>".into());
            let asked = plan(l, &n, None);
            assert!(
                asked
                    .head
                    .contains(&format!("{label} <code>sub-0123&lt;b&gt;</code>")),
                "{}",
                asked.head
            );
            assert!(asked.complete);
        }
    }

    #[test]
    fn a_host_side_subject_or_an_oversized_preview_can_only_be_denied() {
        let n = notice(vec!["Apply proposal".into()], None, true);
        assert!(!plan(L { vi: false }, &n, None).complete);
        let big = json!({"kind": "file", "bytes": 9, "sha256": "", "complete": false});
        assert!(!plan(L { vi: false }, &notice(vec![], Some(big), false), None).complete);
        let long = "x".repeat(CHUNK * (MAX_CHUNKS + 1));
        let p = json!({"kind": "file", "bytes": long.len(), "sha256": "", "complete": true, "text": long});
        assert!(!plan(L { vi: false }, &notice(vec![], Some(p), false), None).complete);
    }

    #[test]
    fn deny_is_always_offered_and_allow_only_for_complete_requests() {
        let n = notice(vec!["x".into()], None, true);
        let p = plan(L { vi: false }, &n, None);
        let v = decision_view(L { vi: false }, &n, &p, p.complete, 0);
        let data: Vec<String> = v
            .rows
            .iter()
            .flatten()
            .map(|b| b.callback_data.clone().unwrap_or_default())
            .collect();
        assert_eq!(data, vec!["d:d:apr-1-1".to_owned()]);
        let n = notice(vec!["x".into()], None, false);
        let p = plan(L { vi: false }, &n, None);
        let v = decision_view(L { vi: false }, &n, &p, p.complete, 0);
        assert_eq!(v.rows.iter().flatten().count(), 3);
        // A complete plan whose preview did not fully arrive is still Deny-only.
        let v = decision_view(L { vi: false }, &n, &p, false, 0);
        assert_eq!(v.rows.iter().flatten().count(), 1);
    }
}
