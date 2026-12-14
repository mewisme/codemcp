//! The chat interface of the bot: screens (HTML text plus an inline keyboard), the callback codec that moves
//! between them and the command table that drives the Telegram menu, `/help` and the home screen.
//!
//! Nothing here decides what a person may do: every screen names the capability it needs
//! ([`Screen::capability`]) and the handlers check it against the registry when a command arrives and again when
//! a button is pressed.

pub(super) mod screens;

use codemcp_telegram::api::{InlineButton, InlineKeyboardMarkup};
use codemcp_telegram::format;

/// Picks English or Vietnamese text.
#[derive(Clone, Copy)]
pub(super) struct L {
    pub vi: bool,
}

impl L {
    pub(super) fn t(self, en: &'static str, vi: &'static str) -> &'static str {
        if self.vi { vi } else { en }
    }
}

/// Escapes untrusted text for Telegram HTML after removing control characters and clipping it.
pub(super) fn esc(s: &str, max: usize) -> String {
    format::html_escape(&format::sanitize_display(s, max))
}

/// A compact relative time (`5 s`, `3 min`, `2 h`, `4 d`) with the localized "ago".
pub(super) fn ago(l: L, delta_ms: i64) -> String {
    let s = (delta_ms / 1000).max(0);
    let (n, unit_en, unit_vi) = match s {
        0..=59 => (s, "s", "giây"),
        60..=3599 => (s / 60, "min", "phút"),
        3600..=86_399 => (s / 3600, "h", "giờ"),
        _ => (s / 86_400, "d", "ngày"),
    };
    if l.vi {
        format!("{n} {unit_vi} trước")
    } else {
        format!("{n} {unit_en} ago")
    }
}

/// A short duration (`45 s`, `12 min`, `3 h`) used for "expires in".
pub(super) fn span(l: L, delta_ms: i64) -> String {
    let s = (delta_ms / 1000).max(0);
    let (n, unit_en, unit_vi) = match s {
        0..=59 => (s, "s", "giây"),
        60..=3599 => (s / 60, "min", "phút"),
        _ => (s / 3600, "h", "giờ"),
    };
    format!("{n} {}", if l.vi { unit_vi } else { unit_en })
}

/// `HH:MM:SS UTC` of a Unix-millisecond instant.
pub(super) fn clock(ms: i64) -> String {
    let s = (ms / 1000).rem_euclid(86_400);
    format!("{:02}:{:02}:{:02} UTC", s / 3600, (s / 60) % 60, s % 60)
}

/// A destination in the chat.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum Screen {
    Home,
    Status,
    Workspace,
    /// A page (0-based) of the agent list.
    Agents(u32),
    /// One agent.
    Agent(String),
    Operations,
    Approvals,
    Stop,
    Recent,
    Usage,
    Connections,
    Health,
    Accounts,
    Me,
    Notify,
    /// `/help`, optionally for one command.
    Help(Option<String>),
}

/// Whether `id` can travel inside callback data.
pub(super) fn id_fits(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 44
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b == b'.')
}

impl Screen {
    /// The compact code carried in callback data (at most 54 bytes, so `n:` + code fits Telegram's 64).
    pub(super) fn encode(&self) -> String {
        match self {
            Self::Home => "h".into(),
            Self::Status => "st".into(),
            Self::Workspace => "ws".into(),
            Self::Agents(0) => "ag".into(),
            Self::Agents(p) => format!("ag:{p}"),
            Self::Agent(id) => format!("a:{id}"),
            Self::Operations => "op".into(),
            Self::Approvals => "ap".into(),
            Self::Stop => "sp".into(),
            Self::Recent => "rc".into(),
            Self::Usage => "us".into(),
            Self::Connections => "cn".into(),
            Self::Health => "hl".into(),
            Self::Accounts => "ac".into(),
            Self::Me => "me".into(),
            Self::Notify => "nt".into(),
            Self::Help(None) => "hp".into(),
            Self::Help(Some(t)) => format!("hp:{t}"),
        }
    }

