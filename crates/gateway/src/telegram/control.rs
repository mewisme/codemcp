//! Controls beyond stopping work: release the workspace, test or close the browser, verify or disconnect a
//! provider. Each one needs its own capability, which is read again when the button is pressed. The ones that
//! cannot be taken back (release, close, disconnect) show what will happen first and need a second tap; the
//! harmless ones (a browser test, a provider check) run on the first.

use super::ui::screens::Ctx;
use super::ui::{L, Screen, View, esc};
use super::{Act, Control, TelegramManager, now_ms};
use codemcp_telegram::api::InlineButton;

fn back(op: &Control) -> Screen {
    match op {
        Control::Release { .. } | Control::Activate { .. } => Screen::Workspace,
        Control::BrowserTest | Control::BrowserClose => Screen::Browser,
        Control::ProviderVerify(_) | Control::ProviderDisconnect(_) => Screen::Providers,
    }
}

fn name_of(op: &Control) -> &'static str {
    match op {
        Control::Release { .. } => "release",
        Control::Activate { .. } => "workspace switch",
        Control::BrowserTest => "browser test",
        Control::BrowserClose => "browser close",
        Control::ProviderVerify(_) => "provider verify",
        Control::ProviderDisconnect(_) => "provider disconnect",
    }
}

async fn provider_name(ctx: &Ctx<'_>, id: &str) -> String {
    let list = ctx.hub.telegram_accounts().await;
    list["providers"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|p| p["id"].as_str() == Some(id))
        .and_then(|p| p["name"].as_str().map(str::to_owned))
        .unwrap_or_else(|| id.to_owned())
}

async fn confirm_view(ctx: &Ctx<'_>, op: &Control) -> View {
    let l = ctx.l;
    let (title, body) = match op {
        Control::Release { stop: false } => (
            l.m("control.release_the_workspace").to_owned(),
            l.m("control.codemcp_stops_serving_the_active_workspace")
                .to_owned(),
        ),
        Control::Release { stop: true } => (
            l.m("control.stop_the_work_and_release").to_owned(),
            l.m("control.work_that_can_be_stopped_is").to_owned(),
        ),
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
        Control::ProviderDisconnect(id) => (
            format!(
                "{} {}?",
                l.m("control.disconnect"),
                esc(&provider_name(ctx, id).await, 40)
            ),
            l.m("control.the_stored_sign_in_record_is").to_owned(),
        ),
        Control::BrowserTest | Control::ProviderVerify(_) => (String::new(), String::new()),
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

fn done_view(l: L, op: &Control, result: &Result<String, String>) -> View {
    let html = match result {
        Ok(detail) => format!("<b>✅ {}</b>\n{}", l.m("control.done"), esc(detail, 160)),
        Err(m) => format!(
            "<b>⚠️ {}</b>\n{}",
            l.m("control.could_not_do_it"),
            esc(m, 200)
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
        &self,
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
            let view = confirm_view(ctx, &op).await;
            let _ = self.edit_view(chat, message_id, &view).await;
            self.answer_callback(callback_id, None, false).await;
            return;
        }
        let result: Result<String, String> = match &op {
            Control::Release { stop } => ctx
                .hub
                .telegram_release(*stop)
                .await
                .map(|()| l.m("control.the_workspace_was_released").to_owned()),
            Control::Activate { window, .. } => ctx
                .hub
                .switch_workspace(window)
                .await
                .map(|name| format!("{}: {name}", l.m("control.the_active_workspace_is_now"))),
            Control::BrowserClose => {
                ctx.hub.telegram_browser_close().await;
                Ok(l.m("control.every_browser_session_was_closed").to_owned())
            }
            Control::BrowserTest => ctx.hub.telegram_browser_test().await.map(|adapter| {
                format!("{}: {adapter}", l.m("control.the_browser_backend_answered"))
            }),
            Control::ProviderVerify(id) => ctx
                .hub
                .telegram_provider_verify(id)
                .await
                .map(|s| format!("{}: {s}", l.m("control.status"))),
            Control::ProviderDisconnect(id) => ctx
                .hub
                .telegram_provider_disconnect(id)
                .await
                .map(|s| format!("{}: {s}", l.m("control.status"))),
        };
        let ok = result.is_ok();
        let _ = ctx.store.record_activity(
            now_ms(),
            "command",
            if ok { "ok" } else { "failed" },
            Some(account.user_id),
            name_of(&op),
        );
        let view = done_view(l, &op, &result);
        let _ = self.edit_view(chat, message_id, &view).await;
        self.answer_callback(
            callback_id,
            Some(if ok {
                l.m("control.done_2")
            } else {
                l.m("control.could_not_do_it_2")
            }),
            !ok,
        )
        .await;
    }
}
