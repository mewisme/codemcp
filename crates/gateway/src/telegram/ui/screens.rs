//! The screens of the bot. Each one is a function from the live gateway state to HTML text and a keyboard.
//! Replies carry metadata only: no arguments, paths, file content, logs, approval subjects or pairing codes.

use super::{COMMANDS, L, Screen, View, ago, capability_label, clock, command, esc, id_fits, span};
use crate::hub::Hub;
use crate::telegram::registry;
use crate::telegram::{Act, Bot, Target, TelegramManager, now_ms};
use codemcp_telegram::api::InlineButton;
use codemcp_telegram::format::sanitize_display;
use codemcp_telegram::store::{Account, AccountStatus, NotifyLevel, NotifyMode, Role, Store};
use std::collections::BTreeMap;
use std::sync::Arc;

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

    fn mint(&self, act: Act) -> Option<String> {
        self.mgr
            .mint(self.account.user_id, self.account.chat_id, act)
    }
}

fn btn(text: impl Into<String>, data: impl Into<String>) -> InlineButton {
    InlineButton::callback(text, data)
}

/// "🔄 Refresh" and "🏠 Menu" under every screen but the home.
fn footer(v: &mut View, ctx: &Ctx<'_>, here: &Screen) {
    let l = ctx.l;
    let mut row = vec![btn(l.t("🔄 Refresh", "🔄 Làm mới"), here.go())];
    if live_capable(here) {
        row.push(if ctx.live {
            // Going to the same screen without the flag ends the live view.
            btn(l.t("⏸ Stop live", "⏸ Dừng tự làm mới"), here.go()).styled("danger")
        } else {
            btn(
                l.t("📡 Live", "📡 Tự làm mới"),
                format!("l:{}", here.encode()),
            )
        });
    }
    if *here != Screen::Home {
        row.push(btn(l.t("🏠 Menu", "🏠 Menu"), Screen::Home.go()));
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
        ctx.l.t(
            if ctx.live {
                "Live · updated"
            } else {
                "Updated"
            },
            if ctx.live {
                "Tự làm mới · cập nhật"
            } else {
                "Cập nhật"
            }
        ),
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
        "working" => ("🟢", l.t("working", "đang chạy")),
        "starting" => ("🟢", l.t("starting", "đang khởi động")),
        "completion_pending" => ("🟢", l.t("finishing", "đang kết thúc")),
        "queued" => ("🟡", l.t("queued", "đang chờ")),
        "idle" => ("🟡", l.t("idle", "đang rảnh")),
        "backoff" => ("🟡", l.t("retrying soon", "sắp thử lại")),
        "fencing" => ("🟡", l.t("cleaning up", "đang dọn dẹp")),
        "completed" => ("✅", l.t("completed", "đã xong")),
        "partial" => ("🟠", l.t("partly done", "xong một phần")),
        "blocked" => ("🚫", l.t("blocked", "bị chặn")),
        "cancelled" => ("⏹", l.t("cancelled", "đã hủy")),
        "failed" => ("❌", l.t("failed", "thất bại")),
        "interrupted" => ("⚡", l.t("interrupted", "bị gián đoạn")),
        _ => ("❔", l.t("unknown", "không rõ")),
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
    if l.vi {
        format!("{n} agent")
    } else if n == 1 {
        "1 agent".into()
    } else {
        format!("{n} agents")
    }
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
            None => format!("📁 {}", l.t("no workspace active", "chưa có workspace")),
        });
    }
    if let Some(n) = c.ops_running {
        facts.push(format!("⚙️ {n} {}", l.t("running", "đang chạy")));
    }
    if let Some(n) = c.approvals {
        facts.push(format!("🛡 {n} {}", l.t("waiting", "đang chờ")));
    }
    if let Some(n) = c.agents_running {
        facts.push(format!("🤖 {}", plural_agents(l, n)));
    }
    let mut html = format!("<b>🛰 CodeMCP</b>  <i>@{}</i>\n", esc(&ctx.bot.username, 40));
    if !facts.is_empty() {
        html.push_str(&format!("<blockquote>{}</blockquote>\n", facts.join(" · ")));
    }
    html.push_str(l.t(
        "Pick something below, or type / to see every command.",
        "Chọn một mục bên dưới, hoặc gõ / để xem mọi lệnh.",
    ));
    let mut v = View::new(html);
    let mut buttons: Vec<InlineButton> = Vec::new();
    let count = |label: &str, n: Option<usize>| match n {
        Some(n) if n > 0 => format!("{label} ({n})"),
        _ => label.to_owned(),
    };
    let entries: [(Screen, &str, &'static str, &'static str, Option<usize>); 12] = [
        (Screen::Status, "📊", "Status", "Trạng thái", None),
        (Screen::Workspace, "📁", "Workspace", "Workspace", None),
        (
            Screen::Agents(0),
            "🤖",
            "Agents",
            "Agent",
            c.agents_running.map(|n| n as usize),
        ),
        (
            Screen::Operations,
            "⚙️",
            "Operations",
            "Thao tác",
            c.ops_running.map(|n| n as usize),
        ),
        (
            Screen::Approvals,
            "🛡",
            "Approvals",
            "Phê duyệt",
            c.approvals,
        ),
        (Screen::Recent, "🕘", "Recent", "Gần đây", None),
        (Screen::Usage, "📈", "Usage", "Sử dụng", None),
        (Screen::Connections, "🔌", "Connections", "Kết nối", None),
        (Screen::Health, "🩺", "Health", "Chẩn đoán", None),
        (Screen::Accounts, "👥", "Accounts", "Tài khoản", None),
        (Screen::Notify, "🔔", "Notifications", "Thông báo", None),
        (Screen::Me, "👤", "Me", "Tôi", None),
    ];
    for (screen, icon, en, vi, n) in entries {
        if !ctx.can(screen.capability()) {
            continue;
        }
        let label = count(l.t(en, vi), n);
        let b = btn(format!("{icon} {label}"), screen.go());
        let hot = matches!(screen, Screen::Approvals) && n.unwrap_or(0) > 0;
        buttons.push(if hot { b.styled("primary") } else { b });
    }
    v.grid(buttons);
    let mut tail = Vec::new();
    if ctx.can("operations.stop") && c.stoppable > 0 {
        tail.push(
            btn(
                format!("⏹ {} ({})", l.t("Stop…", "Dừng…"), c.stoppable),
                Screen::Stop.go(),
            )
            .styled("danger"),
        );
    }
    tail.push(btn(l.t("❓ Help", "❓ Trợ giúp"), Screen::Help(None).go()));
    tail.push(btn(l.t("🔄 Refresh", "🔄 Làm mới"), Screen::Home.go()));
    v.rows.push(tail);
    v.html.push_str(&stamp(ctx));
    v
}