    /// Parses [`Screen::encode`] output; anything else is `None`.
    pub(super) fn decode(code: &str) -> Option<Self> {
        if let Some(id) = code.strip_prefix("a:") {
            return id_fits(id).then(|| Self::Agent(id.to_owned()));
        }
        if let Some(p) = code.strip_prefix("ag:") {
            return p
                .parse::<u32>()
                .ok()
                .filter(|p| *p < 1000)
                .map(Self::Agents);
        }
        if let Some(t) = code.strip_prefix("hp:") {
            return (t.len() <= 16 && t.bytes().all(|b| b.is_ascii_lowercase()))
                .then(|| Self::Help(Some(t.to_owned())));
        }
        Some(match code {
            "h" => Self::Home,
            "st" => Self::Status,
            "ws" => Self::Workspace,
            "ag" => Self::Agents(0),
            "op" => Self::Operations,
            "ap" => Self::Approvals,
            "sp" => Self::Stop,
            "rc" => Self::Recent,
            "us" => Self::Usage,
            "cn" => Self::Connections,
            "hl" => Self::Health,
            "ac" => Self::Accounts,
            "me" => Self::Me,
            "nt" => Self::Notify,
            "hp" => Self::Help(None),
            _ => return None,
        })
    }

    /// The capability a person needs to see this screen.
    pub(super) fn capability(&self) -> &'static str {
        match self {
            Self::Home | Self::Help(_) => "telegram.help",
            Self::Status => "monitoring.status",
            Self::Workspace => "monitoring.workspace",
            Self::Agents(_) | Self::Agent(_) => "monitoring.agents",
            Self::Operations => "monitoring.operations",
            Self::Approvals => "approvals.list",
            Self::Stop => "operations.stop",
            Self::Recent => "monitoring.recent",
            Self::Usage => "monitoring.usage",
            Self::Connections => "monitoring.connections",
            Self::Health => "monitoring.health",
            Self::Accounts => "telegram.accounts",
            Self::Me => "telegram.me",
            Self::Notify => "telegram.notify",
        }
    }

    /// Callback data that edits the message holding the button into this screen.
    pub(super) fn go(&self) -> String {
        format!("n:{}", self.encode())
    }

    /// Callback data that opens this screen as a new message (used from notifications).
    pub(super) fn open(&self) -> String {
        format!("o:{}", self.encode())
    }
}

/// What a screen renders to.
pub(super) struct View {
    /// Telegram HTML.
    pub html: String,
    /// Keyboard rows.
    pub rows: Vec<Vec<InlineButton>>,
}

impl View {
    pub(super) fn new(html: String) -> Self {
        Self {
            html,
            rows: Vec::new(),
        }
    }

    pub(super) fn markup(&self) -> Option<InlineKeyboardMarkup> {
        let rows: Vec<Vec<InlineButton>> = self
            .rows
            .iter()
            .filter(|r| !r.is_empty())
            .cloned()
            .collect();
        (!rows.is_empty()).then_some(InlineKeyboardMarkup {
            inline_keyboard: rows,
        })
    }

    /// Lays `buttons` out two to a row.
    pub(super) fn grid(&mut self, buttons: Vec<InlineButton>) {
        let mut it = buttons.into_iter();
        while let Some(a) = it.next() {
            match it.next() {
                Some(b) => self.rows.push(vec![a, b]),
                None => self.rows.push(vec![a]),
            }
        }
    }
}

/// One command of the bot.
pub(super) struct Cmd {
    pub name: &'static str,
    pub cap: &'static str,
    pub icon: &'static str,
    pub en: &'static str,
    pub vi: &'static str,
    pub how_en: &'static str,
    pub how_vi: &'static str,
}

