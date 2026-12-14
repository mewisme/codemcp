//! Replies to commands of paired accounts. Every command is checked against the registry at dispatch (and again
//! right before the one effectful action). Replies carry metadata only: no arguments, paths, file content, logs,
//! approval subjects or pairing codes.

use super::{CALLBACK_TTL_MS, StopCallback, TelegramManager, now_ms, random_token, registry};
use codemcp_telegram::api::{InlineButton, InlineKeyboardMarkup};
use codemcp_telegram::format;
use codemcp_telegram::ingress::{Command, Inbound};
use codemcp_telegram::poller::HandlerOutcome;
use codemcp_telegram::store::{Account, Store};
use serde_json::Value;
use std::sync::Arc;

const LIST_MAX: usize = 8;

fn cap_of(cmd: &Command) -> Option<&'static str> {
    Some(match cmd {
        Command::Help | Command::Start { .. } | Command::Code { .. } => "telegram.help",
        Command::Status => "monitoring.status",
        Command::Workspace => "monitoring.workspace",
        Command::Agents => "monitoring.agents",
        Command::Operations => "monitoring.operations",
        Command::Logs => "monitoring.logs",
        Command::Approvals => "approvals.list",
        Command::Stop => "operations.stop",
        Command::Execute => "tools.execute",
        Command::Settings | Command::Unknown | Command::Callback { .. } => return None,
    })
}

fn label(cmd: &Command) -> &'static str {
    match cmd {
        Command::Help | Command::Start { .. } | Command::Code { .. } => "/help",
        Command::Status => "/status",
        Command::Workspace => "/workspace",
        Command::Agents => "/agents",
        Command::Operations => "/operations",
        Command::Logs => "/logs",
        Command::Approvals => "/approvals",
        Command::Stop => "/stop",
        Command::Execute => "/execute",
        Command::Settings => "/settings",
        Command::Unknown => "unknown",
        Command::Callback { .. } => "button",
    }
}

fn clip(s: &str, n: usize) -> String {
    format::sanitize_display(s, n)
}

impl TelegramManager {
    pub(super) async fn handle_command(
        self: &Arc<Self>,
        store: &Arc<Store>,
        bot: &super::Bot,
        account: &Account,
        inbound: Inbound,
    ) -> HandlerOutcome {
        let chat = inbound.identity.chat_id;
        let lang = account
            .language_code
            .clone()
            .or_else(|| inbound.identity.language_code.clone());
        let lang = lang.as_deref();
        if let Command::Callback { id, data } = &inbound.command {
            self.on_callback(store, account, id, data).await;
            return HandlerOutcome::Done;
        }
        let name = label(&inbound.command);
        let record = |result: &str| {
            let _ = store.record_activity(now_ms(), "command", result, Some(account.user_id), name);
        };
        match &inbound.command {
            Command::Settings => {
                self.reply(chat, format::settings_hint(lang).to_owned(), None)
                    .await;
                record("ok");
                return HandlerOutcome::Done;
            }
            Command::Unknown => {
                self.reply(chat, format::unknown_command(lang).to_owned(), None)
                    .await;
                return HandlerOutcome::Done;
            }
            _ => {}
        }
        let Some(cap) = cap_of(&inbound.command) else {
            return HandlerOutcome::Done;
        };
        if !self.permitted(store, account, cap) {
            self.reply(chat, format::command_disabled(lang).to_owned(), None)
                .await;
            record("denied");
            return HandlerOutcome::Done;
        }
        let Some(hub) = self.hub.upgrade() else {
            return HandlerOutcome::Retry;
        };
        let mut markup = None;
        let text = match &inbound.command {
            Command::Help | Command::Start { .. } | Command::Code { .. } => {
                self.help_text(store, account)
            }
            Command::Status => {
                let tg = self.lock().state;
                let lease = hub.lease().ok();
                let active = lease
                    .as_ref()
                    .is_some_and(|l| l.state == codemcp_coordinator::State::Active);
                format!(
                    "CodeMCP status\nGateway: {}\nWorkspace: {}\nEditor windows: {}\nPending approvals: {}\nTelegram: {} as @{}",
                    crate::VERSION,
                    if active { "active" } else { "none active" },
                    hub.telegram_window_count(),
                    hub.ops.pending_count(),
                    tg.replace('_', " "),
                    bot.username,
                )
            }
            Command::Workspace => match hub.telegram_workspace() {
                Some((name, generation)) => {
                    format!(
                        "Active workspace: {}\nActivation: {generation}",
                        clip(&name, 80)
                    )
                }
                None => "No workspace is active.".to_owned(),
            },
            Command::Agents => agents_text(&hub),
            Command::Operations => match hub.telegram_operations().await {
                Some(v) => operations_text(&v),
                None => "No workspace is active, so there are no operations to show.".to_owned(),
            },
            Command::Approvals => approvals_text(&hub),
            Command::Stop => {
                let (t, m) = self.stop_menu(store, account, &hub, &inbound).await;
                markup = m;
                t
            }
            _ => return HandlerOutcome::Done,
        };
        self.reply(chat, text, markup.as_ref()).await;
        record("ok");
        HandlerOutcome::Done
    }

