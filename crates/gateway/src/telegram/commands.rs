//! Replies to commands and buttons of paired accounts. Every command is checked against the registry when it
//! arrives and every button again when it is pressed (and once more right before the one effectful action), so a
//! change made a moment ago applies to messages that are already on screen. Replies carry metadata only: no
//! arguments, paths, file content or pairing codes. The exceptions are the owner-only opt-in screens that show masked
//! call payloads and the approval prompts of `approvals`.

use super::lanes::Job;
use super::ui::screens::{self, Ctx};
use super::ui::{self, L, Screen};
use super::{Act, Bot, Target, TelegramManager, now_ms, registry};
use codemcp_telegram::format;
use codemcp_telegram::ingress::{Command, Inbound};
use codemcp_telegram::store::{Account, Store};
use std::sync::Arc;

fn label(cmd: &Command) -> &'static str {
    match cmd {
        Command::Start { .. } | Command::Code { .. } | Command::Menu => "/menu",
        Command::Help | Command::HelpTopic(_) => "/help",
        Command::Status => "/status",
        Command::Workspace => "/workspace",
        Command::Subagents => "/subagents",
        Command::Operations => "/operations",
        Command::Logs => "/logs",
        Command::Permissions => "/permissions",
        Command::Browser => "/browser",
        Command::Approvals => "/approvals",
        Command::Stop => "/stop",
        Command::Execute => "/execute",
        Command::Settings => "/settings",
        Command::Me => "/me",
        Command::Ping => "/ping",
        Command::Notify => "/notify",
        Command::Connections => "/connections",
        Command::Recent => "/recent",
        Command::Usage => "/usage",
        Command::Health => "/health",
        Command::Accounts => "/accounts",
        Command::Unknown => "unknown",
        Command::Callback { .. } => "button",
    }
}

/// What a command opens: a screen, or one of the two special replies.
enum Target3 {
    Screen(Screen),
    Ping,
    /// A capability that no build supports (`/execute`).
    Unsupported,
    Hint,
    Nothing,
}

fn target_of(cmd: &Command) -> Target3 {
    Target3::Screen(match cmd {
        Command::Start { .. } | Command::Code { .. } | Command::Menu => Screen::Home,
        Command::Help => Screen::Help(None),
        Command::HelpTopic(t) => Screen::Help(Some(t.clone())),
        Command::Status => Screen::Status,
        Command::Workspace => Screen::Workspace,
        Command::Subagents => Screen::Runs(0),
        Command::Operations => Screen::Operations,
        Command::Approvals => Screen::Approvals,
        Command::Logs => Screen::Activity(None),
        Command::Permissions => Screen::Permissions,
        Command::Browser => Screen::Browser,
        Command::Stop => Screen::Stop,
        Command::Me => Screen::Me,
        Command::Notify => Screen::Notify,
        Command::Connections => Screen::Connections,
        Command::Recent => Screen::Recent,
        Command::Usage => Screen::Usage,
        Command::Health => Screen::Health,
        Command::Accounts => Screen::Accounts,
        Command::Ping => return Target3::Ping,
        Command::Execute => return Target3::Unsupported,
        Command::Settings => return Target3::Hint,
        Command::Unknown | Command::Callback { .. } => return Target3::Nothing,
    })
}

impl TelegramManager {
    /// The language for one person: the configured one, else what Telegram reports.
    fn l_for(&self, account: &Account, inbound: &Inbound) -> L {
        let lang = self.lang(
            account
                .language_code
                .as_deref()
                .or(inbound.identity.language_code.as_deref()),
        );
        L {
            vi: format::is_vi(lang.as_deref()),
        }
    }

    /// Takes a command or press of a paired account from the poll loop. An approval is decided and a single-use
    /// button used up right here; the rest is queued behind what the account asked for before.
    pub(super) fn dispatch(
        self: &Arc<Self>,
        store: &Store,
        bot: Bot,
        account: Account,
        inbound: Inbound,
    ) {
        let l = self.l_for(&account, &inbound);
        let mut act = None;
        if let Command::Callback { id, data } = &inbound.command {
            if let Some(rest) = data.strip_prefix("d:") {
                let hub = self.hub.upgrade();
                let ctx = hub
                    .as_ref()
                    .and_then(|hub| Ctx::new(self, store, hub, &account, &bot, l));
                match ctx {
                    Some(ctx) => self.on_approval(&ctx, rest, id, inbound.message_id),
                    None => self.answer_later(id, l.m("prompt.not_allowed"), true),
                }
                return;
            }
            if let Some(rest) = data.strip_prefix("x:") {
                act = self.take_action(&account, rest);
            }
        }
        let callback = match &inbound.command {
            Command::Callback { id, .. } => Some(id.clone()),
            _ => None,
        };
        let chat = account.chat_id;
        let queued = self.enqueue_job(Job {
            bot,
            account,
            inbound,
            act,
        });
        if !queued {
            let text = l.m("manager.slow_down_a_little_too_many");
            match callback {
                Some(id) => self.answer_later(&id, text, false),
                None => self.reply_later(chat, text.to_owned()),
            }
        }
    }