/// Every command, in the order of the Telegram menu and `/help`.
pub(super) const COMMANDS: &[Cmd] = &[
    Cmd {
        name: "menu",
        cap: "telegram.help",
        icon: "🏠",
        en: "Open the control menu",
        vi: "Mở menu điều khiển",
        how_en: "The home screen: where the work is and a button for everything you may use.",
        how_vi: "Màn hình chính: tình hình công việc và nút cho mọi thứ bạn được dùng.",
    },
    Cmd {
        name: "status",
        cap: "monitoring.status",
        icon: "📊",
        en: "Gateway, workspace and activity at a glance",
        vi: "Tổng quan gateway, workspace và hoạt động",
        how_en: "A one-screen summary: the gateway, the active workspace, running operations, agents and waiting approvals.",
        how_vi: "Tóm tắt trong một màn hình: gateway, workspace đang hoạt động, thao tác đang chạy, agent và phê duyệt đang chờ.",
    },
    Cmd {
        name: "workspace",
        cap: "monitoring.workspace",
        icon: "📁",
        en: "The active workspace",
        vi: "Workspace đang hoạt động",
        how_en: "Which VS Code workspace CodeMCP is serving right now, and how many editor windows are connected.",
        how_vi: "Workspace VS Code mà CodeMCP đang phục vụ và số cửa sổ editor đang kết nối.",
    },
    Cmd {
        name: "agents",
        cap: "monitoring.agents",
        icon: "🤖",
        en: "Managed agents and their state",
        vi: "Các managed agent và trạng thái",
        how_en: "Managed agents with their state. Tap one for details; with permission you can also cancel it.",
        how_vi: "Các managed agent kèm trạng thái. Chạm vào một agent để xem chi tiết; nếu được phép bạn cũng có thể hủy nó.",
    },
    Cmd {
        name: "operations",
        cap: "monitoring.operations",
        icon: "⚙️",
        en: "What is running right now",
        vi: "Những gì đang chạy",
        how_en: "Commands, processes and other work running in the active workspace.",
        how_vi: "Lệnh, tiến trình và các công việc khác đang chạy trong workspace đang hoạt động.",
    },
    Cmd {
        name: "approvals",
        cap: "approvals.list",
        icon: "🛡",
        en: "Approvals waiting in VS Code",
        vi: "Phê duyệt đang chờ trong VS Code",
        how_en: "Which tool calls are waiting for your decision. Names only: you decide them in VS Code, never here.",
        how_vi: "Những lệnh gọi công cụ đang chờ bạn quyết định. Chỉ hiện tên: bạn quyết định trong VS Code, không phải ở đây.",
    },
    Cmd {
        name: "recent",
        cap: "monitoring.recent",
        icon: "🕘",
        en: "Latest tool calls (names and outcomes)",
        vi: "Các lệnh gọi công cụ gần nhất (tên và kết quả)",
        how_en: "The latest tool calls with their outcome and duration. Never arguments, paths or output.",
        how_vi: "Các lệnh gọi công cụ gần nhất kèm kết quả và thời gian. Không bao giờ có tham số, đường dẫn hay đầu ra.",
    },
    Cmd {
        name: "usage",
        cap: "monitoring.usage",
        icon: "📈",
        en: "Call counts and top tools",
        vi: "Số lượt gọi và công cụ dùng nhiều",
        how_en: "How many calls arrived in the last hour and day, how many failed, and which tools were used most.",
        how_vi: "Số lượt gọi trong giờ và ngày qua, số lượt thất bại và công cụ được dùng nhiều nhất.",
    },
    Cmd {
        name: "connections",
        cap: "monitoring.connections",
        icon: "🔌",
        en: "How MCP clients reach CodeMCP",
        vi: "Cách MCP client kết nối tới CodeMCP",
        how_en: "The state of each way in: local HTTP, tunnels, OAuth and managed agents. States only, never addresses or keys.",
        how_vi: "Trạng thái từng đường vào: HTTP cục bộ, tunnel, OAuth và managed agent. Chỉ hiện trạng thái, không có địa chỉ hay khóa.",
    },
    Cmd {
        name: "health",
        cap: "monitoring.health",
        icon: "🩺",
        en: "Diagnostics of the gateway and the bot",
        vi: "Chẩn đoán gateway và bot",
        how_en: "Owner diagnostics: bot connection, message queue, pairing requests and tool-call failures.",
        how_vi: "Chẩn đoán cho chủ sở hữu: kết nối bot, hàng đợi tin nhắn, yêu cầu ghép đôi và lỗi gọi công cụ.",
    },
    Cmd {
        name: "accounts",
        cap: "telegram.accounts",
        icon: "👥",
        en: "Paired Telegram accounts",
        vi: "Các tài khoản Telegram đã ghép đôi",
        how_en: "Who is paired with this bot and with which role. Read only: pairing and roles are managed in VS Code.",
        how_vi: "Ai đã ghép đôi với bot này và với vai trò nào. Chỉ đọc: ghép đôi và vai trò được quản lý trong VS Code.",
    },
    Cmd {
        name: "stop",
        cap: "operations.stop",
        icon: "⏹",
        en: "Stop a running operation or agent",
        vi: "Dừng thao tác hoặc agent đang chạy",
        how_en: "Pick something that is running and confirm to stop it. Nothing stops before you confirm.",
        how_vi: "Chọn thứ đang chạy rồi xác nhận để dừng. Không có gì bị dừng trước khi bạn xác nhận.",
    },
    Cmd {
        name: "notify",
        cap: "telegram.notify",
        icon: "🔔",
        en: "Pause or resume notifications",
        vi: "Tạm dừng hoặc bật lại thông báo",
        how_en: "See what you are subscribed to and pause notifications for an hour or eight. Security notices still arrive.",
        how_vi: "Xem bạn đang đăng ký những gì và tạm dừng thông báo một hoặc tám giờ. Thông báo bảo mật vẫn được gửi.",
    },
    Cmd {
        name: "me",
        cap: "telegram.me",
        icon: "👤",
        en: "Your account and permissions",
        vi: "Tài khoản và quyền của bạn",
        how_en: "Your role and exactly what this chat may do. The owner changes it in VS Code.",
        how_vi: "Vai trò của bạn và chính xác những gì cuộc trò chuyện này được làm. Chủ sở hữu thay đổi trong VS Code.",
    },
    Cmd {
        name: "ping",
        cap: "telegram.ping",
        icon: "🏓",
        en: "Check that the gateway answers",
        vi: "Kiểm tra gateway có phản hồi",
        how_en: "A quick check that the gateway is alive and how many editor windows are connected.",
        how_vi: "Kiểm tra nhanh gateway còn sống và có bao nhiêu cửa sổ editor đang kết nối.",
    },
    Cmd {
        name: "help",
        cap: "telegram.help",
        icon: "❓",
        en: "All commands and how to use them",
        vi: "Tất cả lệnh và cách dùng",
        how_en: "Every command you may use. Add a command to see how it works, for example /help stop.",
        how_vi: "Mọi lệnh bạn được dùng. Thêm tên lệnh để xem cách hoạt động, ví dụ /help stop.",
    },
];

