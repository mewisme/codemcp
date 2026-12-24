//! The screens of the bot. Each one is a function from the live gateway state to HTML text and a keyboard.
//! Replies carry metadata only: no arguments, paths, file content or pairing codes. The call history (`more`) shows
//! payloads that were masked when they were recorded, and only to accounts that hold `monitoring.logs`.

use super::{COMMANDS, L, Screen, View, ago, capability_label, clock, command, esc, id_fits, span};
use crate::hub::Hub;
use crate::telegram::registry;
use crate::telegram::{Act, Bot, Control, Target, TelegramManager, now_ms};
use codemcp_telegram::api::InlineButton;
use codemcp_telegram::format::sanitize_display;
use codemcp_telegram::store::{Account, AccountStatus, NotifyLevel, NotifyMode, Role, Store};
use std::collections::BTreeMap;
use std::sync::Arc;

mod more;

const PAGE: usize = 6;
const LIST_MAX: usize = 8;

/// Everything a screen needs: who is asking, in which language, and what they may do.
pub(in crate::telegram) struct Ctx<'a> {
    pub mgr: &'a TelegramManager,
    pub store: &'a Store,
    pub hub: &'a Arc<Hub>,
    pub account: Account,
    pub bot: &'a Bot,
    pub l: L,
    pub now: i64,
    /// The message being rendered refreshes itself (see [`live_capable`]).
    pub live: bool,
    perm: BTreeMap<String, bool>,
}

/// Screens that can refresh themselves while the person watches.
pub(in crate::telegram) fn live_capable(screen: &Screen) -> bool {
    matches!(
        screen,
        Screen::Status
            | Screen::Workspace
            | Screen::Agents(_)
            | Screen::Operations
            | Screen::Approvals
            | Screen::Recent
    )
}

impl<'a> Ctx<'a> {
    /// Reads the account and the global switches once, so every screen of one render agrees.
    pub(in crate::telegram) fn new(
        mgr: &'a TelegramManager,
        store: &'a Store,
        hub: &'a Arc<Hub>,
        account: &Account,
        bot: &'a Bot,
        l: L,
    ) -> Option<Self> {
        let fresh = store
            .account(account.bot_id, account.user_id)
            .ok()
            .flatten()
            .filter(|a| a.status == AccountStatus::Paired)?;
        let global = store.features().ok()?;
        Some(Self {
            mgr,
            store,
            hub,
            perm: registry::effective_map(&global, &fresh),
            account: fresh,
            bot,
            l,
            now: now_ms(),
            live: false,
        })
    }

    pub(in crate::telegram) fn can(&self, capability: &str) -> bool {
        self.perm.get(capability).copied().unwrap_or(false)
    }

    /// Callback data of a single-use button shown on the screen `here`, so a press that comes too late can show
    /// that screen again.
    pub(in crate::telegram) fn button_data(&self, here: &Screen, act: Act) -> Option<String> {
        let token = self
            .mgr
            .mint(self.account.user_id, self.account.chat_id, act)?;
        let mut data = format!("x:{token}");
        let code = here.encode();
        // Telegram allows 64 bytes; a screen that does not fit is left out.
        if data.len() + 1 + code.len() <= 64 {
            data.push(':');
            data.push_str(&code);
        }
        Some(data)
    }
}

fn btn(text: impl Into<String>, data: impl Into<String>) -> InlineButton {
    InlineButton::callback(text, data)
}

/// "🔄 Refresh" and "🏠 Menu" under every screen but the home.
fn footer(v: &mut View, ctx: &Ctx<'_>, here: &Screen) {
    let l = ctx.l;
    let mut row = vec![btn(l.m("screen.refresh"), here.go())];
    if live_capable(here) {
        row.push(if ctx.live {
            // Going to the same screen without the flag ends the live view.
            btn(l.m("screen.stop_live"), here.go()).styled("danger")
        } else {
            btn(l.m("screen.live"), format!("l:{}", here.encode()))
        });
    }
    if *here != Screen::Home {
        row.push(btn(l.m("chat.menu"), Screen::Home.go()));
    }
    v.rows.push(row);
}

fn stamp(ctx: &Ctx<'_>) -> String {
    let time = format!(
        "<tg-time unix=\"{}\" format=\"T\">{}</tg-time>",
        ctx.now / 1000,
        clock(ctx.now)
    );
    format!(
        "\n<i>{}{} {}</i>",
        if ctx.live { "📡 " } else { "" },
        ctx.l.m(if ctx.live {
            "stamp.live"
        } else {
            "stamp.updated"
        }),
        // The client shows this in the person's own time zone; the text inside is what older clients show.
        time
    )
}

fn active_agent(state: &str) -> bool {
    matches!(
        state,
        "queued" | "starting" | "working" | "completion_pending" | "idle" | "fencing" | "backoff"
    )
}

fn running_agent(state: &str) -> bool {
    matches!(state, "starting" | "working" | "completion_pending")
}

fn agent_state(l: L, s: &str) -> (&'static str, &'static str) {
    match s {
        "working" => ("🟢", l.m("screen.working")),
        "starting" => ("🟢", l.m("screen.starting")),
        "completion_pending" => ("🟢", l.m("screen.finishing")),
        "queued" => ("🟡", l.m("screen.queued")),
        "idle" => ("🟡", l.m("screen.idle")),
        "backoff" => ("🟡", l.m("screen.retrying_soon")),
        "fencing" => ("🟡", l.m("screen.cleaning_up")),
        "completed" => ("✅", l.m("screen.completed")),
        "partial" => ("🟠", l.m("screen.partly_done")),
        "blocked" => ("🚫", l.m("screen.blocked")),
        "cancelled" => ("⏹", l.m("screen.cancelled")),
        "failed" => ("❌", l.m("screen.failed")),
        "interrupted" => ("⚡", l.m("screen.interrupted")),
        _ => ("❔", l.m("screen.unknown")),
    }
}

fn short_id(id: &str) -> String {
    let id = esc(id, 40);
    if id.chars().count() > 14 {
        let tail: String = id
            .chars()
            .rev()
            .take(8)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect();
        format!("…{tail}")
    } else {
        id
    }
}

fn plural_agents(l: L, n: u64) -> String {
    l.f(
        if n == 1 {
            "screen.agent_one"
        } else {
            "screen.agent_other"
        },
        &[("n", &n.to_string())],
    )
}