    /// Answers a button press without waiting for Telegram.
    pub(super) fn answer_later(self: &Arc<Self>, id: &str, text: &'static str, alert: bool) {
        let me = Arc::clone(self);
        let id = id.to_owned();
        tokio::spawn(async move { me.answer_callback(&id, Some(text), alert).await });
    }

    /// Uses up a single-use button and returns what it stood for, when it is this account's and still valid.
    /// `rest` is `<token>:<screen that carried the button>`.
    fn take_action(&self, account: &Account, rest: &str) -> Option<Act> {
        let token = rest.split_once(':').map_or(rest, |(token, _)| token);
        let now = now_ms();
        self.lock()
            .callbacks
            .remove(token)
            .filter(|c| {
                c.user_id == account.user_id && c.chat_id == account.chat_id && c.expires_ms > now
            })
            .map(|c| c.action)
    }

    pub(super) async fn handle_command(self: &Arc<Self>, job: Job) {
        let Job {
            bot,
            account,
            inbound,
            act,
        } = job;
        let (bot, account) = (&bot, &account);
        let Some(store) = self.store.as_ref() else {
            return;
        };
        let chat = inbound.identity.chat_id;
        let l = self.l_for(account, &inbound);
        if let Command::Callback { id, data } = &inbound.command {
            self.on_callback(store, bot, account, l, id, data, act, inbound.message_id)
                .await;
            return;
        }
        let Some(hub) = self.hub.upgrade() else {
            return;
        };
        let name = label(&inbound.command);
        let record = |result: &str| {
            let _ = store.record_activity(now_ms(), "command", result, Some(account.user_id), name);
        };
        let Some(ctx) = Ctx::new(self, store, &hub, account, bot, l) else {
            return;
        };
        let view = match target_of(&inbound.command) {
            Target3::Nothing => ui::screens::not_understood(l),
            Target3::Hint => {
                let mut v = ui::View::new(format::html_escape(super::i18n::get(
                    l.vi,
                    "pairing.settings_hint",
                )));
                v.rows
                    .push(vec![codemcp_telegram::api::InlineButton::callback(
                        l.m("chat.menu"),
                        Screen::Home.go(),
                    )]);
                record("ok");
                v
            }
            Target3::Unsupported => {
                record("denied");
                screens::denied(l)
            }
            Target3::Ping => {
                if ctx.can("telegram.ping") {
                    record("ok");
                    let api_ms = self.api_latency_ms().await;
                    screens::pong(&ctx, api_ms)
                } else {
                    record("denied");
                    screens::denied(l)
                }
            }
            Target3::Screen(screen) => {
                // `/help <topic>` needs the help capability only; the page itself says whether the topic is allowed.
                if ctx.can(screen.capability()) {
                    record("ok");
                    screens::render(&ctx, &screen).await
                } else {
                    record("denied");
                    screens::denied(l)
                }
            }
        };
        let _ = self.send_view(chat, &view).await;
    }

    /// The first message after pairing: a welcome and the home screen.
    pub(super) async fn send_welcome(self: &Arc<Self>, account: &Account) {
        let Some(store) = self.store.clone() else {
            return;
        };
        let (Some(hub), Some(bot)) = (self.hub.upgrade(), self.lock().bot.clone()) else {
            return;
        };
        let lang = self.lang(account.language_code.as_deref());
        let l = L {
            vi: format::is_vi(lang.as_deref()),
        };
        let Some(ctx) = Ctx::new(self, &store, &hub, account, &bot, l) else {
            return;
        };
        let mut home = screens::render(&ctx, &Screen::Home).await;
        home.html = format!(
            "{}\n\n{}",
            screens::welcome(l, &account.first_name),
            home.html
        );
        let _ = self.send_view(account.chat_id, &home).await;
    }