// -------------------------------------------------------------------------------------------- status

async fn status(ctx: &Ctx<'_>) -> View {
    let l = ctx.l;
    let tg = ctx.mgr.lock().state.replace('_', " ");
    let mut html = format!(
        "<b>📊 {}</b>\n",
        l.t("CodeMCP status", "Trạng thái CodeMCP")
    );
    html.push_str(&format!(
        "<blockquote>{} v{} · Telegram {} @{}</blockquote>\n⏱ {}: {}\n",
        l.t("Gateway", "Gateway"),
        esc(crate::VERSION, 16),
        esc(&tg, 24),
        esc(&ctx.bot.username, 40),
        l.t("Up", "Thời gian chạy"),
        span(l, ctx.now - ctx.mgr.started_ms),
    ));
    let c = counts(ctx).await;
    if ctx.can("monitoring.workspace") {
        match &c.workspace {
            Some((name, generation)) => html.push_str(&format!(
                "📁 {}: <b>{}</b> ({} {generation})\n",
                l.t("Workspace", "Workspace"),
                esc(name, 60),
                l.t("activation", "lần kích hoạt")
            )),
            None => html.push_str(&format!(
                "📁 {}: {}\n",
                l.t("Workspace", "Workspace"),
                l.t("none active", "chưa có")
            )),
        }
        html.push_str(&format!(
            "🖥 {}: {}\n",
            l.t("Editor windows", "Cửa sổ editor"),
            ctx.hub.telegram_window_count()
        ));
    }
    if let Some(n) = c.ops_running {
        html.push_str(&format!(
            "⚙️ {}: {n}\n",
            l.t("Operations running", "Thao tác đang chạy")
        ));
    }
    if let (Some(r), Some(t)) = (c.agents_running, c.agents_total) {
        html.push_str(&format!(
            "🤖 {}: {r} {} / {t}\n",
            l.t("Agents", "Agent"),
            l.t("working", "đang chạy")
        ));
    }
    if let Some(n) = c.approvals {
        html.push_str(&format!(
            "🛡 {}: {n}\n",
            l.t("Approvals waiting", "Phê duyệt đang chờ")
        ));
    }
    html.push_str(&stamp(ctx));
    let mut v = View::new(html);
    let mut links = Vec::new();
    for (screen, icon, en, vi) in [
        (Screen::Workspace, "📁", "Workspace", "Workspace"),
        (Screen::Agents(0), "🤖", "Agents", "Agent"),
        (Screen::Operations, "⚙️", "Operations", "Thao tác"),
        (Screen::Approvals, "🛡", "Approvals", "Phê duyệt"),
    ] {
        if ctx.can(screen.capability()) {
            links.push(btn(format!("{icon} {}", l.t(en, vi)), screen.go()));
        }
    }
    v.grid(links);
    footer(&mut v, ctx, &Screen::Status);
    v
}

// ----------------------------------------------------------------------------------------- workspace