/// Renders one screen.
pub(in crate::telegram) async fn render(ctx: &Ctx<'_>, screen: &Screen) -> View {
    match screen {
        Screen::Home => home(ctx).await,
        Screen::Status => status(ctx).await,
        Screen::Workspace => workspace(ctx).await,
        Screen::Agents(p) => agents(ctx, *p),
        Screen::Agent(id) => agent(ctx, id),
        Screen::Operations => operations(ctx).await,
        Screen::Operation(id) => more::operation(ctx, id).await,
        Screen::Permissions => more::permissions(ctx),
        Screen::Browser => more::browser(ctx).await,
        Screen::Providers => more::providers(ctx).await,
        Screen::Activity(cursor) => more::activity(ctx, *cursor).await,
        Screen::Call(id) => more::call(ctx, id).await,
        Screen::Payload(id, kind, offset) => more::payload(ctx, id, *kind, *offset).await,
        Screen::Approvals => approvals(ctx),
        Screen::Stop => stop(ctx).await,
        Screen::Recent => recent(ctx),
        Screen::Usage => usage(ctx),
        Screen::Connections => connections(ctx).await,
        Screen::Health => health(ctx),
        Screen::Accounts => accounts(ctx),
        Screen::Me => me(ctx),
        Screen::Notify => notify(ctx),
        Screen::Help(topic) => help(ctx, topic.as_deref()),
    }
}

// ---------------------------------------------------------------------------------------------- home

struct Counts {
    workspace: Option<(String, i64)>,
    ops_running: Option<u64>,
    stoppable: usize,
    approvals: Option<usize>,
    agents_running: Option<u64>,
    agents_total: Option<u64>,
}

async fn counts(ctx: &Ctx<'_>) -> Counts {
    let mut c = Counts {
        workspace: None,
        ops_running: None,
        stoppable: 0,
        approvals: None,
        agents_running: None,
        agents_total: None,
    };
    if ctx.can("monitoring.workspace") {
        c.workspace = ctx.hub.telegram_workspace();
    }
    if ctx.can("approvals.list") {
        c.approvals = Some(ctx.hub.ops.pending_count());
    }
    if ctx.can("monitoring.operations") || ctx.can("operations.stop") {
        if let Some(ops) = ctx.hub.telegram_operations().await {
            if ctx.can("monitoring.operations") {
                c.ops_running = Some(ops.counts["running"].as_u64().unwrap_or(0));
            }
            c.stoppable = ops
                .items
                .iter()
                .filter(|v| v["cancellable"] == true || v["terminable"] == true)
                .count();
        } else if ctx.can("monitoring.operations") {
            c.ops_running = Some(0);
        }
    }
    if ctx.can("monitoring.agents")
        && let Some(list) = ctx.hub.telegram_agents()
    {
        let all = list["agents"].as_array().cloned().unwrap_or_default();
        c.agents_total = Some(list["total"].as_u64().unwrap_or(all.len() as u64));
        c.agents_running = Some(
            all.iter()
                .filter(|a| running_agent(a["state"].as_str().unwrap_or("")))
                .count() as u64,
        );
    }
    c
}

async fn home(ctx: &Ctx<'_>) -> View {
    let l = ctx.l;
    let c = counts(ctx).await;
    let mut facts = Vec::new();
    if ctx.can("monitoring.workspace") {
        facts.push(match &c.workspace {
            Some((name, _)) => format!("📁 <b>{}</b>", esc(name, 60)),
            None => format!("📁 {}", l.m("screen.no_workspace_active")),
        });
    }
    if let Some(n) = c.ops_running {
        facts.push(format!("⚙️ {n} {}", l.m("screen.running")));
    }
    if let Some(n) = c.approvals {
        facts.push(format!("🛡 {n} {}", l.m("screen.waiting")));
    }
    if let Some(n) = c.agents_running {
        facts.push(format!("🤖 {}", plural_agents(l, n)));
    }
    let mut html = format!("<b>🛰 CodeMCP</b>  <i>@{}</i>\n", esc(&ctx.bot.username, 40));
    if !facts.is_empty() {
        html.push_str(&format!("<blockquote>{}</blockquote>\n", facts.join(" · ")));
    }
    html.push_str(l.m("screen.pick_something_below_or_type_to"));
    let mut v = View::new(html);
    let mut buttons: Vec<InlineButton> = Vec::new();
    let count = |label: &str, n: Option<usize>| match n {
        Some(n) if n > 0 => format!("{label} ({n})"),
        _ => label.to_owned(),
    };
    let entries: [(Screen, &str, &str, Option<usize>); 16] = [
        (Screen::Status, "📊", "home.status", None),
        (Screen::Workspace, "📁", "home.workspace", None),
        (
            Screen::Agents(0),
            "🤖",
            "home.agents",
            c.agents_running.map(|n| n as usize),
        ),
        (
            Screen::Operations,
            "⚙️",
            "home.operations",
            c.ops_running.map(|n| n as usize),
        ),
        (Screen::Approvals, "🛡", "home.approvals", c.approvals),
        (Screen::Recent, "🕘", "home.recent", None),
        (Screen::Activity(None), "📜", "home.history", None),
        (Screen::Usage, "📈", "home.usage", None),
        (Screen::Connections, "🔌", "home.connections", None),
        (Screen::Permissions, "🔒", "home.permissions", None),
        (Screen::Browser, "🌐", "home.browser", None),
        (Screen::Providers, "🔑", "home.providers", None),
        (Screen::Health, "🩺", "home.health", None),
        (Screen::Accounts, "👥", "home.accounts", None),
        (Screen::Notify, "🔔", "home.notifications", None),
        (Screen::Me, "👤", "home.me", None),
    ];
    for (screen, icon, label, n) in entries {
        if !ctx.can(screen.capability()) {
            continue;
        }
        let label = count(l.m(label), n);
        let b = btn(format!("{icon} {label}"), screen.go());
        let hot = matches!(screen, Screen::Approvals) && n.unwrap_or(0) > 0;
        buttons.push(if hot { b.styled("primary") } else { b });
    }
    v.grid(buttons);
    let mut tail = Vec::new();
    if ctx.can("operations.stop") && c.stoppable > 0 {
        tail.push(
            btn(
                format!("⏹ {} ({})", l.m("screen.stop"), c.stoppable),
                Screen::Stop.go(),
            )
            .styled("danger"),
        );
    }
    tail.push(btn(l.m("screen.help"), Screen::Help(None).go()));
    tail.push(btn(l.m("screen.refresh"), Screen::Home.go()));
    v.rows.push(tail);
    v.html.push_str(&stamp(ctx));
    v
}

// -------------------------------------------------------------------------------------------- status

