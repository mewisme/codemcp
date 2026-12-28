//! Controls beyond stopping work: release or switch the workspace, test or close the browser. Each one needs its own
//! capability, which is read again when the button is pressed. The ones that cannot be taken back (release, close)
//! show what will happen first and need a second tap; the harmless one (a browser test) runs on the first.

use super::ui::screens::Ctx;
use super::ui::{L, Screen, View, esc};
use super::{Act, Control, TelegramManager, now_ms};
use crate::operations::Refusal;
use codemcp_telegram::api::InlineButton;
use std::sync::Arc;

fn back(op: &Control) -> Screen {
    match op {
        Control::Release { .. } | Control::Activate { .. } => Screen::Workspace,
        Control::BrowserTest | Control::BrowserClose => Screen::Browser,
    }
}

fn name_of(op: &Control) -> &'static str {
    match op {
        Control::Release { .. } => "release",
        Control::Activate { .. } => "workspace switch",
        Control::BrowserTest => "browser test",
        Control::BrowserClose => "browser close",
    }
}

/// Why something was refused, in the language of the bot.
pub(super) fn refusal_text(l: L, r: &Refusal) -> String {
    let key = match r {
        Refusal::NoWorkspace => "refusal.no_workspace",
        Refusal::WorkspaceChanged => "refusal.workspace_changed",
        Refusal::HostSilent => "refusal.host_silent",
        Refusal::Running { count, names } => {
            let count = count.to_string();
            // The names go in last, so that a marker inside one stays text.
            return if names.is_empty() {
                l.f("refusal.running", &[("count", &count)])
            } else {
                l.f(
                    "refusal.running_names",
                    &[("count", &count), ("names", names)],
                )
            };
        }
        Refusal::Blocked => "refusal.blocked",
        Refusal::Transferring => "refusal.transferring",
        Refusal::AlreadyActive => "refusal.already_active",
        Refusal::WindowGone => "refusal.window_gone",
        Refusal::WindowNotReady => "refusal.window_not_ready",
        Refusal::ApprovalWaiting => "refusal.approval_waiting",
        Refusal::HandoverIncomplete => "refusal.handover_incomplete",
        Refusal::RunGone => "screen.that_run_no_longer_exists",
        Refusal::Other(m) => return m.clone(),
    };
    l.m(key).to_owned()
}

fn confirm_view(ctx: &Ctx<'_>, op: &Control) -> View {
    let l = ctx.l;
    let (title, body) = match op {
        Control::Release {
            stop,
            generation,
            name,
        } => {
            let (title, effect) = if *stop {
                (
                    l.m("control.stop_the_work_and_release"),
                    l.m("control.work_that_can_be_stopped_is"),
                )
            } else {
                (
                    l.m("control.release_the_workspace"),
                    l.m("control.codemcp_stops_serving_the_active_workspace"),
                )
            };
            (
                title.to_owned(),
                format!(
                    "📁 <b>{}</b> ({} {generation})\n\n{effect}",
                    esc(name, 60),
                    l.m("screen.activation")
                ),
            )
        }
        Control::Activate { name, .. } => {
            (l.f("control.switch_to", &[("name", &esc(name, 60))]), {
                let mut body = l.m("control.switch_effect").to_owned();
                if let Some(ms) = ctx.hub.switches.last_call_ms() {
                    let ago = now_ms() - i64::try_from(ms).unwrap_or(0);
                    body.push_str(&format!(
                        "\n\n{}: {}",
                        l.m("control.last_client_call"),
                        super::ui::span(l, ago.max(0))
                    ));
                }
                body
            })
        }
        Control::BrowserClose => (
            l.m("control.close_every_browser_session").to_owned(),
            l.m("control.open_pages_are_closed_sign_ins").to_owned(),
        ),
        Control::BrowserTest => (String::new(), String::new()),
    };
    let mut v = View::new(format!("<b>⚠️ {title}</b>\n{body}"));
    let mut row = vec![InlineButton::callback(
        l.m("control.keep_it"),
        back(op).go(),
    )];
    if let Some(data) = ctx.button_data(&back(op), Act::ControlConfirm(op.clone())) {
        row.push(InlineButton::callback(l.m("control.yes_do_it"), data).styled("danger"));
    }
    v.rows.push(row);
    v
}

fn done_view(l: L, op: &Control, result: &Result<String, Refusal>) -> View {
    let html = match result {
        Ok(detail) => format!("<b>✅ {}</b>\n{}", l.m("control.done"), esc(detail, 160)),
        Err(r) => format!(
            "<b>⚠️ {}</b>\n{}",
            l.m("control.could_not_do_it"),
            esc(&refusal_text(l, r), 200)
        ),
    };
    let mut v = View::new(html);
    v.rows.push(vec![
        InlineButton::callback(l.m("control.back"), back(op).go()),
        InlineButton::callback(l.m("chat.menu"), Screen::Home.go()),
    ]);
    v
}

impl TelegramManager {
    /// A control button: the first tap of a two-step control shows what will happen, the confirmation does it.
    pub(super) async fn on_control(
        self: &Arc<Self>,
        ctx: &Ctx<'_>,
        op: Control,
        confirmed: bool,
        callback_id: &str,
        message_id: i64,
    ) {
        let l = ctx.l;
        let account = &ctx.account;
        let chat = account.chat_id;
        let now = now_ms();
        // The permission is read again now: a revoked or restricted account cannot finish a queued action.
        if !ctx.can(op.capability()) {
            let _ = ctx.store.record_activity(
                now,
                "command",
                "denied",
                Some(account.user_id),
                name_of(&op),
            );
            self.answer_callback(callback_id, Some(l.m("prompt.not_allowed")), true)
                .await;
            return;
        }
        if !confirmed {
            let view = confirm_view(ctx, &op);
            let _ = self.show_view(chat, message_id, &view).await;
            self.answer_callback(callback_id, None, false).await;
            return;
        }
        let (me, hub, user) = (Arc::clone(self), Arc::clone(ctx.hub), account.user_id);
        self.start_control(l, user, callback_id, async move {
            let result: Result<String, Refusal> = match &op {
                Control::Release {
                    stop, generation, ..
                } => hub
                    .telegram_release(*stop, *generation)
                    .await
                    .map(|()| l.m("control.the_workspace_was_released").to_owned()),
                Control::Activate { window, .. } => hub
                    .switch_workspace(window)
                    .await
                    .map(|name| format!("{}: {name}", l.m("control.the_active_workspace_is_now"))),
                Control::BrowserClose => {
                    hub.telegram_browser_close().await;
                    Ok(l.m("control.every_browser_session_was_closed").to_owned())
                }
                Control::BrowserTest => hub.telegram_browser_test().await.map(|adapter| {
                    format!("{}: {adapter}", l.m("control.the_browser_backend_answered"))
                }),
            };
            me.record_command(user, result.is_ok(), name_of(&op));
            let view = done_view(l, &op, &result);
            let _ = me.show_view(chat, message_id, &view).await;
        });
    }
}