    #[allow(clippy::too_many_arguments)]
    async fn on_callback(
        self: &Arc<Self>,
        store: &Arc<Store>,
        bot: &Bot,
        account: &Account,
        l: L,
        callback_id: &str,
        data: &str,
        act: Option<Act>,
        message_id: i64,
    ) {
        let chat = account.chat_id;
        let toast = |text: &'static str| async move {
            self.answer_callback(callback_id, Some(text), false).await;
        };
        let alert = |text: &'static str| async move {
            self.answer_callback(callback_id, Some(text), true).await;
        };
        let Some(hub) = self.hub.upgrade() else {
            alert(l.m("chat.the_gateway_is_shutting_down")).await;
            return;
        };
        let Some(ctx) = Ctx::new(self, store, &hub, account, bot, l) else {
            alert(l.m("prompt.not_allowed")).await;
            return;
        };
        let denied_text = l.m("chat.not_enabled_for_you_the_owner");
        let Some((mode, rest)) = data.split_once(':') else {
            toast(l.m("prompt.unknown_button")).await;
            return;
        };
        match mode {
            "l" => {
                let Some(screen) = Screen::decode(rest).filter(screens::live_capable) else {
                    toast(l.m("prompt.unknown_button")).await;
                    return;
                };
                if !ctx.can(screen.capability()) {
                    alert(denied_text).await;
                    return;
                }
                self.start_live(store, bot, account, l, screen, message_id);
                toast(l.m("chat.live_for_3_minutes")).await;
            }
            "n" | "o" => {
                let Some(screen) = Screen::decode(rest) else {
                    toast(l.m("prompt.unknown_button")).await;
                    return;
                };
                if mode == "n" {
                    // Any navigation of a message ends its live refresh.
                    self.stop_live(bot.id, chat, message_id);
                }
                if !ctx.can(screen.capability()) {
                    let _ = store.record_activity(
                        now_ms(),
                        "command",
                        "denied",
                        Some(account.user_id),
                        "button",
                    );
                    alert(denied_text).await;
                    return;
                }
                let view = screens::render(&ctx, &screen).await;
                if mode == "n" {
                    let _ = self.show_view(chat, message_id, &view).await;
                } else {
                    let _ = self.send_view(chat, &view).await;
                }
                self.answer_callback(callback_id, None, false).await;
            }
            "z" | "y" => {
                if !ctx.can("telegram.notify") {
                    alert(denied_text).await;
                    return;
                }
                let now = now_ms();
                let (until, done): (Option<i64>, &'static str) = match rest {
                    "1h" => (Some(now + 3_600_000), l.m("chat.paused_for_1_hour")),
                    "8h" => (Some(now + 8 * 3_600_000), l.m("chat.paused_for_8_hours")),
                    "off" => (None, l.m("chat.notifications_are_back_on")),
                    _ => {
                        toast(l.m("prompt.unknown_button")).await;
                        return;
                    }
                };
                let mut prefs = store
                    .prefs(account.bot_id, account.user_id)
                    .ok()
                    .flatten()
                    .unwrap_or_else(registry::default_prefs);
                prefs.snoozed_until_ms = until;
                let saved = store
                    .set_prefs(account.bot_id, account.user_id, &prefs)
                    .is_ok();
                let _ = store.record_activity(
                    now,
                    "command",
                    if saved { "ok" } else { "failed" },
                    Some(account.user_id),
                    "notify",
                );
                if !saved {
                    alert(l.m("chat.could_not_save_that")).await;
                    return;
                }
                if mode == "z"
                    && let Some(c) = Ctx::new(self, store, &hub, account, bot, l)
                {
                    let view = screens::render(&c, &Screen::Notify).await;
                    let _ = self.show_view(chat, message_id, &view).await;
                }
                toast(done).await;
            }
            "x" => {
                self.on_action(&ctx, rest, act, callback_id, message_id)
                    .await;
            }
            _ => toast(l.m("prompt.unknown_button")).await,
        }
    }

    /// Ends the self-refresh of one message.
    fn stop_live(&self, bot_id: i64, chat: i64, message_id: i64) {
        self.lock().live_views.remove(&(bot_id, chat, message_id));
    }

    /// Makes one message refresh itself every few seconds for a few minutes. At most four per chat; the
    /// oldest gives way. Ends on any navigation, when the message cannot be edited, when the account loses the
    /// capability or is disabled, when another bot takes over, and when the time is up.
    fn start_live(
        self: &Arc<Self>,
        store: &Arc<Store>,
        bot: &Bot,
        account: &Account,
        l: L,
        screen: Screen,
        message_id: i64,
    ) {
        let every = std::time::Duration::from_millis(self.seams.live_ms.unwrap_or(4000));
        const TICKS: u32 = 45;
        let chat = account.chat_id;
        let key = (bot.id, chat, message_id);
        let generation = {
            let mut g = self.lock();
            g.live_gen += 1;
            let generation = g.live_gen;
            let mine: Vec<((i64, i64, i64), u64)> = g
                .live_views
                .iter()
                .filter(|(k, _)| (k.0, k.1) == (bot.id, chat))
                .map(|(k, v)| (*k, *v))
                .collect();
            if mine.len() >= 4
                && let Some((oldest, _)) = mine.iter().min_by_key(|(_, v)| *v)
            {
                g.live_views.remove(oldest);
            }
            g.live_views.insert(key, generation);
            generation
        };
        let me = Arc::clone(self);
        let (store, bot, account) = (Arc::clone(store), bot.clone(), account.clone());
        tokio::spawn(async move {
            let mine = |me: &Self| me.lock().live_views.get(&key) == Some(&generation);
            // The message belongs to the bot that sent it; for another one its id is some other message.
            let same_bot = |me: &Self| me.lock().bot.as_ref().is_some_and(|b| b.id == bot.id);
            for _ in 0..TICKS {
                let Some(hub) = me.hub.upgrade() else { return };
                let Some(mut ctx) = Ctx::new(&me, &store, &hub, &account, &bot, l) else {
                    break;
                };
                ctx.live = true;
                if !ctx.can(screen.capability()) {
                    break;
                }
                let view = screens::render(&ctx, &screen).await;
                if !mine(&me) {
                    return;
                }
                if !same_bot(&me) || me.edit_view(chat, message_id, &view).await.is_err() {
                    break;
                }
                tokio::time::sleep(every).await;
                if !mine(&me) {
                    return;
                }
            }
            // Time is up (or it cannot continue): leave the message as an ordinary screen.
            if mine(&me) {
                me.lock().live_views.remove(&key);
                if same_bot(&me)
                    && let Some(hub) = me.hub.upgrade()
                    && let Some(ctx) = Ctx::new(&me, &store, &hub, &account, &bot, l)
                    && ctx.can(screen.capability())
                {
                    let view = screens::render(&ctx, &screen).await;
                    let _ = me.edit_view(chat, message_id, &view).await;
                }
            }
        });
    }

    /// A single-use button: select (show the confirmation) or confirm (do it).
    /// `act` is what the button stood for; `None` when it was used, expired or never this account's.
    async fn on_action(
        self: &Arc<Self>,
        ctx: &Ctx<'_>,
        data: &str,
        act: Option<Act>,
        callback_id: &str,
        message_id: i64,
    ) {
        let l = ctx.l;
        let account = &ctx.account;
        let chat = account.chat_id;
        self.stop_live(ctx.bot.id, chat, message_id);
        let Some(act) = act else {
            // The screen after the token only says what to show when the token is dead.
            let screen = data
                .split_once(':')
                .and_then(|(_, code)| Screen::decode(code));
            // Never the old action: at most the screen it came from, with buttons of its own.
            let text = match screen.filter(|s| ctx.can(s.capability())) {
                Some(screen) => {
                    let view = screens::render(ctx, &screen).await;
                    let _ = self.show_view(chat, message_id, &view).await;
                    l.m("chat.button_expired_refreshed")
                }
                None => l.m("chat.this_button_expired"),
            };
            self.answer_callback(callback_id, Some(text), false).await;
            return;
        };
        let (target, confirmed) = match act {
            Act::StopSelect(t) => (t, false),
            Act::StopConfirm(t) => (t, true),
            Act::ControlSelect(c) => {
                return self
                    .on_control(ctx, c, false, callback_id, message_id)
                    .await;
            }
            Act::ControlConfirm(c) => {
                return self.on_control(ctx, c, true, callback_id, message_id).await;
            }
        };
        // The permission is read again now: a revoked or restricted account cannot finish a queued action.
        let capability = match target {
            Target::Operation(_) => "operations.stop",
            Target::Run(_) => "agents.cancel",
        };
        if !ctx.can(capability) {
            let _ = ctx.store.record_activity(
                ctx.now,
                "command",
                "denied",
                Some(account.user_id),
                "stop",
            );
            self.answer_callback(callback_id, Some(l.m("prompt.not_allowed")), true)
                .await;
            return;
        }
        if !confirmed {
            let view = screens::confirm_view(ctx, &target).await;
            let _ = self.show_view(chat, message_id, &view).await;
            self.answer_callback(callback_id, None, false).await;
            return;
        }
        let (me, hub, user) = (Arc::clone(self), Arc::clone(ctx.hub), account.user_id);
        self.start_control(l, user, callback_id, async move {
            let result = match &target {
                Target::Operation(id) => hub.telegram_stop(id).await,
                Target::Run(id) => hub.telegram_run_cancel(id),
            };
            let ok = result.is_ok();
            me.record_command(user, ok, "stop");
            let detail = match &result {
                Ok(state) => {
                    let state = screens::state_word(l, state);
                    l.f("chat.stop_state", &[("state", state.as_str())])
                }
                Err(m) if m.is_empty() => l.m("screen.that_run_no_longer_exists").to_owned(),
                Err(m) => m.clone(),
            };
            let view = screens::stopped_view(l, ok, &detail);
            let _ = me.show_view(chat, message_id, &view).await;
        });
    }

    /// Notes in the activity list how an action asked for in a chat ended.
    pub(super) fn record_command(&self, user: i64, ok: bool, what: &str) {
        if let Some(store) = &self.store {
            let _ = store.record_activity(
                now_ms(),
                "command",
                if ok { "ok" } else { "failed" },
                Some(user),
                what,
            );
        }
    }
}