async fn status(ctx: &Ctx<'_>) -> View {
    let l = ctx.l;
    let tg = ctx.mgr.lock().state.replace('_', " ");
    let mut html = format!("<b>📊 {}</b>\n", l.m("screen.codemcp_status"));
    html.push_str(&format!(
        "<blockquote>{} v{} · Telegram {} @{}</blockquote>\n⏱ {}: {}\n",
        l.m("screen.gateway"),
        esc(crate::VERSION, 16),
        esc(&tg, 24),
        esc(&ctx.bot.username, 40),
        l.m("screen.up"),
        span(l, ctx.now - ctx.mgr.started_ms),
    ));
    let c = counts(ctx).await;
    if ctx.can("monitoring.workspace") {
        match &c.workspace {
            Some((name, generation)) => html.push_str(&format!(
                "📁 {}: <b>{}</b> ({} {generation})\n",
                l.m("ui.workspace"),
                esc(name, 60),
                l.m("screen.activation")
            )),
            None => html.push_str(&format!(
                "📁 {}: {}\n",
                l.m("ui.workspace"),
                l.m("screen.none_active")
            )),
        }
        html.push_str(&format!(
            "🖥 {}: {}\n",
            l.m("screen.editor_windows"),
            ctx.hub.telegram_window_count()
        ));
    }
    if let Some(n) = c.ops_running {
        html.push_str(&format!("⚙️ {}: {n}\n", l.m("screen.operations_running")));
    }
    if let (Some(r), Some(t)) = (c.agents_running, c.agents_total) {
        html.push_str(&format!(
            "🤖 {}: {r} {} / {t}\n",
            l.m("ui.agents"),
            l.m("screen.working")
        ));
    }
    if let Some(n) = c.approvals {
        html.push_str(&format!("🛡 {}: {n}\n", l.m("screen.approvals_waiting")));
    }
    html.push_str(&stamp(ctx));
    let mut v = View::new(html);
    let mut links = Vec::new();
    for (screen, icon, label) in [
        (Screen::Workspace, "📁", "nav.workspace"),
        (Screen::Agents(0), "🤖", "nav.agents"),
        (Screen::Operations, "⚙️", "nav.operations"),
        (Screen::Approvals, "🛡", "nav.approvals"),
    ] {
        if ctx.can(screen.capability()) {
            links.push(btn(format!("{icon} {}", l.m(label)), screen.go()));
        }
    }
    v.grid(links);
    footer(&mut v, ctx, &Screen::Status);
    v
}

// ----------------------------------------------------------------------------------------- workspace

async fn workspace(ctx: &Ctx<'_>) -> View {
    let l = ctx.l;
    let mut html = format!("<b>📁 {}</b>\n", l.m("screen.active_workspace"));
    match ctx.hub.telegram_workspace() {
        Some((name, generation)) => {
            html.push_str(&format!(
                "<blockquote><b>{}</b></blockquote>\n{}: {generation}\n🖥 {}: {}\n",
                esc(&name, 80),
                l.m("screen.activation_2"),
                l.m("screen.editor_windows"),
                ctx.hub.telegram_window_count()
            ));
            if ctx.can("monitoring.operations")
                && let Some(ops) = ctx.hub.telegram_operations().await
            {
                html.push_str(&format!(
                    "⚙️ {}: {} · {}: {}\n",
                    l.m("screen.running_2"),
                    ops.counts["running"],
                    l.m("screen.blocking"),
                    ops.counts["blocking"]
                ));
            }
        }
        None => html.push_str(l.m("screen.no_workspace_is_active_open_a")),
    }
    // Names of other open projects are shown only to an account that may switch to them.
    let mut switches = Vec::new();
    if ctx.can("workspace.activate") {
        let windows = ctx.hub.open_windows();
        if !windows.is_empty() {
            html.push_str(&format!("\n<b>🗂 {}</b>\n", l.m("screen.open_workspaces")));
        }
        for w in windows.into_iter().take(12) {
            html.push_str(&format!(
                "{} {} · {}{}\n",
                if w.active { "●" } else { "○" },
                esc(&w.label, 60),
                esc(&w.environment, 30),
                if w.ready || w.active {
                    String::new()
                } else {
                    format!(" · {}", l.m("screen.not_ready"))
                }
            ));
            if w.ready
                && !w.active
                && let Some(tok) = ctx.button_data(
                    &Screen::Workspace,
                    Act::ControlSelect(Control::Activate {
                        window: w.id,
                        name: w.label.clone(),
                    }),
                )
            {
                let short: String = w.label.chars().take(30).collect();
                switches.push(vec![btn(
                    format!("{} {short}", l.m("screen.switch_to")),
                    tok,
                )]);
            }
        }
    }
    html.push_str(&stamp(ctx));
    let mut v = View::new(html);
    v.rows.append(&mut switches);
    if ctx.can("monitoring.operations") {
        v.rows
            .push(vec![btn(l.m("screen.operations"), Screen::Operations.go())]);
    }
    if ctx.can("workspace.release") && ctx.hub.telegram_workspace().is_some() {
        let mut row = Vec::new();
        if let Some(tok) = ctx.button_data(
            &Screen::Workspace,
            Act::ControlSelect(Control::Release { stop: false }),
        ) {
            row.push(btn(l.m("screen.release"), tok).styled("danger"));
        }
        if let Some(tok) = ctx.button_data(
            &Screen::Workspace,
            Act::ControlSelect(Control::Release { stop: true }),
        ) {
            row.push(btn(l.m("screen.stop_work_and_release"), tok).styled("danger"));
        }
        v.rows.push(row);
    }
    footer(&mut v, ctx, &Screen::Workspace);
    v
}

// -------------------------------------------------------------------------------------------- agents

fn agents(ctx: &Ctx<'_>, page: u32) -> View {
    let l = ctx.l;
    let mut html = format!("<b>🤖 {}</b>", l.m("screen.managed_agents"));
    let Some(list) = ctx.hub.telegram_agents() else {
        html.push_str(&format!(
            "\n{}",
            l.m("screen.managed_agents_are_not_available_in")
        ));
        let mut v = View::new(html);
        footer(&mut v, ctx, &Screen::Agents(page));
        return v;
    };
    let all = list["agents"].as_array().cloned().unwrap_or_default();
    let total = all.len();
    if total == 0 {
        html.push_str(&format!("\n{}", l.m("screen.no_agents_yet_they_show_up")));
        let mut v = View::new(html);
        footer(&mut v, ctx, &Screen::Agents(0));
        return v;
    }
    let pages = total.div_ceil(PAGE);
    let page = (page as usize).min(pages - 1);
    html.push_str(&format!(" ({total})\n"));
    let mut buttons = Vec::new();
    for a in all.iter().skip(page * PAGE).take(PAGE) {
        let id = a["id"].as_str().unwrap_or("?");
        let (icon, label) = agent_state(l, a["state"].as_str().unwrap_or(""));
        let age = a["updatedMs"]
            .as_i64()
            .map(|t| format!(" · {}", ago(l, ctx.now - t)))
            .unwrap_or_default();
        html.push_str(&format!(
            "{icon} <code>{}</code> {label}{age}\n",
            short_id(id)
        ));
        if id_fits(id) {
            buttons.push(btn(
                format!("{icon} {}", short_id(id).replace("&amp;", "&")),
                Screen::Agent(id.to_owned()).go(),
            ));
        }
    }
    html.push_str(&stamp(ctx));
    let mut v = View::new(html);
    v.grid(buttons);
    if pages > 1 {
        let p = u32::try_from(page).unwrap_or(0);
        let mut nav = Vec::new();
        if page > 0 {
            nav.push(btn("⬅", Screen::Agents(p - 1).go()));
        }
        nav.push(btn(format!("{}/{pages}", page + 1), Screen::Agents(p).go()));
        if page + 1 < pages {
            nav.push(btn("➡", Screen::Agents(p + 1).go()));
        }
        v.rows.push(nav);
    }
    footer(
        &mut v,
        ctx,
        &Screen::Agents(u32::try_from(page).unwrap_or(0)),
    );
    v
}

