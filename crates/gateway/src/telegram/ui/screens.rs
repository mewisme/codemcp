//! The screens of the bot. Each one is a function from the live gateway state to HTML text and a keyboard.
//! Replies carry metadata only: no arguments, paths, file content or pairing codes. The call history (`more`) shows
//! payloads that were masked when they were recorded, and only to accounts that hold `monitoring.logs`.

use super::{
    COMMANDS, L, Screen, View, ago, capability_label, clock, command, esc, id_fits, run_name,
    run_state, run_tail, span,
};
use crate::hub::Hub;
use crate::telegram::registry;
use crate::telegram::{Act, Bot, Control, Target, TelegramManager, now_ms};
use codemcp_telegram::api::InlineButton;
use codemcp_telegram::format::{html_escape, sanitize_display};
use codemcp_telegram::store::{Account, AccountStatus, NotifyLevel, NotifyMode, Role, Store};
use serde_json::Value;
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
            | Screen::Runs(_)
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

/// Whether a subagent run has not ended.
fn open_run(run: &Value) -> bool {
    matches!(run["state"].as_str(), Some("queued" | "running"))
}

/// Whether this person may stop an operation row. A subagent run is also a row; stopping it needs its own capability.
fn may_stop(ctx: &Ctx<'_>, op: &Value) -> bool {
    (op["cancellable"] == true || op["terminable"] == true)
        && ctx.can(if op["kind"] == "subagent" {
            "agents.cancel"
        } else {
            "operations.stop"
        })
}