async fn workspace(ctx: &Ctx<'_>) -> View {
    let l = ctx.l;
    let mut html = format!(
        "<b>📁 {}</b>\n",
        l.t("Active workspace", "Workspace đang hoạt động")
    );
    match ctx.hub.telegram_workspace() {
        Some((name, generation)) => {
            html.push_str(&format!(
                "<blockquote><b>{}</b></blockquote>\n{}: {generation}\n🖥 {}: {}\n",
                esc(&name, 80),
                l.t("Activation", "Lần kích hoạt"),
                l.t("Editor windows", "Cửa sổ editor"),
                ctx.hub.telegram_window_count()
            ));
            if ctx.can("monitoring.operations")
                && let Some(ops) = ctx.hub.telegram_operations().await
            {
                html.push_str(&format!(
                    "⚙️ {}: {} · {}: {}\n",
                    l.t("Running", "Đang chạy"),
                    ops.counts["running"],
                    l.t("blocking", "đang chặn"),
                    ops.counts["blocking"]
                ));
            }
        }
        None => html.push_str(l.t(
            "No workspace is active. Open a folder in VS Code and CodeMCP serves it from there.",
            "Chưa có workspace nào hoạt động. Mở một thư mục trong VS Code và CodeMCP sẽ phục vụ từ đó.",
        )),
    }
    html.push_str(&stamp(ctx));
    let mut v = View::new(html);
    if ctx.can("monitoring.operations") {
        v.rows.push(vec![btn(
            l.t("⚙️ Operations", "⚙️ Thao tác"),
            Screen::Operations.go(),
        )]);
    }
    footer(&mut v, ctx, &Screen::Workspace);
    v
}

// -------------------------------------------------------------------------------------------- agents

fn agents(ctx: &Ctx<'_>, page: u32) -> View {
    let l = ctx.l;
    let mut html = format!("<b>🤖 {}</b>", l.t("Managed agents", "Managed agent"));
    let Some(list) = ctx.hub.telegram_agents() else {
        html.push_str(&format!(
            "\n{}",
            l.t(
                "Managed agents are not available in this setup.",
                "Managed agent không khả dụng trong cấu hình này."
            )
        ));
        let mut v = View::new(html);
        footer(&mut v, ctx, &Screen::Agents(page));
        return v;
    };
    let all = list["agents"].as_array().cloned().unwrap_or_default();
    let total = all.len();
    if total == 0 {
        html.push_str(&format!(
            "\n{}",
            l.t(
                "No agents yet. They show up here when an MCP client hands work to a managed agent.",
                "Chưa có agent nào. Chúng sẽ hiện ở đây khi một MCP client giao việc cho managed agent."
            )
        ));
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
            l.t("Agent", "Agent"),
            l.t(
                "That agent no longer exists. It may have been pruned.",
                "Agent đó không còn nữa. Có thể nó đã bị dọn."
            )
        ));
        v.rows.push(vec![btn(
            l.t("⬅ Agents", "⬅ Agent"),
            Screen::Agents(0).go(),
        )]);
        return v;
    };
    let state = a["state"].as_str().unwrap_or("");
    let (icon, label) = agent_state(l, state);
    let mut html = format!(
        "<b>🤖 {}</b> <code>{}</code>\n<blockquote>{icon} {label}</blockquote>\n",
        l.t("Agent", "Agent"),
        esc(id, 44)
    );
    let mut line = |k: &str, val: String| html.push_str(&format!("{k}: {val}\n"));
    if let Some(kind) = a["kind"].as_str() {
        line(l.t("Kind", "Loại"), esc(kind, 24));
    }
    if let Some(n) = a["attempt"].as_i64() {
        line(l.t("Attempt", "Lần thử"), n.to_string());
    }
    if let Some(n) = a["turn"].as_i64() {
        line(l.t("Turn", "Lượt"), n.to_string());
    }
    if a["parentId"].is_string() {
        line(l.t("Sub-agent", "Agent con"), l.t("yes", "có").to_owned());
    }
    if let Some(t) = a["createdMs"].as_i64() {
        line(l.t("Started", "Bắt đầu"), ago(l, ctx.now - t));
    }
    if let Some(t) = a["lastActivityMs"].as_i64().or(a["updatedMs"].as_i64()) {
        line(
            l.t("Last activity", "Hoạt động gần nhất"),
            ago(l, ctx.now - t),
        );
    }
    line(
        l.t("Reported a result", "Đã báo kết quả"),
        if a["result"].is_null() {
            l.t("no", "chưa")
        } else {
            l.t("yes", "rồi")
        }
        .to_owned(),
    );
    html.push_str(&format!(
        "<i>{}</i>",
        l.t(
            "Task text and output stay in VS Code.",
            "Nội dung nhiệm vụ và đầu ra ở lại trong VS Code."
        )
    ));
    let mut v = View::new(html);
    if active_agent(state)
        && ctx.can("agents.cancel")
        && let Some(tok) = ctx.mint(Act::StopSelect(Target::Agent(id.to_owned())))
    {
        v.rows.push(vec![
            btn(
                l.t("⏹ Cancel this agent…", "⏹ Hủy agent này…"),
                format!("x:{tok}"),
            )
            .styled("danger"),
        ]);
    }
    let mut nav = vec![btn(l.t("⬅ Agents", "⬅ Agent"), Screen::Agents(0).go())];
    nav.push(btn(
        l.t("🔄 Refresh", "🔄 Làm mới"),
        Screen::Agent(id.to_owned()).go(),
    ));
    v.rows.push(nav);
    v
}