fn agent(ctx: &Ctx<'_>, id: &str) -> View {
    let l = ctx.l;
    let found = ctx.hub.telegram_agents().and_then(|list| {
        list["agents"]
            .as_array()
            .and_then(|a| a.iter().find(|a| a["id"] == id).cloned())
    });
    let Some(a) = found else {
        let mut v = View::new(format!(
            "<b>🤖 {}</b>\n{}",
            l.m("screen.agent"),
            l.m("screen.that_agent_no_longer_exists_it")
        ));
        v.rows
            .push(vec![btn(l.m("screen.agents"), Screen::Agents(0).go())]);
        return v;
    };
    let state = a["state"].as_str().unwrap_or("");
    let (icon, label) = agent_state(l, state);
    let mut html = format!(
        "<b>🤖 {}</b> <code>{}</code>\n<blockquote>{icon} {label}</blockquote>\n",
        l.m("screen.agent"),
        esc(id, 44)
    );
    let mut line = |k: &str, val: String| html.push_str(&format!("{k}: {val}\n"));
    if let Some(kind) = a["kind"].as_str() {
        line(l.m("screen.kind"), esc(kind, 24));
    }
    if let Some(n) = a["attempt"].as_i64() {
        line(l.m("screen.attempt"), n.to_string());
    }
    if let Some(n) = a["turn"].as_i64() {
        line(l.m("screen.turn"), n.to_string());
    }
    if a["parentId"].is_string() {
        line(l.m("screen.sub_agent"), l.m("screen.yes").to_owned());
    }
    if let Some(t) = a["createdMs"].as_i64() {
        line(l.m("screen.started"), ago(l, ctx.now - t));
    }
    if let Some(t) = a["lastActivityMs"].as_i64().or(a["updatedMs"].as_i64()) {
        line(l.m("screen.last_activity"), ago(l, ctx.now - t));
    }
    line(
        l.m("screen.reported_a_result"),
        if a["result"].is_null() {
            l.m("screen.no")
        } else {
            l.m("screen.yes_2")
        }
        .to_owned(),
    );
    html.push_str(&format!(
        "<i>{}</i>",
        l.m("screen.task_text_and_output_stay_in")
    ));
    let mut v = View::new(html);
    if active_agent(state)
        && ctx.can("agents.cancel")
        && let Some(tok) = ctx.button_data(
            &Screen::Agent(id.to_owned()),
            Act::StopSelect(Target::Agent(id.to_owned())),
        )
    {
        v.rows.push(vec![
            btn(l.m("screen.cancel_this_agent"), tok).styled("danger"),
        ]);
    }
    let mut nav = vec![btn(l.m("screen.agents"), Screen::Agents(0).go())];
    nav.push(btn(
        l.m("screen.refresh"),
        Screen::Agent(id.to_owned()).go(),
    ));
    v.rows.push(nav);
    v
}

// --------------------------------------------------------------------------------------- operations

async fn operations(ctx: &Ctx<'_>) -> View {
    let l = ctx.l;
    let mut html = format!("<b>⚙️ {}</b>\n", l.m("screen.operations_2"));
    let mut stoppable = 0;
    let mut details = Vec::new();
    match ctx.hub.telegram_operations().await {
        None => html.push_str(l.m("screen.no_workspace_is_active_so_nothing")),
        Some(ops) => {
            let c = &ops.counts;
            html.push_str(&format!(
                "<blockquote>{} · {} {} · {} {} · {} {}</blockquote>\n",
                esc(&ops.workspace, 50),
                c["running"],
                l.m("screen.running"),
                c["blocking"],
                l.m("screen.blocking"),
                c["unknown"],
                l.m("screen.unknown"),
            ));
            if ops.items.is_empty() {
                html.push_str(l.m("screen.nothing_is_running"));
            }
            for (n, i) in ops.items.iter().take(LIST_MAX).enumerate() {
                html.push_str(&format!(
                    "{}. <b>{}</b> {} — {}\n",
                    n + 1,
                    esc(i["kind"].as_str().unwrap_or("?"), 16),
                    esc(i["state"].as_str().unwrap_or("?"), 20),
                    esc(i["summary"].as_str().unwrap_or(""), 50),
                ));
                if let Some(id) = i["id"].as_str().filter(|id| id_fits(id)) {
                    details.push(btn(
                        format!(
                            "{}. {}",
                            n + 1,
                            sanitize_display(i["kind"].as_str().unwrap_or("?"), 16)
                        ),
                        Screen::Operation(id.to_owned()).go(),
                    ));
                }
            }
            if ops.items.len() > LIST_MAX {
                html.push_str(&format!(
                    "<i>{} {}</i>\n",
                    ops.items.len() - LIST_MAX,
                    l.m("screen.more_not_shown")
                ));
            }
            stoppable = ops
                .items
                .iter()
                .filter(|v| v["cancellable"] == true || v["terminable"] == true)
                .count();
        }
    }
    html.push_str(&stamp(ctx));
    let mut v = View::new(html);
    v.grid(details);
    if ctx.can("operations.stop") && stoppable > 0 {
        v.rows.push(vec![
            btn(l.m("screen.stop_2"), Screen::Stop.go()).styled("danger"),
        ]);
    }
    footer(&mut v, ctx, &Screen::Operations);
    v
}

// --------------------------------------------------------------------------------------- approvals