    async fn reply(&self, chat: i64, text: String, markup: Option<&InlineKeyboardMarkup>) {
        let _ = self.send_text(chat, &text, markup).await;
    }

    fn help_text(&self, store: &Store, account: &Account) -> String {
        let mut out = String::from("CodeMCP bot. Commands you can use:\n");
        for c in registry::CAPABILITIES {
            if let Some(cmd) = c.command
                && self.permitted(store, account, c.id)
            {
                out.push_str(cmd);
                out.push('\n');
            }
        }
        out.push_str("\nSettings, roles and notifications are managed in VS Code.");
        out
    }

    /// `/stop [id]`: lists what can be stopped, each behind a single-use button bound to this user, chat and
    /// operation. Nothing is stopped by the command itself.
    async fn stop_menu(
        &self,
        _store: &Store,
        account: &Account,
        hub: &Arc<crate::hub::Hub>,
        inbound: &Inbound,
    ) -> (String, Option<InlineKeyboardMarkup>) {
        let Some(ops) = hub.telegram_operations().await else {
            return ("No workspace is active.".to_owned(), None);
        };
        let stoppable: Vec<&Value> = ops
            .items
            .iter()
            .filter(|v| v["cancellable"] == true || v["terminable"] == true)
            .take(LIST_MAX)
            .collect();
        if stoppable.is_empty() {
            return ("Nothing that can be stopped is running.".to_owned(), None);
        }
        let now = now_ms();
        let mut rows = Vec::new();
        let mut text = String::from("Tap a button to stop that operation:\n");
        {
            let mut g = self.lock();
            g.callbacks.retain(|_, c| c.expires_ms > now);
            if g.callbacks.len() > 256 {
                g.callbacks.clear();
            }
            for v in stoppable {
                let token = random_token(12);
                if token.is_empty() {
                    continue;
                }
                let op = v["id"].as_str().unwrap_or_default().to_owned();
                let kind = clip(v["kind"].as_str().unwrap_or("operation"), 16);
                let summary = clip(v["summary"].as_str().unwrap_or(""), 60);
                text.push_str(&format!("- {kind}: {summary}\n"));
                g.callbacks.insert(
                    token.clone(),
                    StopCallback {
                        user_id: account.user_id,
                        chat_id: inbound.identity.chat_id,
                        operation: op,
                        expires_ms: now + CALLBACK_TTL_MS,
                    },
                );
                rows.push(vec![InlineButton {
                    text: format!("Stop {kind}"),
                    callback_data: format!("stop:{token}"),
                }]);
            }
        }
        (
            text,
            Some(InlineKeyboardMarkup {
                inline_keyboard: rows,
            }),
        )
    }