/// Looks a command up by name.
pub(super) fn command(name: &str) -> Option<&'static Cmd> {
    COMMANDS.iter().find(|c| c.name == name)
}

/// The screen a command opens, when it opens one.
pub(super) fn screen_of(name: &str) -> Option<Screen> {
    Some(match name {
        "menu" => Screen::Home,
        "status" => Screen::Status,
        "workspace" => Screen::Workspace,
        "agents" => Screen::Agents(0),
        "operations" => Screen::Operations,
        "approvals" => Screen::Approvals,
        "recent" => Screen::Recent,
        "usage" => Screen::Usage,
        "connections" => Screen::Connections,
        "health" => Screen::Health,
        "accounts" => Screen::Accounts,
        "stop" => Screen::Stop,
        "notify" => Screen::Notify,
        "me" => Screen::Me,
        "help" => Screen::Help(None),
        _ => return None,
    })
}

/// The wording of a capability for the "your permissions" list (English, Vietnamese).
pub(super) fn capability_label(id: &str) -> (&'static str, &'static str) {
    match id {
        "telegram.help" => ("Menu and help", "Menu và trợ giúp"),
        "telegram.me" => ("Your account", "Tài khoản của bạn"),
        "telegram.ping" => ("Ping", "Ping"),
        "telegram.notify" => ("Pause notifications", "Tạm dừng thông báo"),
        "telegram.accounts" => ("Paired accounts", "Tài khoản đã ghép đôi"),
        "monitoring.status" => ("CodeMCP status", "Trạng thái CodeMCP"),
        "monitoring.workspace" => ("Active workspace", "Workspace đang hoạt động"),
        "monitoring.agents" => ("Agents", "Agent"),
        "monitoring.operations" => ("Operations", "Thao tác đang chạy"),
        "monitoring.connections" => ("Connections", "Kết nối"),
        "monitoring.recent" => ("Recent tool calls", "Lệnh gọi công cụ gần đây"),
        "monitoring.usage" => ("Usage", "Mức sử dụng"),
        "monitoring.health" => ("Diagnostics", "Chẩn đoán"),
        "approvals.list" => (
            "Pending approvals (names only)",
            "Phê duyệt đang chờ (chỉ tên)",
        ),
        "operations.stop" => ("Stop operations", "Dừng thao tác"),
        "agents.cancel" => ("Cancel agents", "Hủy agent"),
        _ => ("Other", "Khác"),
    }
}