fn approvals(ctx: &Ctx<'_>) -> View {
    let l = ctx.l;
    let p = ctx.hub.ops.pending_json();
    let list = p["pending"].as_array().cloned().unwrap_or_default();
    let mut html = format!("<b>🛡 {}</b>\n", l.m("ui.approvals"));
    if list.is_empty() {
        html.push_str(l.m("screen.nothing_is_waiting_for_a_decision"));
    } else {
        html.push_str(&format!(
            "<blockquote>{} {}</blockquote>\n",
            list.len(),
            l.m("screen.waiting_in_vs_code")
        ));
        for a in list.iter().take(LIST_MAX) {
            let left = a["expiresAt"].as_i64().map_or(0, |t| t - ctx.now);
            let waited = a["createdAt"]
                .as_i64()
                .map(|t| ago(l, ctx.now - t))
                .unwrap_or_default();
            html.push_str(&format!(
                "• <b>{}</b> {} {} — {waited}, {} {}\n",
                esc(a["tool"].as_str().unwrap_or("?"), 40),
                l.m("prompt.via"),
                esc(a["ingress"].as_str().unwrap_or("?"), 20),
                l.m("screen.expires_in"),
                span(l, left),
            ));
        }
        html.push_str(&format!(
            "\n<i>{}</i>",
            if ctx.can("approvals.decide") {
                l.m("screen.each_request_is_sent_here_as")
            } else {
                l.m("screen.decide_them_in_vs_code_where")
            }
        ));
    }
    html.push_str(&stamp(ctx));
    let mut v = View::new(html);
    footer(&mut v, ctx, &Screen::Approvals);
    v
}

// -------------------------------------------------------------------------------------------- stop

async fn stop(ctx: &Ctx<'_>) -> View {
    let l = ctx.l;
    let mut html = format!("<b>⏹ {}</b>\n", l.m("screen.stop_3"));
    let mut buttons = Vec::new();
    let mut lines = String::new();
    if let Some(ops) = ctx.hub.telegram_operations().await {
        for i in ops
            .items
            .iter()
            .filter(|v| v["cancellable"] == true || v["terminable"] == true)
            .take(LIST_MAX)
        {
            let Some(id) = i["id"].as_str() else { continue };
            let name = operation_name(i, 34);
            lines.push_str(&format!(
                "• <b>{}</b>\n",
                codemcp_telegram::format::html_escape(&name)
            ));
            if let Some(tok) = ctx.button_data(
                &Screen::Stop,
                Act::StopSelect(Target::Operation(id.to_owned())),
            ) {
                buttons.push(btn(format!("⏹ {name}"), tok));
            }
        }
    }
    if ctx.can("agents.cancel")
        && let Some(list) = ctx.hub.telegram_agents()
    {
        for a in list["agents"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|a| active_agent(a["state"].as_str().unwrap_or("")))
            .take(LIST_MAX)
        {
            let Some(id) = a["id"].as_str() else { continue };
            lines.push_str(&format!("• 🤖 <code>{}</code>\n", short_id(id)));
            if let Some(tok) =
                ctx.button_data(&Screen::Stop, Act::StopSelect(Target::Agent(id.to_owned())))
            {
                buttons.push(btn(
                    format!("⏹ 🤖 {}", sanitize_display(&short_id(id), 20)),
                    tok,
                ));
            }
        }
    }
    if lines.is_empty() {
        html.push_str(l.m("screen.nothing_is_running_that_can_be"));
    } else {
        html.push_str(&lines);
        html.push_str(&format!(
            "\n<i>{}</i>",
            l.m("screen.tap_one_to_review_it_nothing")
        ));
    }
    let mut v = View::new(html);
    for b in buttons {
        v.rows.push(vec![b.styled("danger")]);
    }
    footer(&mut v, ctx, &Screen::Stop);
    v
}

/// A short name for an operation row: what it runs (`run_command: ping …`), not its internal kind.
fn operation_name(op: &serde_json::Value, max: usize) -> String {
    let summary = sanitize_display(op["summary"].as_str().unwrap_or(""), max);
    if summary.is_empty() {
        sanitize_display(op["kind"].as_str().unwrap_or("operation"), max)
    } else {
        summary
    }
}

/// A person's word for the state an operation or agent reached after a stop request.
pub(in crate::telegram) fn state_word(l: L, state: &str) -> String {
    match state {
        "cancel_requested" | "terminating" | "cancelling" => l.m("screen.being_stopped").into(),
        "cancelled" | "terminated" => l.m("screen.stopped").into(),
        "completed" => l.m("screen.already_finished").into(),
        other => esc(&other.replace('_', " "), 24),
    }
}

/// The second step of stopping: what will happen, with the safe choice first.
pub(in crate::telegram) async fn confirm_view(ctx: &Ctx<'_>, target: &Target) -> View {
    let l = ctx.l;
    let (what, token_target) = match target {
        Target::Operation(id) => {
            let found = ctx.hub.telegram_operations().await.and_then(|ops| {
                ops.items
                    .into_iter()
                    .find(|i| i["id"].as_str() == Some(id.as_str()))
            });
            let what = match found {
                Some(op) => esc(&operation_name(&op, 60), 60),
                None => l.m("screen.this_operation").to_owned(),
            };
            (what, target.clone())
        }
        Target::Agent(id) => (
            format!("{} <code>{}</code>", l.m("screen.agent_2"), short_id(id)),
            target.clone(),
        ),
    };
    let html = format!(
        "<b>⚠️ {}</b>\n<blockquote>{what}</blockquote>\n{}",
        l.m("screen.stop_it"),
        l.m("screen.this_asks_it_to_stop_it")
    );
    let mut v = View::new(html);
    let mut row = vec![btn(l.m("screen.keep_running"), Screen::Stop.go())];
    if let Some(tok) = ctx.button_data(&Screen::Stop, Act::StopConfirm(token_target)) {
        row.push(btn(l.m("screen.yes_stop"), tok).styled("danger"));
    }
    v.rows.push(row);
    v
}

/// The outcome of a stop.
pub(in crate::telegram) fn stopped_view(l: L, ok: bool, detail: &str) -> View {
    let html = if ok {
        format!(
            "<b>✅ {}</b>\n{}",
            l.m("screen.stop_requested"),
            esc(detail, 120)
        )
    } else {
        format!(
            "<b>⚠️ {}</b>\n{}",
            l.m("screen.could_not_stop_it"),
            esc(detail, 160)
        )
    };
    let mut v = View::new(html);
    v.rows.push(vec![
        btn(l.m("screen.operations"), Screen::Operations.go()),
        btn(l.m("chat.menu"), Screen::Home.go()),
    ]);
    v
}

// -------------------------------------------------------------------------------------------- recent

fn recent(ctx: &Ctx<'_>) -> View {
    let l = ctx.l;
    let list = ctx.hub.audit.list(10);
    let events = list["events"].as_array().cloned().unwrap_or_default();
    let mut html = format!("<b>🕘 {}</b>\n", l.m("screen.recent_tool_calls"));
    if events.is_empty() {
        html.push_str(l.m("screen.no_tool_calls_yet_since_the"));
    }
    for e in &events {
        let outcome = e["outcome"].as_str().unwrap_or("ok");
        let icon = match outcome {
            "ok" => "✅",
            "ApprovalDenied" => "🚫",
            "Cancelled" => "⏹",
            _ => "❌",
        };
        let tail = if outcome == "ok" {
            String::new()
        } else {
            format!(" · {}", esc(outcome, 24))
        };
        let age = e["atUnixMs"]
            .as_i64()
            .map(|t| ago(l, ctx.now - t))
            .unwrap_or_default();
        html.push_str(&format!(
            "{icon} <b>{}</b> · {} ms{tail} · {age}\n",
            esc(e["tool"].as_str().unwrap_or("?"), 40),
            e["durationMs"].as_u64().unwrap_or(0),
        ));
    }
    html.push_str(&format!(
        "\n<i>{}</i>",
        l.m("screen.names_outcomes_and_timing_only_never")
    ));
    html.push_str(&stamp(ctx));
    let mut v = View::new(html);
    footer(&mut v, ctx, &Screen::Recent);
    v
}