// --------------------------------------------------------------------------------------- operations

async fn operations(ctx: &Ctx<'_>) -> View {
    let l = ctx.l;
    let mut html = format!("<b>⚙️ {}</b>\n", l.t("Operations", "Thao tác"));
    let mut stoppable = 0;
    match ctx.hub.telegram_operations().await {
        None => html.push_str(l.t(
            "No workspace is active, so nothing is running.",
            "Chưa có workspace nào hoạt động nên không có gì đang chạy.",
        )),
        Some(ops) => {
            let c = &ops.counts;
            html.push_str(&format!(
                "<blockquote>{} · {} {} · {} {} · {} {}</blockquote>\n",
                esc(&ops.workspace, 50),
                c["running"],
                l.t("running", "đang chạy"),
                c["blocking"],
                l.t("blocking", "đang chặn"),
                c["unknown"],
                l.t("unknown", "không rõ"),
            ));
            if ops.items.is_empty() {
                html.push_str(l.t("Nothing is running.", "Không có gì đang chạy."));
            }
            for i in ops.items.iter().take(LIST_MAX) {
                html.push_str(&format!(
                    "• <b>{}</b> {} — {}\n",
                    esc(i["kind"].as_str().unwrap_or("?"), 16),
                    esc(i["state"].as_str().unwrap_or("?"), 20),
                    esc(i["summary"].as_str().unwrap_or(""), 50),
                ));
            }
            if ops.items.len() > LIST_MAX {
                html.push_str(&format!(
                    "<i>{} {}</i>\n",
                    ops.items.len() - LIST_MAX,
                    l.t("more not shown", "mục khác không hiển thị")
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
    if ctx.can("operations.stop") && stoppable > 0 {
        v.rows.push(vec![
            btn(l.t("⏹ Stop…", "⏹ Dừng…"), Screen::Stop.go()).styled("danger"),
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
    let mut html = format!("<b>🛡 {}</b>\n", l.t("Approvals", "Phê duyệt"));
    if list.is_empty() {
        html.push_str(l.t(
            "Nothing is waiting for a decision.",
            "Không có gì đang chờ quyết định.",
        ));
    } else {
        html.push_str(&format!(
            "<blockquote>{} {}</blockquote>\n",
            list.len(),
            l.t("waiting in VS Code", "đang chờ trong VS Code")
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
                l.t("via", "qua"),
                esc(a["ingress"].as_str().unwrap_or("?"), 20),
                l.t("expires in", "hết hạn sau"),
                span(l, left),
            ));
        }
        html.push_str(&format!(
            "\n<i>{}</i>",
            l.t(
                "Decide them in VS Code, where the whole request is shown. Telegram cannot approve.",
                "Hãy quyết định trong VS Code, nơi hiển thị toàn bộ yêu cầu. Telegram không thể phê duyệt."
            )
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
    let mut html = format!("<b>⏹ {}</b>\n", l.t("Stop", "Dừng"));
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
            if let Some(tok) = ctx.mint(Act::StopSelect(Target::Operation(id.to_owned()))) {
                buttons.push(btn(format!("⏹ {name}"), format!("x:{tok}")));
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
            if let Some(tok) = ctx.mint(Act::StopSelect(Target::Agent(id.to_owned()))) {
                buttons.push(btn(
                    format!("⏹ 🤖 {}", sanitize_display(&short_id(id), 20)),
                    format!("x:{tok}"),
                ));
            }
        }
    }
    if lines.is_empty() {
        html.push_str(l.t(
            "Nothing is running that can be stopped.",
            "Không có gì đang chạy có thể dừng.",
        ));
    } else {
        html.push_str(&lines);
        html.push_str(&format!(
            "\n<i>{}</i>",
            l.t(
                "Tap one to review it. Nothing stops until you confirm.",
                "Chạm vào một mục để xem lại. Không có gì dừng trước khi bạn xác nhận."
            )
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
        "cancel_requested" | "terminating" | "cancelling" => {
            l.t("being stopped", "đang được dừng").into()
        }
        "cancelled" | "terminated" => l.t("stopped", "đã dừng").into(),
        "completed" => l.t("already finished", "đã xong từ trước").into(),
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
                None => l.t("this operation", "thao tác này").to_owned(),
            };
            (what, target.clone())
        }
        Target::Agent(id) => (
            format!("{} <code>{}</code>", l.t("agent", "agent"), short_id(id)),
            target.clone(),
        ),
    };
    let html = format!(
        "<b>⚠️ {}</b>\n<blockquote>{what}</blockquote>\n{}",
        l.t("Stop it?", "Dừng thao tác này?"),
        l.t(
            "This asks it to stop. It cannot be undone from Telegram.",
            "Việc này yêu cầu nó dừng. Không thể hoàn tác từ Telegram."
        )
    );
    let mut v = View::new(html);
    let mut row = vec![btn(
        l.t("↩ Keep running", "↩ Cứ để chạy"),
        Screen::Stop.go(),
    )];
    if let Some(tok) = ctx.mint(Act::StopConfirm(token_target)) {
        row.push(btn(l.t("✅ Yes, stop", "✅ Đúng, dừng"), format!("x:{tok}")).styled("danger"));
    }
    v.rows.push(row);
    v
}

/// The outcome of a stop.
pub(in crate::telegram) fn stopped_view(l: L, ok: bool, detail: &str) -> View {
    let html = if ok {
        format!(
            "<b>✅ {}</b>\n{}",
            l.t("Stop requested", "Đã yêu cầu dừng"),
            esc(detail, 120)
        )
    } else {
        format!(
            "<b>⚠️ {}</b>\n{}",
            l.t("Could not stop it", "Không thể dừng"),
            esc(detail, 160)
        )
    };
    let mut v = View::new(html);
    v.rows.push(vec![
        btn(l.t("⚙️ Operations", "⚙️ Thao tác"), Screen::Operations.go()),
        btn(l.t("🏠 Menu", "🏠 Menu"), Screen::Home.go()),
    ]);
    v
}

// -------------------------------------------------------------------------------------------- recent

fn recent(ctx: &Ctx<'_>) -> View {
    let l = ctx.l;
    let list = ctx.hub.audit.list(10);
    let events = list["events"].as_array().cloned().unwrap_or_default();
    let mut html = format!(
        "<b>🕘 {}</b>\n",
        l.t("Recent tool calls", "Lệnh gọi công cụ gần đây")
    );
    if events.is_empty() {
        html.push_str(l.t(
            "No tool calls yet since the gateway started.",
            "Chưa có lệnh gọi công cụ nào từ khi gateway khởi động.",
        ));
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
        l.t(
            "Names, outcomes and timing only. Never arguments, paths or output.",
            "Chỉ có tên, kết quả và thời gian. Không bao giờ có tham số, đường dẫn hay đầu ra."
        )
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
    let mut html = format!("<b>📈 {}</b>\n", l.t("Usage", "Mức sử dụng"));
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
        l.t("Last hour", "1 giờ qua"),
        l.t("failed", "lỗi"),
        l.t("Last 24 h", "24 giờ qua"),
        l.t("failed", "lỗi"),
    ));
    let mut top: Vec<(String, usize)> = tools.into_iter().collect();
    top.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    if !top.is_empty() {
        html.push_str(&format!(
            "<b>{}</b>\n",
            l.t("Top tools", "Công cụ dùng nhiều")
        ));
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
        html.push_str(&format!("<b>{}</b>: {line}\n", l.t("By kind", "Theo loại")));
    }
    html.push_str(&format!(
        "\n<i>{} {}</i>",
        l.t(
            "Counted over the latest calls the gateway keeps in memory:",
            "Tính trên các lệnh gọi gần nhất mà gateway giữ trong bộ nhớ:"
        ),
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
        "connected" => l.t("connected", "đã kết nối").into(),
        "connecting" => l.t("connecting", "đang kết nối").into(),
        "reconnecting" => l.t("reconnecting", "đang kết nối lại").into(),
        "stopped" => l.t("stopped", "đã dừng").into(),
        "authFailed" => l.t("authentication failed", "xác thực thất bại").into(),
        "not_configured" => l.t("not configured", "chưa cấu hình").into(),
        "starting" => l.t("starting", "đang khởi động").into(),
        "ready" => l.t("ready", "sẵn sàng").into(),
        "error" => l.t("error", "lỗi").into(),
        "awaiting_approval" => l.t("awaiting approval", "chờ phê duyệt").into(),
        "unreachable" => l.t("unreachable", "không truy cập được").into(),
        other => esc(&other.replace('_', " "), 24),
    }
}

async fn connections(ctx: &Ctx<'_>) -> View {
    let l = ctx.l;
    let hub = ctx.hub;
    let on_off = |on: bool| {
        if on {
            l.t("on", "bật")
        } else {
            l.t("off", "tắt")
        }
    };
    let mut html = format!("<b>🔌 {}</b>\n", l.t("Connections", "Kết nối"));
    if let Some(s) = hub.local_http_service() {
        html.push_str(&format!(
            "🌐 {}: {}\n",
            l.t("Local HTTP", "HTTP cục bộ"),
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
        html.push_str(&format!(
            "🔗 {}: {state}\n",
            l.t("OpenAI tunnel", "Tunnel OpenAI")
        ));
    }
    if let Some(c) = hub.cloudflare_manager() {
        let s = c.status().await;
        for (key, en, vi) in [
            ("named", "Cloudflare tunnel", "Tunnel Cloudflare"),
            ("quick", "Quick tunnel", "Quick tunnel"),
        ] {
            let slot = &s[key];
            let state = if slot["configured"] == true {
                word(l, slot["state"].as_str().unwrap_or(""))
            } else {
                word(l, "not_configured")
            };
            html.push_str(&format!("☁️ {}: {state}\n", l.t(en, vi)));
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
            l.t("Managed agents", "Managed agent"),
            on_off(m.status()["enabled"] == true)
        ));
    }
    html.push_str(&format!(
        "\n<i>{}</i>",
        l.t(
            "States only: no addresses, keys or tokens.",
            "Chỉ có trạng thái: không có địa chỉ, khóa hay token."
        )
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
    let mut html = format!("<b>🩺 {}</b>\n", l.t("Health", "Chẩn đoán"));
    html.push_str(&format!(
        "<blockquote>Gateway v{} · {} {}</blockquote>\n",
        esc(crate::VERSION, 16),
        l.t("windows", "cửa sổ"),
        ctx.hub.telegram_window_count()
    ));
    html.push_str(&format!(
        "🤖 {}: <b>{}</b> @{}\n",
        l.t("Bot", "Bot"),
        esc(&state.replace('_', " "), 24),
        esc(&ctx.bot.username, 40)
    ));
    if let Some(e) = last_err {
        html.push_str(&format!(
            "⚠️ {}: {}\n",
            l.t("Last error", "Lỗi gần nhất"),
            esc(e, 24)
        ));
    }
    if let Some(t) = last_ok {
        html.push_str(&format!(
            "✅ {}: {}\n",
            l.t("Last success", "Thành công gần nhất"),
            ago(l, ctx.now - t)
        ));
    }
    if let Ok(o) = ctx.store.outbox_counts() {
        html.push_str(&format!(
            "📬 {}: {} · {}: {} · {}: {} · {}: {}\n",
            l.t("queued", "đang chờ"),
            o.queued,
            l.t("failed", "lỗi"),
            o.failed,
            l.t("unknown", "không rõ"),
            o.unknown,
            l.t("dropped", "bị bỏ"),
            o.dropped + o.evicted
        ));
    }
    if let Ok(p) = ctx.store.pending_requests(ctx.now) {
        html.push_str(&format!(
            "🔑 {}: {}\n",
            l.t("Pairing requests waiting", "Yêu cầu ghép đôi đang chờ"),
            p.len()
        ));
    }
    let m = ctx.hub.audit.metrics();
    html.push_str(&format!(
        "🛠 {}: {} · {}: {}\n",
        l.t("Tool calls kept", "Lệnh gọi đã lưu"),
        m["total"],
        l.t("not ok", "không thành công"),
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
        Role::Owner => l.t("owner", "chủ sở hữu"),
        Role::Operator => l.t("operator", "người vận hành"),
        Role::Viewer => l.t("viewer", "người xem"),
    }
}

fn accounts(ctx: &Ctx<'_>) -> View {
    let l = ctx.l;
    let list = ctx.store.accounts(ctx.bot.id).unwrap_or_default();
    let mut html = format!(
        "<b>👥 {}</b> ({})\n",
        l.t("Paired accounts", "Tài khoản đã ghép đôi"),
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
            l.t(" (you)", " (bạn)")
        } else {
            ""
        };
        let off = if a.status == AccountStatus::Disabled {
            l.t(" — disabled", " — đã tắt")
        } else {
            ""
        };
        let seen = a
            .last_seen_at_ms
            .map(|t| ago(l, ctx.now - t))
            .unwrap_or_else(|| l.t("never", "chưa").to_owned());
        html.push_str(&format!(
            "• <b>{name}</b>{user}{you} — {}{off}\n   <i>{} {seen}</i>\n",
            role_word(l, a.role),
            l.t("last seen", "thấy lần cuối")
        ));
    }
    html.push_str(&format!(
        "\n<i>{}</i>",
        l.t(
            "Pairing, roles and permissions are managed in VS Code.",
            "Ghép đôi, vai trò và quyền được quản lý trong VS Code."
        )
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
        l.t("Your account", "Tài khoản của bạn"),
        esc(&a.first_name, 30),
        a.username
            .as_deref()
            .map(|u| format!(" · @{}", esc(u, 32)))
            .unwrap_or_default(),
        l.t("Role", "Vai trò"),
        role_word(l, a.role),
        a.user_id,
    );
    let mut allowed = Vec::new();
    let mut denied = Vec::new();
    for c in registry::CAPABILITIES.iter().filter(|c| c.supported) {
        let (en, vi) = capability_label(c.id);
        let label = esc(l.t(en, vi), 40);
        if ctx.can(c.id) {
            allowed.push(label);
        } else {
            denied.push(label);
        }
    }
    if !allowed.is_empty() {
        html.push_str(&format!(
            "<b>✅ {}</b>\n{}\n",
            l.t("You can", "Bạn có thể"),
            allowed.join(" · ")
        ));
    }
    if !denied.is_empty() {
        html.push_str(&format!(
            "<b>⛔ {}</b>\n{}\n",
            l.t("Not enabled for you", "Chưa bật cho bạn"),
            denied.join(" · ")
        ));
    }
    html.push_str(&format!(
        "\n<i>{}</i>",
        l.t(
            "The owner changes this in VS Code → CodeMCP → Telegram. Telegram never changes settings.",
            "Chủ sở hữu thay đổi trong VS Code → CodeMCP → Telegram. Telegram không bao giờ thay đổi cài đặt."
        )
    ));
    let mut v = View::new(html);
    v.rows.push(vec![InlineButton::copy(
        l.t("📋 Copy my ID", "📋 Sao chép ID của tôi"),
        a.user_id.to_string(),
    )]);
    footer(&mut v, ctx, &Screen::Me);
    v
}

// ------------------------------------------------------------------------------------------- notify

fn event_label(l: L, id: &str) -> &'static str {
    match id {
        "approval.pending" => l.t("Approval waiting", "Phê duyệt đang chờ"),
        "operation.failed" => l.t("Tool call failed", "Lệnh gọi công cụ thất bại"),
        "workspace.changed" => l.t("Workspace changed", "Workspace thay đổi"),
        "gateway.connection" => l.t(
            "Editor connected or lost",
            "Editor kết nối hoặc mất kết nối",
        ),
        "agent.task" => l.t("Agent changed state", "Agent đổi trạng thái"),
        "security.notice" => l.t("Security notices", "Thông báo bảo mật"),
        _ => l.t("Other", "Khác"),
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
    let mut html = format!("<b>🔔 {}</b>\n", l.t("Notifications", "Thông báo"));
    let snoozed = prefs.snoozed_until_ms.filter(|t| *t > ctx.now);
    let headline = if !global_on {
        l.t("Switched off in VS Code.", "Đã tắt trong VS Code.")
            .to_owned()
    } else if prefs.mode == NotifyMode::Muted {
        l.t(
            "Muted in VS Code for your account.",
            "Đã tắt tiếng trong VS Code cho tài khoản của bạn.",
        )
        .to_owned()
    } else if let Some(t) = snoozed {
        format!(
            "{} {}",
            l.t("Paused. Resumes in", "Đang tạm dừng. Tiếp tục sau"),
            span(l, t - ctx.now)
        )
    } else {
        l.t("On.", "Đang bật.").to_owned()
    };
    html.push_str(&format!("<blockquote>{headline}</blockquote>\n"));
    let level = match prefs.level {
        NotifyLevel::Minimal => l.t("minimal", "tối thiểu"),
        NotifyLevel::Standard => l.t("standard", "tiêu chuẩn"),
        NotifyLevel::Detailed => l.t("detailed", "chi tiết"),
    };
    let mode = match prefs.mode {
        NotifyMode::Immediate => l.t("immediate", "ngay lập tức"),
        NotifyMode::Batched => l.t("batched", "gom nhóm"),
        NotifyMode::Muted => l.t("muted", "tắt tiếng"),
    };
    html.push_str(&format!(
        "{}: <b>{level}</b> · {}: <b>{mode}</b>\n",
        l.t("Detail", "Mức chi tiết"),
        l.t("Delivery", "Cách gửi")
    ));
    if let Some(q) = prefs.quiet_hours.as_ref().filter(|q| q.enabled) {
        html.push_str(&format!(
            "🌙 {}: {:02}:{:02}–{:02}:{:02} UTC\n",
            l.t("Quiet hours", "Giờ yên tĩnh"),
            q.start_min / 60,
            q.start_min % 60,
            q.end_min / 60,
            q.end_min % 60
        ));
    }
    html.push_str(&format!("<b>{}</b>\n", l.t("You get", "Bạn nhận")));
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
        l.t(
            "Pausing here only silences non-security notices. What you subscribe to is set in VS Code.",
            "Tạm dừng ở đây chỉ làm im các thông báo không phải bảo mật. Việc đăng ký nhận gì được đặt trong VS Code."
        )
    ));
    html.push_str(&stamp(ctx));
    let mut v = View::new(html);
    let mut row = vec![
        btn(l.t("🔕 1 h", "🔕 1 giờ"), "z:1h"),
        btn(l.t("🔕 8 h", "🔕 8 giờ"), "z:8h"),
    ];
    if snoozed.is_some() {
        row.push(btn(l.t("🔔 Resume", "🔔 Bật lại"), "z:off").styled("success"));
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
            esc(l.t(cmd.en, cmd.vi), 120),
            esc(l.t(cmd.how_en, cmd.how_vi), 400),
        );
        if allowed {
            html.push_str(&format!(
                "✅ {}",
                l.t("You can use this.", "Bạn có thể dùng lệnh này.")
            ));
        } else {
            html.push_str(&format!(
                "⛔ {}",
                l.t(
                    "Not enabled for you. The owner can turn it on in VS Code → CodeMCP → Telegram.",
                    "Chưa bật cho bạn. Chủ sở hữu có thể bật trong VS Code → CodeMCP → Telegram."
                )
            ));
        }
        let mut v = View::new(html);
        let mut row = Vec::new();
        if allowed && let Some(screen) = super::screen_of(cmd.name) {
            row.push(btn(format!("▶ {}", l.t("Open", "Mở")), screen.open()));
        }
        row.push(btn(l.t("⬅ Help", "⬅ Trợ giúp"), Screen::Help(None).go()));
        v.rows.push(row);
        return v;
    }
    let mut html = format!("<b>❓ {}</b>\n", l.t("Commands", "Các lệnh"));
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
            esc(l.t(c.en, c.vi), 90)
        ));
        buttons.push(btn(
            format!("{} {}", c.icon, c.name),
            Screen::Help(Some(c.name.to_owned())).go(),
        ));
    }
    html.push_str(&format!(
        "\n<i>{}</i>",
        l.t(
            "Tap a command below to see how it works. Settings, roles and notifications are managed in VS Code.",
            "Chạm vào một lệnh bên dưới để xem cách hoạt động. Cài đặt, vai trò và thông báo được quản lý trong VS Code."
        )
    ));
    if hidden > 0 {
        html.push_str(&format!(
            "\n<i>{hidden} {}</i>",
            l.t(
                "more commands exist but are not enabled for you.",
                "lệnh khác tồn tại nhưng chưa bật cho bạn."
            )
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
    v.rows
        .push(vec![btn(l.t("🏠 Menu", "🏠 Menu"), Screen::Home.go())]);
    v
}

/// The reply to `/ping`.
pub(in crate::telegram) fn pong(ctx: &Ctx<'_>, api_ms: Option<u64>) -> View {
    let l = ctx.l;
    let mut html = format!(
        "<b>🏓 {}</b>\n{} v{} · {} {}\n⏱ {}: {}",
        l.t("Pong", "Pong"),
        l.t("Gateway", "Gateway"),
        esc(crate::VERSION, 16),
        l.t("editor windows:", "cửa sổ editor:"),
        ctx.hub.telegram_window_count(),
        l.t("up", "đang chạy"),
        span(l, ctx.now - ctx.mgr.started_ms),
    );
    match api_ms {
        Some(ms) => html.push_str(&format!(
            "\n📡 {}: {ms} ms",
            l.t("Telegram round trip", "Độ trễ tới Telegram")
        )),
        None => html.push_str(&format!(
            "\n📡 {}",
            l.t(
                "Telegram did not answer in time",
                "Telegram không phản hồi kịp"
            )
        )),
    }
    let mut v = View::new(html);
    v.rows
        .push(vec![btn(l.t("🏠 Menu", "🏠 Menu"), Screen::Home.go())]);
    v
}

/// What an account sees when it asks for something it may not have, or types something that is not a command.
pub(in crate::telegram) fn denied(l: L) -> View {
    let mut v = View::new(format!(
        "<b>⛔ {}</b>\n{}",
        l.t("Not enabled", "Chưa được bật"),
        l.t(
            "This is switched off for your account. The owner can turn it on in VS Code → CodeMCP → Telegram.",
            "Mục này đang tắt cho tài khoản của bạn. Chủ sở hữu có thể bật trong VS Code → CodeMCP → Telegram."
        )
    ));
    v.rows
        .push(vec![btn(l.t("🏠 Menu", "🏠 Menu"), Screen::Home.go())]);
    v
}

/// The reply to text that is not a command.
pub(in crate::telegram) fn not_understood(l: L) -> View {
    let mut v = View::new(format!(
        "<b>🤔 {}</b>\n{}",
        l.t("I only understand commands", "Mình chỉ hiểu lệnh"),
        l.t(
            "Type / to see them, or open the menu.",
            "Gõ / để xem các lệnh, hoặc mở menu."
        )
    ));
    v.rows.push(vec![
        btn(l.t("🏠 Menu", "🏠 Menu"), Screen::Home.go()),
        btn(l.t("❓ Help", "❓ Trợ giúp"), Screen::Help(None).go()),
    ]);
    v
}

/// The first message after pairing.
pub(in crate::telegram) fn welcome(l: L, name: &str) -> String {
    format!(
        "<b>🎉 {}</b>\n{}",
        l.t("You are paired", "Bạn đã được ghép đôi"),
        format_args!(
            "{} <b>{}</b>. {}",
            l.t("Welcome,", "Chào mừng,"),
            esc(name, 30),
            l.t(
                "This chat now follows CodeMCP. Here is your menu:",
                "Cuộc trò chuyện này giờ theo dõi CodeMCP. Đây là menu của bạn:"
            )
        )
    )
}