/// The emoji and label of a notification kind.
pub(super) fn notification_icon(kind: &str) -> &'static str {
    match kind {
        "approval.pending" => "🛡",
        "operation.failed" => "❌",
        "workspace.changed" => "📁",
        "gateway.connection" => "🖥",
        "agent.task" => "🤖",
        "security.notice" => "🔐",
        "digest" => "📬",
        _ => "🔔",
    }
}

/// A notification: bold header, the summary, and shortcuts to the screens that explain it. `can` says whether
/// the recipient holds a capability; shortcuts they could not open are left out.
pub(super) fn notification_view(l: L, kind: &str, text: &str, can: &dyn Fn(&str) -> bool) -> View {
    let body = text.strip_prefix("CodeMCP: ").unwrap_or(text);
    let mut html = format!("<b>{} CodeMCP</b>\n", notification_icon(kind));
    let mut lines = body.lines();
    if let Some(first) = lines.next() {
        html.push_str(&esc(first, 300));
    }
    for line in lines.take(12) {
        html.push('\n');
        html.push_str(&esc(line, 300));
    }
    let mut v = View::new(html);
    let target = match kind {
        "approval.pending" => Some((Screen::Approvals, "🛡", l.t("Approvals", "Phê duyệt"))),
        "operation.failed" => Some((Screen::Recent, "🕘", l.t("Recent calls", "Gần đây"))),
        "workspace.changed" => Some((Screen::Workspace, "📁", l.t("Workspace", "Workspace"))),
        "gateway.connection" | "digest" => {
            Some((Screen::Status, "📊", l.t("Status", "Trạng thái")))
        }
        "agent.task" => Some((Screen::Agents(0), "🤖", l.t("Agents", "Agent"))),
        _ => None,
    };
    let mut row = Vec::new();
    if let Some((screen, icon, label)) = target
        && can(screen.capability())
    {
        row.push(InlineButton::callback(
            format!("{icon} {label}"),
            screen.open(),
        ));
    }
    if kind != "security.notice" && can("telegram.notify") {
        row.push(InlineButton::callback(
            l.t("🔕 Pause 1 h", "🔕 Tạm dừng 1 giờ"),
            "y:1h",
        ));
    }
    v.rows.push(row);
    v
}

#[cfg(test)]
mod tests {
    use super::*;

    fn every_screen() -> Vec<Screen> {
        vec![
            Screen::Home,
            Screen::Status,
            Screen::Workspace,
            Screen::Agents(0),
            Screen::Agents(7),
            Screen::Agent("agent-0123456789abcdef".into()),
            Screen::Operations,
            Screen::Approvals,
            Screen::Stop,
            Screen::Recent,
            Screen::Usage,
            Screen::Connections,
            Screen::Health,
            Screen::Accounts,
            Screen::Me,
            Screen::Notify,
            Screen::Help(None),
            Screen::Help(Some("status".into())),
        ]
    }