// --------------------------------------------------------------------------------------------- usage

fn usage(ctx: &Ctx<'_>) -> View {
    let l = ctx.l;
    let list = ctx.hub.audit.list(1000);
    let events = list["events"].as_array().cloned().unwrap_or_default();
    let mut html = format!("<b>📈 {}</b>\n", l.m("screen.usage"));
    let window = |ms: i64| {
        let mut total = 0usize;
        let mut failed = 0usize;
        let mut tools: BTreeMap<String, usize> = BTreeMap::new();
        let mut kinds: BTreeMap<String, usize> = BTreeMap::new();
        for e in &events {
            let Some(t) = e["atUnixMs"].as_i64() else {
                continue;
            };
            if ctx.now - t > ms {
                continue;
            }
            total += 1;
            if e["outcome"].as_str().unwrap_or("ok") != "ok" {
                failed += 1;
            }
            *tools
                .entry(e["tool"].as_str().unwrap_or("?").to_owned())
                .or_default() += 1;
            *kinds
                .entry(e["category"].as_str().unwrap_or("?").to_owned())
                .or_default() += 1;
        }
        (total, failed, tools, kinds)
    };
    let (h_total, h_failed, _, _) = window(3_600_000);
    let (d_total, d_failed, tools, kinds) = window(86_400_000);
    html.push_str(&format!(
        "<blockquote>{}: <b>{h_total}</b> ({h_failed} {})\n{}: <b>{d_total}</b> ({d_failed} {})</blockquote>\n",
        l.m("screen.last_hour"),
        l.m("screen.failed_2"),
        l.m("screen.last_24_h"),
        l.m("screen.failed_2"),
    ));
    let mut top: Vec<(String, usize)> = tools.into_iter().collect();
    top.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    if !top.is_empty() {
        html.push_str(&format!("<b>{}</b>\n", l.m("screen.top_tools")));
        for (name, n) in top.into_iter().take(5) {
            html.push_str(&format!("• {} ×{n}\n", esc(&name, 40)));
        }
    }
    if !kinds.is_empty() {
        let line = kinds
            .iter()
            .map(|(k, n)| format!("{} {n}", esc(k, 12)))
            .collect::<Vec<_>>()
            .join(" · ");
        html.push_str(&format!("<b>{}</b>: {line}\n", l.m("screen.by_kind")));
    }
    html.push_str(&format!(
        "\n<i>{} {}</i>",
        l.m("screen.counted_over_the_latest_calls_the"),
        events.len()
    ));
    html.push_str(&stamp(ctx));
    let mut v = View::new(html);
    footer(&mut v, ctx, &Screen::Usage);
    v
}

// ---------------------------------------------------------------------------------------- connections

fn word(l: L, state: &str) -> String {
    match state {
        "connected" => l.m("screen.connected").into(),
        "connecting" => l.m("screen.connecting").into(),
        "reconnecting" => l.m("screen.reconnecting").into(),
        "stopped" => l.m("screen.stopped").into(),
        "authFailed" => l.m("screen.authentication_failed").into(),
        "not_configured" => l.m("screen.not_configured").into(),
        "starting" => l.m("screen.starting").into(),
        "ready" => l.m("screen.ready").into(),
        "error" => l.m("screen.error").into(),
        "awaiting_approval" => l.m("screen.awaiting_approval").into(),
        "unreachable" => l.m("screen.unreachable").into(),
        other => esc(&other.replace('_', " "), 24),
    }
}

async fn connections(ctx: &Ctx<'_>) -> View {
    let l = ctx.l;
    let hub = ctx.hub;
    let on_off = |on: bool| {
        if on {
            l.m("screen.on")
        } else {
            l.m("screen.off")
        }
    };
    let mut html = format!("<b>🔌 {}</b>\n", l.m("screen.connections"));
    if let Some(s) = hub.local_http_service() {
        html.push_str(&format!(
            "🌐 {}: {}\n",
            l.m("screen.local_http"),
            on_off(s.status()["enabled"] == true)
        ));
    }
    if let Some(t) = hub.tunnel_manager() {
        let s = t.status();
        let state = if s["configured"] == true {
            word(l, s["state"].as_str().unwrap_or(""))
        } else {
            word(l, "not_configured")
        };
        html.push_str(&format!("🔗 {}: {state}\n", l.m("screen.openai_tunnel")));
    }
    if let Some(c) = hub.cloudflare_manager() {
        let s = c.status().await;
        for (key, label) in [("named", "tunnel.cloudflare"), ("quick", "tunnel.quick")] {
            let slot = &s[key];
            let state = if slot["configured"] == true {
                word(l, slot["state"].as_str().unwrap_or(""))
            } else {
                word(l, "not_configured")
            };
            html.push_str(&format!("☁️ {}: {state}\n", l.m(label)));
        }
    }
    if let Some(o) = hub.oauth_manager() {
        html.push_str(&format!(
            "🔐 OAuth: {}\n",
            word(l, o.status()["state"].as_str().unwrap_or("not_configured"))
        ));
    }
    if let Some(m) = hub.managed() {
        html.push_str(&format!(
            "🤖 {}: {}\n",
            l.m("screen.managed_agents"),
            on_off(m.status()["enabled"] == true)
        ));
    }
    html.push_str(&format!(
        "\n<i>{}</i>",
        l.m("screen.states_only_no_addresses_keys_or")
    ));
    html.push_str(&stamp(ctx));
    let mut v = View::new(html);
    footer(&mut v, ctx, &Screen::Connections);
    v
}

// ------------------------------------------------------------------------------------------ health