fn plural_subagents(l: L, n: usize) -> String {
    l.f(
        if n == 1 {
            "screen.subagent_one"
        } else {
            "screen.subagent_other"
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
        Screen::Runs(p) => runs(ctx, *p),
        Screen::Run(id) => run(ctx, id),
        Screen::Operations => operations(ctx).await,
        Screen::Operation(id) => more::operation(ctx, id).await,
        Screen::Permissions => more::permissions(ctx),
        Screen::Browser => more::browser(ctx).await,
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
    /// Subagent runs: running, and all of them.
    runs: Option<(usize, usize)>,
}

async fn counts(ctx: &Ctx<'_>) -> Counts {
    let mut c = Counts {
        workspace: None,
        ops_running: None,
        stoppable: 0,
        approvals: None,
        runs: None,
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
            c.stoppable = ops.items.iter().filter(|v| may_stop(ctx, v)).count();
        } else if ctx.can("monitoring.operations") {
            c.ops_running = Some(0);
        }
    }
    if ctx.can("monitoring.agents") {
        let all = ctx.hub.telegram_runs();
        let running = all.iter().filter(|r| r["state"] == "running").count();
        c.runs = Some((running, all.len()));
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
    if let Some((n, _)) = c.runs {
        facts.push(format!("🤖 {}", plural_subagents(l, n)));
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
    let entries: [(Screen, &str, &str, Option<usize>); 15] = [
        (Screen::Status, "📊", "home.status", None),
        (Screen::Workspace, "📁", "home.workspace", None),
        (
            Screen::Runs(0),
            "🤖",
            "home.subagents",
            c.runs.map(|(running, _)| running),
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
    let state = ctx.mgr.lock().state;
    let mut html = format!("<b>📊 {}</b>\n", l.m("screen.codemcp_status"));
    html.push_str(&format!(
        "<blockquote>{} v{} · Telegram {} @{}</blockquote>\n⏱ {}: {}\n",
        l.m("screen.gateway"),
        esc(crate::VERSION, 16),
        word(l, state),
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
    if let Some((r, t)) = c.runs {
        html.push_str(&format!(
            "🤖 {}: {r} {} / {t}\n",
            l.m("ui.subagents"),
            l.m("screen.running")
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
        (Screen::Runs(0), "🤖", "nav.subagents"),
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
    let active = ctx.hub.telegram_workspace();
    match &active {
        Some((name, generation)) => {
            html.push_str(&format!(
                "<blockquote><b>{}</b></blockquote>\n{}: {generation}\n🖥 {}: {}\n",
                esc(name, 80),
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
    // The buttons mean the workspace this screen shows, whichever is active when they are pressed.
    if ctx.can("workspace.release")
        && let Some((name, generation)) = active
    {
        let mut row = Vec::new();
        for (stop, label) in [
            (false, "screen.release"),
            (true, "screen.stop_work_and_release"),
        ] {
            let release = Control::Release {
                stop,
                generation,
                name: name.clone(),
            };
            if let Some(tok) = ctx.button_data(&Screen::Workspace, Act::ControlSelect(release)) {
                row.push(btn(l.m(label), tok).styled("danger"));
            }
        }
        v.rows.push(row);
    }
    footer(&mut v, ctx, &Screen::Workspace);
    v
}

// ------------------------------------------------------------------------------------- subagent runs

fn runs(ctx: &Ctx<'_>, page: u32) -> View {
    let l = ctx.l;
    let mut html = format!("<b>🤖 {}</b>", l.m("screen.subagent_runs"));
    let all = ctx.hub.telegram_runs();
    let total = all.len();
    if total == 0 {
        html.push_str(&format!("\n{}", l.m("screen.no_subagent_runs_yet")));
        let mut v = View::new(html);
        footer(&mut v, ctx, &Screen::Runs(0));
        return v;
    }
    let pages = total.div_ceil(PAGE);
    let page = (page as usize).min(pages - 1);
    html.push_str(&format!(" ({total})\n"));
    let mut buttons = Vec::new();
    for r in all.iter().skip(page * PAGE).take(PAGE) {
        let id = r["runId"].as_str().unwrap_or("?");
        let title = r["title"].as_str();
        let (icon, label) = run_state(l, r["state"].as_str().unwrap_or(""));
        let age = ["finishedAtMs", "startedAtMs", "createdAtMs"]
            .iter()
            .find_map(|k| r[*k].as_i64())
            .map(|t| format!(" · {}", ago(l, ctx.now - t)))
            .unwrap_or_default();
        html.push_str(&format!(
            "{icon} <b>{}</b>: {label}{age}\n",
            html_escape(&run_name(title, id, 60))
        ));
        if id_fits(id) {
            buttons.push(btn(
                format!("{icon} {}", run_name(title, id, 24)),
                Screen::Run(id.to_owned()).go(),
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
            nav.push(btn("⬅", Screen::Runs(p - 1).go()));
        }
        nav.push(btn(format!("{}/{pages}", page + 1), Screen::Runs(p).go()));
        if page + 1 < pages {
            nav.push(btn("➡", Screen::Runs(p + 1).go()));
        }
        v.rows.push(nav);
    }
    footer(&mut v, ctx, &Screen::Runs(u32::try_from(page).unwrap_or(0)));
    v
}

/// The text of one run: its state, title, route, usage and times. The task, the result and the model's own progress
/// line are left out.
fn run_html(l: L, now: i64, r: &Value) -> String {
    let (icon, label) = run_state(l, r["state"].as_str().unwrap_or(""));
    let mut html = format!(
        "<b>🤖 {}</b> <code>{}</code>\n",
        l.m("screen.subagent_run"),
        esc(r["runId"].as_str().unwrap_or("?"), 44)
    );
    let title = esc(r["title"].as_str().unwrap_or(""), 80);
    if !title.is_empty() {
        html.push_str(&format!("<b>{title}</b>\n"));
    }
    html.push_str(&format!("<blockquote>{icon} {label}</blockquote>\n"));
    let mut line = |k: &str, val: String| html.push_str(&format!("{}: {val}\n", l.m(k)));
    if let Some(reason) = r["reason"].as_str() {
        line("screen.reason", format!("<code>{}</code>", esc(reason, 40)));
    }
    if let Some(model) = r["route"]["model"].as_str() {
        let mut route = format!(
            "{}/{}",
            esc(r["route"]["endpoint"].as_str().unwrap_or("?"), 40),
            esc(model, 80)
        );
        if let Some(e) = r["route"]["effort"].as_str() {
            route.push_str(&format!(" · {}", esc(e, 16)));
        }
        line("screen.model", route);
    }
    let used = |k: &str| r["usage"][k].as_u64().unwrap_or(0);
    line("screen.model_requests", used("requests").to_string());
    line("screen.run_tool_calls", used("toolCalls").to_string());
    line("screen.input_tokens", used("inputTokens").to_string());
    line("screen.output_tokens", used("outputTokens").to_string());
    for (at, key) in [
        ("createdAtMs", "screen.requested"),
        ("startedAtMs", "screen.started"),
        ("finishedAtMs", "screen.ended"),
    ] {
        if let Some(t) = r[at].as_i64() {
            line(key, ago(l, now - t));
        }
    }
    html.push_str(&format!("<i>{}</i>", l.m("screen.task_and_result_stay_in")));
    html
}

fn run(ctx: &Ctx<'_>, id: &str) -> View {
    let l = ctx.l;
    let Some(r) = ctx
        .hub
        .telegram_runs()
        .into_iter()
        .find(|r| r["runId"] == id)
    else {
        let mut v = View::new(format!(
            "<b>🤖 {}</b>\n{}",
            l.m("screen.subagent_run"),
            l.m("screen.that_run_no_longer_exists")
        ));
        v.rows
            .push(vec![btn(l.m("screen.subagents"), Screen::Runs(0).go())]);
        return v;
    };
    let mut v = View::new(run_html(l, ctx.now, &r));
    if open_run(&r)
        && ctx.can("agents.cancel")
        && let Some(tok) = ctx.button_data(
            &Screen::Run(id.to_owned()),
            Act::StopSelect(Target::Run(id.to_owned())),
        )
    {
        v.rows.push(vec![
            btn(l.m("screen.cancel_this_run"), tok).styled("danger"),
        ]);
    }
    let mut nav = vec![btn(l.m("screen.subagents"), Screen::Runs(0).go())];
    nav.push(btn(l.m("screen.refresh"), Screen::Run(id.to_owned()).go()));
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
            stoppable = ops.items.iter().filter(|v| may_stop(ctx, v)).count();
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
        // Subagent runs are listed below, with those of every workspace.
        for i in ops
            .items
            .iter()
            .filter(|v| v["kind"] != "subagent" && may_stop(ctx, v))
            .take(LIST_MAX)
        {
            let Some(id) = i["id"].as_str() else { continue };
            let name = operation_name(i, 34);
            lines.push_str(&format!("• <b>{}</b>\n", html_escape(&name)));
            if let Some(tok) = ctx.button_data(
                &Screen::Stop,
                Act::StopSelect(Target::Operation(id.to_owned())),
            ) {
                buttons.push(btn(format!("⏹ {name}"), tok));
            }
        }
    }
    if ctx.can("agents.cancel") {
        for r in ctx
            .hub
            .telegram_runs()
            .iter()
            .filter(|r| open_run(r))
            .take(LIST_MAX)
        {
            let Some(id) = r["runId"].as_str() else {
                continue;
            };
            let name = run_name(r["title"].as_str(), id, 34);
            lines.push_str(&format!("• 🤖 <b>{}</b>\n", html_escape(&name)));
            if let Some(tok) =
                ctx.button_data(&Screen::Stop, Act::StopSelect(Target::Run(id.to_owned())))
            {
                buttons.push(btn(format!("⏹ 🤖 {name}"), tok));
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

/// A person's word for the state an operation or subagent run reached after a stop request.
pub(in crate::telegram) fn state_word(l: L, state: &str) -> String {
    match state {
        "cancel_requested" | "terminating" | "cancelling" => l.m("screen.being_stopped").into(),
        "cancelled" | "terminated" => l.m("screen.stopped").into(),
        "completed" => l.m("screen.already_finished").into(),
        "failed" | "interrupted" | "unknown" => run_state(l, state).1.into(),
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
        Target::Run(id) => (
            format!(
                "{} <code>{}</code>",
                l.m("screen.subagent_run"),
                html_escape(&run_tail(id))
            ),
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
        "retrying" => l.m("screen.reconnecting").into(),
        "waiting_for_remote_config" => l.m("screen.waiting_for_configuration").into(),
        "authFailed" | "auth_failed" => l.m("screen.authentication_failed").into(),
        "conflict" => l.m("screen.conflict").into(),
        "needs_token" => l.m("screen.needs_token").into(),
        "disabled" => l.m("screen.off").into(),
        "unavailable" => l.m("screen.unavailable").into(),
        "failed" => l.m("screen.failed").into(),
        "stopping" => l.m("screen.being_stopped").into(),
        "closing" => l.m("screen.closing").into(),
        "unknown" => l.m("screen.unknown").into(),
        "not_configured" => l.m("screen.not_configured").into(),
        "starting" => l.m("screen.starting").into(),
        "ready" => l.m("screen.ready").into(),
        "error" => l.m("screen.error").into(),
        "awaiting_approval" => l.m("screen.awaiting_approval").into(),
        "unreachable" => l.m("screen.unreachable").into(),
        other => esc(&other.replace('_', " "), 24),
    }
}

/// The last error of the bot's connection in words.
fn bot_error(l: L, code: &str) -> String {
    match code {
        "unauthorized" => l.m("bot_error.unauthorized").into(),
        "forbidden" => l.m("bot_error.forbidden").into(),
        "conflict" => l.m("bot_error.conflict").into(),
        "webhook_active" => l.m("bot_error.webhook_active").into(),
        "rate_limited" => l.m("bot_error.rate_limited").into(),
        "network" => l.m("bot_error.network").into(),
        "server" => l.m("bot_error.server").into(),
        "bad_request" | "invalid_config" => l.m("bot_error.bad_request").into(),
        "storage" => l.m("bot_error.storage").into(),
        "handler_retry" => l.m("bot_error.handler_retry").into(),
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
    if let Ok(s) = hub.subagents.owner("subagent.status", &Value::Null).await {
        html.push_str(&format!(
            "🤖 {}: {}\n",
            l.m("ui.subagents"),
            on_off(s["enabled"] == true)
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
        word(l, state),
        esc(&ctx.bot.username, 40)
    ));
    if let Some(e) = last_err {
        html.push_str(&format!(
            "⚠️ {}: {}\n",
            l.m("screen.last_error"),
            bot_error(l, e)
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
        "agent.task" => l.m("screen.subagent_run_changed_state"),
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn view(state: &str) -> Value {
        json!({
            "runId": "sub-0123456789abcdef0123456789abcdef", "title": "Fix <b>it</b>", "state": state,
            "route": {"endpoint": "work", "account": "main", "model": "m-1", "effort": "high"},
            "usage": {"requests": 3, "inputTokens": 1200, "outputTokens": 45, "toolCalls": 7},
            "progress": "SECRET progress", "reason": null,
            "createdAtMs": 1000, "startedAtMs": 2000, "finishedAtMs": null,
        })
    }

    #[test]
    fn a_run_shows_its_title_route_and_usage_but_nothing_the_model_wrote() {
        let html = run_html(L { vi: false }, 62_000, &view("running"));
        for part in [
            "Fix &lt;b&gt;it&lt;/b&gt;",
            "🟢 running",
            "work/m-1 · high",
            "Model requests: 3",
            "Tool calls: 7",
            "Input tokens: 1200",
            "Output tokens: 45",
            "Started: 1 min ago",
        ] {
            assert!(html.contains(part), "{part} is not in {html}");
        }
        assert!(
            !html.contains("SECRET") && !html.contains("Ended"),
            "{html}"
        );
    }

    /// What `word` and `bot_error` do with a code nobody gave words.
    fn is_raw(shown: &str, code: &str) -> bool {
        shown == code.replace('_', " ")
    }

    #[test]
    fn every_state_and_error_is_shown_in_the_language_of_the_bot() {
        let l = L { vi: true };
        for state in [
            // The bot.
            "disabled",
            "needs_token",
            "starting",
            "connected",
            "reconnecting",
            "auth_failed",
            "conflict",
            "unavailable",
            // The OpenAI tunnel.
            "connecting",
            "authFailed",
            "stopped",
            // The Cloudflare tunnels.
            "waiting_for_remote_config",
            "ready",
            "retrying",
            "failed",
            "stopping",
            // OAuth.
            "not_configured",
            "error",
            "awaiting_approval",
            "unreachable",
            // A browser session.
            "closing",
            "unknown",
        ] {
            assert!(!is_raw(&word(l, state), state), "{state}");
        }
        for code in [
            "unauthorized",
            "forbidden",
            "conflict",
            "webhook_active",
            "rate_limited",
            "network",
            "server",
            "bad_request",
            "invalid_config",
            "storage",
            "handler_retry",
        ] {
            assert!(!is_raw(&bot_error(l, code), code), "{code}");
        }
    }

    #[test]
    fn every_run_state_has_its_own_words() {
        for vi in [false, true] {
            let mut seen = std::collections::HashSet::new();
            for state in [
                "queued",
                "running",
                "completed",
                "failed",
                "cancelled",
                "interrupted",
                "unknown",
            ] {
                assert!(seen.insert(run_state(L { vi }, state).1), "{state}");
            }
        }
        assert!(
            state_word(L { vi: false }, "unknown")
                .contains("the outcome of a call could not be verified")
        );
    }
}