    #[test]
    fn screens_survive_the_callback_codec_and_fit_telegrams_limit() {
        for s in every_screen() {
            assert_eq!(Screen::decode(&s.encode()), Some(s.clone()), "{s:?}");
            assert!(s.go().len() <= 64 && s.open().len() <= 64, "{s:?}");
        }
        // The longest id that may travel still fits.
        let longest = Screen::Agent("a".repeat(44));
        assert!(longest.go().len() <= 64);
    }

    #[test]
    fn hostile_callback_codes_are_not_screens() {
        for bad in [
            "",
            "x",
            "a:",
            "a:has space",
            "a:../etc",
            "ag:x",
            "ag:99999",
            "hp:Status",
            "hp:st4",
            "hp:waytoolongtopicname",
            "h:",
            "n:h",
            &format!("a:{}", "b".repeat(45)),
        ] {
            assert_eq!(Screen::decode(bad), None, "{bad:?}");
        }
        assert!(!id_fits(&"b".repeat(45)));
        assert!(!id_fits("a/b"));
    }

    #[test]
    fn every_screen_names_a_capability_the_registry_knows() {
        for s in every_screen() {
            assert!(
                crate::telegram::registry::capability(s.capability()).is_some(),
                "{s:?}"
            );
        }
        for c in COMMANDS {
            assert!(
                crate::telegram::registry::capability(c.cap).is_some(),
                "{}",
                c.name
            );
            assert!((3..=256).contains(&c.en.chars().count()), "{}", c.name);
            assert!((3..=256).contains(&c.vi.chars().count()), "{}", c.name);
            assert!(c.name.bytes().all(|b| b.is_ascii_lowercase()), "{}", c.name);
        }
        // Telegram accepts at most 100 commands.
        assert!(COMMANDS.len() <= 100);
    }

    #[test]
    fn every_command_with_a_screen_opens_that_screen() {
        for c in COMMANDS {
            if c.name != "ping" {
                assert!(screen_of(c.name).is_some(), "{}", c.name);
            }
        }
    }

    #[test]
    fn notifications_are_escaped_and_offer_only_shortcuts_the_person_may_open() {
        let l = L { vi: false };
        let allow_all = |_: &str| true;
        let v = notification_view(
            l,
            "approval.pending",
            "CodeMCP: Approval <b>waiting</b> & more",
            &allow_all,
        );
        assert!(v.html.starts_with("<b>🛡 CodeMCP</b>\n"));
        assert!(
            v.html
                .contains("Approval &lt;b&gt;waiting&lt;/b&gt; &amp; more")
        );
        let data: Vec<&str> = v.rows[0]
            .iter()
            .filter_map(|b| b.callback_data.as_deref())
            .collect();
        assert_eq!(data, ["o:ap", "y:1h"]);
        // A viewer without the approvals capability gets no shortcut to it.
        let viewer = |c: &str| c != "approvals.list";
        let v = notification_view(l, "approval.pending", "x", &viewer);
        let data: Vec<&str> = v.rows[0]
            .iter()
            .filter_map(|b| b.callback_data.as_deref())
            .collect();
        assert_eq!(data, ["y:1h"]);
        // Security notices can never be paused from their own message.
        let v = notification_view(l, "security.notice", "x", &allow_all);
        assert!(v.markup().is_none());
    }

    #[test]
    fn durations_read_naturally() {
        let en = L { vi: false };
        let vi = L { vi: true };
        assert_eq!(ago(en, 5_000), "5 s ago");
        assert_eq!(ago(en, 3 * 60_000), "3 min ago");
        assert_eq!(ago(vi, 2 * 3_600_000), "2 giờ trước");
        assert_eq!(span(en, 90_000), "1 min");
        assert_eq!(clock(3_661_000), "01:01:01 UTC");
    }
}