fn health(ctx: &Ctx<'_>) -> View {
    let l = ctx.l;
    let (state, last_err, last_ok) = {
        let g = ctx.mgr.lock();
        (g.state, g.last_error, g.last_success_ms)
    };
    let mut html = format!("<b>🩺 {}</b>\n", l.m("screen.health"));
    html.push_str(&format!(
        "<blockquote>Gateway v{} · {} {}</blockquote>\n",
        esc(crate::VERSION, 16),
        l.m("screen.windows"),
        ctx.hub.telegram_window_count()
    ));
    html.push_str(&format!(
        "🤖 {}: <b>{}</b> @{}\n",
        l.m("screen.bot"),
        esc(&state.replace('_', " "), 24),
        esc(&ctx.bot.username, 40)
    ));
    if let Some(e) = last_err {
        html.push_str(&format!(
            "⚠️ {}: {}\n",
            l.m("screen.last_error"),
            esc(e, 24)
        ));
    }
    if let Some(t) = last_ok {
        html.push_str(&format!(
            "✅ {}: {}\n",
            l.m("screen.last_success"),
            ago(l, ctx.now - t)
        ));
    }
    if let Ok(o) = ctx.store.outbox_counts() {
        html.push_str(&format!(
            "📬 {}: {} · {}: {} · {}: {} · {}: {}\n",
            l.m("screen.queued"),
            o.queued,
            l.m("screen.failed_2"),
            o.failed,
            l.m("screen.unknown"),
            o.unknown,
            l.m("screen.dropped"),
            o.dropped + o.evicted
        ));
    }
    if let Ok(p) = ctx.store.pending_requests(ctx.now) {
        html.push_str(&format!(
            "🔑 {}: {}\n",
            l.m("screen.pairing_requests_waiting"),
            p.len()
        ));
    }
    let m = ctx.hub.audit.metrics();
    html.push_str(&format!(
        "🛠 {}: {} · {}: {}\n",
        l.m("screen.tool_calls_kept"),
        m["total"],
        l.m("screen.not_ok"),
        m["errors"]
    ));
    html.push_str(&stamp(ctx));
    let mut v = View::new(html);
    footer(&mut v, ctx, &Screen::Health);
    v
}

// ------------------------------------------------------------------------------------------ accounts

fn role_word(l: L, r: Role) -> &'static str {
    match r {
        Role::Owner => l.m("screen.owner"),
        Role::Operator => l.m("screen.operator"),
        Role::Viewer => l.m("screen.viewer"),
    }
}

fn accounts(ctx: &Ctx<'_>) -> View {
    let l = ctx.l;
    let list = ctx.store.accounts(ctx.bot.id).unwrap_or_default();
    let mut html = format!(
        "<b>👥 {}</b> ({})\n",
        l.m("screen.paired_accounts"),
        list.len()
    );
    for a in list.iter().take(LIST_MAX) {
        let name = esc(&a.first_name, 30);
        let user = a
            .username
            .as_deref()
            .map(|u| format!(" @{}", esc(u, 32)))
            .unwrap_or_default();
        let you = if a.user_id == ctx.account.user_id {
            l.m("screen.you")
        } else {
            ""
        };
        let off = if a.status == AccountStatus::Disabled {
            l.m("screen.disabled")
        } else {
            ""
        };
        let seen = a
            .last_seen_at_ms
            .map(|t| ago(l, ctx.now - t))
            .unwrap_or_else(|| l.m("screen.never").to_owned());
        html.push_str(&format!(
            "• <b>{name}</b>{user}{you} — {}{off}\n   <i>{} {seen}</i>\n",
            role_word(l, a.role),
            l.m("screen.last_seen")
        ));
    }
    html.push_str(&format!(
        "\n<i>{}</i>",
        l.m("screen.pairing_roles_and_permissions_are_managed")
    ));
    html.push_str(&stamp(ctx));
    let mut v = View::new(html);
    footer(&mut v, ctx, &Screen::Accounts);
    v
}

// ---------------------------------------------------------------------------------------------- me

fn me(ctx: &Ctx<'_>) -> View {
    let l = ctx.l;
    let a = &ctx.account;
    let mut html = format!(
        "<b>👤 {}</b>\n<blockquote><b>{}</b>{}\n{}: <b>{}</b>\nID: <code>{}</code></blockquote>\n",
        l.m("screen.your_account"),
        esc(&a.first_name, 30),
        a.username
            .as_deref()
            .map(|u| format!(" · @{}", esc(u, 32)))
            .unwrap_or_default(),
        l.m("screen.role"),
        role_word(l, a.role),
        a.user_id,
    );
    let mut allowed = Vec::new();
    let mut denied = Vec::new();
    for c in registry::CAPABILITIES.iter().filter(|c| c.supported) {
        let label = esc(capability_label(l, c.id), 40);
        if ctx.can(c.id) {
            allowed.push(label);
        } else {
            denied.push(label);
        }
    }
    if !allowed.is_empty() {
        html.push_str(&format!(
            "<b>✅ {}</b>\n{}\n",
            l.m("screen.you_can"),
            allowed.join(" · ")
        ));
    }
    if !denied.is_empty() {
        html.push_str(&format!(
            "<b>⛔ {}</b>\n{}\n",
            l.m("screen.not_enabled_for_you"),
            denied.join(" · ")
        ));
    }
    html.push_str(&format!(
        "\n<i>{}</i>",
        l.m("screen.the_owner_changes_this_in_vs")
    ));
    let mut v = View::new(html);
    v.rows.push(vec![InlineButton::copy(
        l.m("screen.copy_my_id"),
        a.user_id.to_string(),
    )]);
    footer(&mut v, ctx, &Screen::Me);
    v
}

// ------------------------------------------------------------------------------------------- notify

fn event_label(l: L, id: &str) -> &'static str {
    match id {
        "approval.pending" => l.m("screen.approval_waiting"),
        "operation.failed" => l.m("screen.tool_call_failed"),
        "workspace.changed" => l.m("screen.workspace_changed"),
        "gateway.connection" => l.m("screen.editor_connected_or_lost"),
        "agent.task" => l.m("screen.agent_changed_state"),
        "security.notice" => l.m("screen.security_notices"),
        _ => l.m("screen.other"),
    }
}