    async fn on_callback(
        self: &Arc<Self>,
        store: &Arc<Store>,
        account: &Account,
        callback_id: &str,
        data: &str,
    ) {
        let client = self.lock().client.clone();
        let answer = |text: &'static str| {
            let client = client.clone();
            let id = callback_id.to_owned();
            async move {
                if let Some(c) = client {
                    let _ = c.answer_callback_query(&id, Some(text)).await;
                }
            }
        };
        let Some(token) = data.strip_prefix("stop:") else {
            answer("Unknown button.").await;
            return;
        };
        let now = now_ms();
        let cb = self.lock().callbacks.remove(token);
        let valid = cb.filter(|c| {
            c.user_id == account.user_id && c.chat_id == account.chat_id && c.expires_ms > now
        });
        let Some(cb) = valid else {
            answer("This button expired.").await;
            return;
        };
        // The permission is read again now: a revoked or restricted account cannot finish a queued action.
        if !self.permitted(store, account, "operations.stop") {
            let _ = store.record_activity(now, "command", "denied", Some(account.user_id), "stop");
            answer("Not allowed.").await;
            return;
        }
        let Some(hub) = self.hub.upgrade() else {
            answer("The gateway is shutting down.").await;
            return;
        };
        let result = hub.telegram_stop(&cb.operation).await;
        let (res, text) = match &result {
            Ok(state) => (
                "ok",
                format!("Stop requested: the operation is now {state}."),
            ),
            Err(m) => ("failed", format!("Could not stop it: {m}")),
        };
        let _ = store.record_activity(now_ms(), "command", res, Some(account.user_id), "stop");
        answer(if res == "ok" {
            "Stop requested."
        } else {
            "Could not stop it."
        })
        .await;
        let _ = self.send_text(account.chat_id, &text, None).await;
    }
}

fn agents_text(hub: &Arc<crate::hub::Hub>) -> String {
    let Some(list) = hub.telegram_agents() else {
        return "Managed agents are not available.".to_owned();
    };
    let total = list["total"].as_u64().unwrap_or(0);
    if total == 0 {
        return "No managed agents.".to_owned();
    }
    let mut out = format!("Managed agents: {total}\n");
    for a in list["agents"]
        .as_array()
        .into_iter()
        .flatten()
        .take(LIST_MAX)
    {
        out.push_str(&format!(
            "- {} {}\n",
            clip(a["id"].as_str().unwrap_or("?"), 24),
            clip(a["state"].as_str().unwrap_or("?"), 24)
        ));
    }
    out
}

fn operations_text(v: &crate::operations::TelegramOps) -> String {
    let c = &v.counts;
    let mut out = format!(
        "Workspace: {}\nRunning: {}  Blocking: {}  Unknown: {}\n",
        clip(&v.workspace, 60),
        c["running"],
        c["blocking"],
        c["unknown"]
    );
    for i in v.items.iter().take(LIST_MAX) {
        out.push_str(&format!(
            "- {} {}: {}\n",
            clip(i["kind"].as_str().unwrap_or("?"), 16),
            clip(i["state"].as_str().unwrap_or("?"), 20),
            clip(i["summary"].as_str().unwrap_or(""), 60),
        ));
    }
    out
}

fn approvals_text(hub: &Arc<crate::hub::Hub>) -> String {
    let p = hub.ops.pending_json();
    let list = p["pending"].as_array().cloned().unwrap_or_default();
    if list.is_empty() {
        return "No approvals are waiting.".to_owned();
    }
    let now = u64::try_from(now_ms()).unwrap_or(0);
    let mut out = format!("Approvals waiting in VS Code: {}\n", list.len());
    for a in list.iter().take(LIST_MAX) {
        let left = a["expiresAt"].as_u64().unwrap_or(0).saturating_sub(now) / 1000;
        out.push_str(&format!(
            "- {} via {} (expires in {left}s)\n",
            clip(a["tool"].as_str().unwrap_or("?"), 40),
            clip(a["ingress"].as_str().unwrap_or("?"), 20),
        ));
    }
    out.push_str("Decide them in VS Code; Telegram cannot approve.");
    out
}