fn notify(ctx: &Ctx<'_>) -> View {
    let l = ctx.l;
    let a = &ctx.account;
    let prefs = ctx
        .store
        .prefs(a.bot_id, a.user_id)
        .ok()
        .flatten()
        .unwrap_or_else(registry::default_prefs);
    let global_on = ctx
        .store
        .settings()
        .map(|s| s.notifications_enabled)
        .unwrap_or(false);
    let mut html = format!("<b>🔔 {}</b>\n", l.m("screen.notifications"));
    let snoozed = prefs.snoozed_until_ms.filter(|t| *t > ctx.now);
    let headline = if !global_on {
        l.m("screen.switched_off_in_vs_code").to_owned()
    } else if prefs.mode == NotifyMode::Muted {
        l.m("screen.muted_in_vs_code_for_your").to_owned()
    } else if let Some(t) = snoozed {
        format!(
            "{} {}",
            l.m("screen.paused_resumes_in"),
            span(l, t - ctx.now)
        )
    } else {
        l.m("screen.on_2").to_owned()
    };
    html.push_str(&format!("<blockquote>{headline}</blockquote>\n"));
    let level = match prefs.level {
        NotifyLevel::Minimal => l.m("screen.minimal"),
        NotifyLevel::Standard => l.m("screen.standard"),
        NotifyLevel::Detailed => l.m("screen.detailed"),
    };
    let mode = match prefs.mode {
        NotifyMode::Immediate => l.m("screen.immediate"),
        NotifyMode::Batched => l.m("screen.batched"),
        NotifyMode::Muted => l.m("screen.muted"),
    };
    html.push_str(&format!(
        "{}: <b>{level}</b> · {}: <b>{mode}</b>\n",
        l.m("screen.detail"),
        l.m("screen.delivery")
    ));
    if let Some(q) = prefs.quiet_hours.as_ref().filter(|q| q.enabled) {
        html.push_str(&format!(
            "🌙 {}: {:02}:{:02}–{:02}:{:02} UTC\n",
            l.m("screen.quiet_hours"),
            q.start_min / 60,
            q.start_min % 60,
            q.end_min / 60,
            q.end_min % 60
        ));
    }
    html.push_str(&format!("<b>{}</b>\n", l.m("screen.you_get")));
    for e in registry::EVENTS.iter().filter(|e| e.supported) {
        let on = prefs.events.get(e.id).copied().unwrap_or(e.default_on);
        html.push_str(&format!(
            "{} {}\n",
            if on { "✅" } else { "▫️" },
            event_label(l, e.id)
        ));
    }
    html.push_str(&format!(
        "\n<i>{}</i>",
        l.m("screen.pausing_here_only_silences_non_security")
    ));
    html.push_str(&stamp(ctx));
    let mut v = View::new(html);
    let mut row = vec![
        btn(l.m("screen.1_h"), "z:1h"),
        btn(l.m("screen.8_h"), "z:8h"),
    ];
    if snoozed.is_some() {
        row.push(btn(l.m("screen.resume"), "z:off").styled("success"));
    }
    v.rows.push(row);
    footer(&mut v, ctx, &Screen::Notify);
    v
}

// ------------------------------------------------------------------------------------------- help

fn help(ctx: &Ctx<'_>, topic: Option<&str>) -> View {
    let l = ctx.l;
    if let Some(name) = topic
        && let Some(cmd) = command(name)
    {
        let allowed = ctx.can(cmd.cap);
        let mut html = format!(
            "<b>{} /{}</b>\n<blockquote>{}</blockquote>\n{}\n",
            cmd.icon,
            cmd.name,
            esc(cmd.title(l.vi), 120),
            esc(cmd.how(l.vi), 400),
        );
        if allowed {
            html.push_str(&format!("✅ {}", l.m("screen.you_can_use_this")));
        } else {
            html.push_str(&format!(
                "⛔ {}",
                l.m("screen.not_enabled_for_you_the_owner")
            ));
        }
        let mut v = View::new(html);
        let mut row = Vec::new();
        if allowed && let Some(screen) = super::screen_of(cmd.name) {
            row.push(btn(format!("▶ {}", l.m("screen.open")), screen.open()));
        }
        row.push(btn(l.m("screen.help_2"), Screen::Help(None).go()));
        v.rows.push(row);
        return v;
    }
    let mut html = format!("<b>❓ {}</b>\n", l.m("screen.commands"));
    let mut buttons = Vec::new();
    let mut hidden = 0;
    for c in COMMANDS {
        if !ctx.can(c.cap) {
            hidden += 1;
            continue;
        }
        html.push_str(&format!(
            "{} /{} — {}\n",
            c.icon,
            c.name,
            esc(c.title(l.vi), 90)
        ));
        buttons.push(btn(
            format!("{} {}", c.icon, c.name),
            Screen::Help(Some(c.name.to_owned())).go(),
        ));
    }
    html.push_str(&format!(
        "\n<i>{}</i>",
        l.m("screen.tap_a_command_below_to_see")
    ));
    if hidden > 0 {
        html.push_str(&format!(
            "\n<i>{hidden} {}</i>",
            l.m("screen.more_commands_exist_but_are_not")
        ));
    }
    let mut v = View::new(html);
    let mut it = buttons.into_iter();
    loop {
        let row: Vec<InlineButton> = it.by_ref().take(3).collect();
        if row.is_empty() {
            break;
        }
        v.rows.push(row);
    }
    v.rows.push(vec![btn(l.m("chat.menu"), Screen::Home.go())]);
    v
}

/// The reply to `/ping`.
pub(in crate::telegram) fn pong(ctx: &Ctx<'_>, api_ms: Option<u64>) -> View {
    let l = ctx.l;
    let mut html = format!(
        "<b>🏓 {}</b>\n{} v{} · {} {}\n⏱ {}: {}",
        l.m("screen.pong"),
        l.m("screen.gateway"),
        esc(crate::VERSION, 16),
        l.m("screen.editor_windows_2"),
        ctx.hub.telegram_window_count(),
        l.m("screen.up_2"),
        span(l, ctx.now - ctx.mgr.started_ms),
    );
    match api_ms {
        Some(ms) => html.push_str(&format!(
            "\n📡 {}: {ms} ms",
            l.m("screen.telegram_round_trip")
        )),
        None => html.push_str(&format!(
            "\n📡 {}",
            l.m("screen.telegram_did_not_answer_in_time")
        )),
    }
    let mut v = View::new(html);
    v.rows.push(vec![btn(l.m("chat.menu"), Screen::Home.go())]);
    v
}

/// What an account sees when it asks for something it may not have, or types something that is not a command.
pub(in crate::telegram) fn denied(l: L) -> View {
    let mut v = View::new(format!(
        "<b>⛔ {}</b>\n{}",
        l.m("screen.not_enabled"),
        l.m("screen.this_is_switched_off_for_your")
    ));
    v.rows.push(vec![btn(l.m("chat.menu"), Screen::Home.go())]);
    v
}

/// The reply to text that is not a command.
pub(in crate::telegram) fn not_understood(l: L) -> View {
    let mut v = View::new(format!(
        "<b>🤔 {}</b>\n{}",
        l.m("screen.i_only_understand_commands"),
        l.m("screen.type_to_see_them_or_open")
    ));
    v.rows.push(vec![
        btn(l.m("chat.menu"), Screen::Home.go()),
        btn(l.m("screen.help"), Screen::Help(None).go()),
    ]);
    v
}

/// The first message after pairing.
pub(in crate::telegram) fn welcome(l: L, name: &str) -> String {
    format!(
        "<b>🎉 {}</b>\n{}",
        l.m("screen.you_are_paired"),
        format_args!(
            "{} <b>{}</b>. {}",
            l.m("screen.welcome"),
            esc(name, 30),
            l.m("screen.this_chat_now_follows_codemcp_here")
        )
    )
}
