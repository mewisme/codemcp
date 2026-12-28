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
    /// The text of `key` (see `locales/*.toml`) in this language.
    pub(super) fn m(self, key: &str) -> &'static str {
        super::i18n::get(self.vi, key)
    }

    /// The text of `key` with each `{name}` replaced.
    pub(super) fn f(self, key: &str, args: &[(&str, &str)]) -> String {
        super::i18n::fill(self.m(key), args)
    }
}

/// Escapes untrusted text for Telegram HTML after removing control characters and clipping it.
pub(super) fn esc(s: &str, max: usize) -> String {
    format::html_escape(&format::sanitize_display(s, max))
}

/// A compact relative time (`5 s`, `3 min`, `2 h`, `4 d`) with the localized "ago".
pub(super) fn ago(l: L, delta_ms: i64) -> String {
    let s = (delta_ms / 1000).max(0);
    let (n, unit) = match s {
        0..=59 => (s, "unit.s"),
        60..=3599 => (s / 60, "unit.min"),
        3600..=86_399 => (s / 3600, "unit.h"),
        _ => (s / 86_400, "unit.d"),
    };
    l.f("time.ago", &[("n", &n.to_string()), ("unit", l.m(unit))])
}

/// A short duration (`45 s`, `12 min`, `3 h`) used for "expires in".
pub(super) fn span(l: L, delta_ms: i64) -> String {
    let s = (delta_ms / 1000).max(0);
    let (n, unit) = match s {
        0..=59 => (s, "unit.s"),
        60..=3599 => (s / 60, "unit.min"),
        _ => (s / 3600, "unit.h"),
    };
    format!("{n} {}", l.m(unit))
}

/// `HH:MM:SS UTC` of a Unix-millisecond instant.
pub(super) fn clock(ms: i64) -> String {
    let s = (ms / 1000).rem_euclid(86_400);
    format!("{:02}:{:02}:{:02} UTC", s / 3600, (s / 60) % 60, s % 60)
}

/// The end of a run id, enough to tell runs apart (plain text).
pub(super) fn run_tail(id: &str) -> String {
    let id = format::sanitize_display(id, 40);
    match id.char_indices().rev().nth(7) {
        Some((at, _)) if id.len() > 14 => format!("…{}", &id[at..]),
        _ => id,
    }
}

/// What a run is called: the title its caller gave it, if any, and the end of its id (plain text).
pub(super) fn run_name(title: Option<&str>, id: &str, max: usize) -> String {
    let title = format::sanitize_display(title.unwrap_or(""), max);
    if title.is_empty() {
        run_tail(id)
    } else {
        format!("{title} ({})", run_tail(id))
    }
}

/// The icon and wording of a run's state.
pub(super) fn run_state(l: L, state: &str) -> (&'static str, &'static str) {
    match state {
        "queued" => ("🟡", l.m("screen.queued")),
        "running" => ("🟢", l.m("screen.running")),
        "completed" => ("✅", l.m("screen.completed")),
        "failed" => ("❌", l.m("screen.failed")),
        "cancelled" => ("⏹", l.m("screen.cancelled")),
        "interrupted" => ("⚡", l.m("screen.interrupted")),
        _ => ("❔", l.m("screen.outcome_unverified")),
    }
}

/// A destination in the chat.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum Screen {
    Home,
    Status,
    Workspace,
    /// A page (0-based) of the subagent runs.
    Runs(u32),
    /// One subagent run.
    Run(String),
    Operations,
    /// One operation.
    Operation(String),
    Approvals,
    Stop,
    /// The permission mode and what it allows (read only).
    Permissions,
    /// Browser sessions and backends.
    Browser,
    /// The call history, newest first, from the call after `Some(cursor)`.
    Activity(Option<u64>),
    /// One call of the history.
    Call(String),
    /// A page of a call's masked input (`i`), output (`o`) or error (`e`) starting at a byte offset.
    Payload(String, char, u64),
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
            Self::Runs(0) => "ag".into(),
            Self::Runs(p) => format!("ag:{p}"),
            Self::Run(id) => format!("a:{id}"),
            Self::Operations => "op".into(),
            Self::Operation(id) => format!("od:{id}"),
            Self::Approvals => "ap".into(),
            Self::Stop => "sp".into(),
            Self::Permissions => "pm".into(),
            Self::Browser => "br".into(),
            Self::Activity(None) => "lg".into(),
            Self::Activity(Some(c)) => format!("lg:{c}"),
            Self::Call(id) => format!("c:{id}"),
            Self::Payload(id, k, off) => format!("pl:{k}{off}:{id}"),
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
            return id_fits(id).then(|| Self::Run(id.to_owned()));
        }
        if let Some(id) = code.strip_prefix("od:") {
            return id_fits(id).then(|| Self::Operation(id.to_owned()));
        }
        if let Some(id) = code.strip_prefix("c:") {
            return id_fits(id).then(|| Self::Call(id.to_owned()));
        }
        if let Some(rest) = code.strip_prefix("lg:") {
            return rest
                .parse::<u64>()
                .ok()
                .filter(|_| rest.len() <= 12)
                .map(|c| Self::Activity(Some(c)));
        }
        if let Some(rest) = code.strip_prefix("pl:") {
            let (head, id) = rest.split_once(':')?;
            let kind = head
                .chars()
                .next()
                .filter(|k| matches!(k, 'i' | 'o' | 'e'))?;
            let digits = &head[1..];
            let off = digits
                .parse::<u64>()
                .ok()
                .filter(|_| !digits.is_empty() && digits.len() <= 7)?;
            return id_fits(id).then(|| Self::Payload(id.to_owned(), kind, off));
        }
        if let Some(p) = code.strip_prefix("ag:") {
            return p.parse::<u32>().ok().filter(|p| *p < 1000).map(Self::Runs);
        }
        if let Some(t) = code.strip_prefix("hp:") {
            return (t.len() <= 16 && t.bytes().all(|b| b.is_ascii_lowercase()))
                .then(|| Self::Help(Some(t.to_owned())));
        }
        Some(match code {
            "h" => Self::Home,
            "st" => Self::Status,
            "ws" => Self::Workspace,
            "ag" => Self::Runs(0),
            "op" => Self::Operations,
            "pm" => Self::Permissions,
            "br" => Self::Browser,
            "lg" => Self::Activity(None),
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
            Self::Runs(_) | Self::Run(_) => "monitoring.agents",
            Self::Operations | Self::Operation(_) => "monitoring.operations",
            Self::Permissions => "monitoring.permissions",
            Self::Browser => "monitoring.browser",
            Self::Activity(_) | Self::Call(_) | Self::Payload(..) => "monitoring.logs",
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
}

impl Cmd {
    /// The one-line description (key `cmd.<name>.title`).
    pub(super) fn title(&self, vi: bool) -> &'static str {
        super::i18n::get(vi, &format!("cmd.{}.title", self.name))
    }

    /// The longer explanation shown by `/help <command>` (key `cmd.<name>.how`).
    pub(super) fn how(&self, vi: bool) -> &'static str {
        super::i18n::get(vi, &format!("cmd.{}.how", self.name))
    }
}

/// Every command, in the order of the Telegram menu and `/help`.
pub(super) const COMMANDS: &[Cmd] = &[
    Cmd {
        name: "menu",
        cap: "telegram.help",
        icon: "🏠",
    },
    Cmd {
        name: "status",
        cap: "monitoring.status",
        icon: "📊",
    },
    Cmd {
        name: "workspace",
        cap: "monitoring.workspace",
        icon: "📁",
    },
    Cmd {
        name: "subagents",
        cap: "monitoring.agents",
        icon: "🤖",
    },
    Cmd {
        name: "operations",
        cap: "monitoring.operations",
        icon: "⚙️",
    },
    Cmd {
        name: "approvals",
        cap: "approvals.list",
        icon: "🛡",
    },
    Cmd {
        name: "logs",
        cap: "monitoring.logs",
        icon: "📜",
    },
    Cmd {
        name: "permissions",
        cap: "monitoring.permissions",
        icon: "🔒",
    },
    Cmd {
        name: "browser",
        cap: "monitoring.browser",
        icon: "🌐",
    },
    Cmd {
        name: "recent",
        cap: "monitoring.recent",
        icon: "🕘",
    },
    Cmd {
        name: "usage",
        cap: "monitoring.usage",
        icon: "📈",
    },
    Cmd {
        name: "connections",
        cap: "monitoring.connections",
        icon: "🔌",
    },
    Cmd {
        name: "health",
        cap: "monitoring.health",
        icon: "🩺",
    },
    Cmd {
        name: "accounts",
        cap: "telegram.accounts",
        icon: "👥",
    },
    Cmd {
        name: "stop",
        cap: "operations.stop",
        icon: "⏹",
    },
    Cmd {
        name: "notify",
        cap: "telegram.notify",
        icon: "🔔",
    },
    Cmd {
        name: "me",
        cap: "telegram.me",
        icon: "👤",
    },
    Cmd {
        name: "ping",
        cap: "telegram.ping",
        icon: "🏓",
    },
    Cmd {
        name: "help",
        cap: "telegram.help",
        icon: "❓",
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
        "subagents" => Screen::Runs(0),
        "operations" => Screen::Operations,
        "approvals" => Screen::Approvals,
        "logs" => Screen::Activity(None),
        "permissions" => Screen::Permissions,
        "browser" => Screen::Browser,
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

/// The wording of a capability for the "your permissions" list (key `cap.<id>`, dots written as underscores).
pub(super) fn capability_label(l: L, id: &str) -> &'static str {
    let key = format!("cap.{}", id.replace('.', "_"));
    if super::i18n::has(l.vi, &key) {
        l.m(&key)
    } else {
        l.m("cap.other")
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
    // A digest is one line per event and already bounded; cutting it here would hide events without a word.
    let rest = if kind == "digest" { usize::MAX } else { 12 };
    for line in lines.take(rest) {
        html.push('\n');
        html.push_str(&esc(line, 300));
    }
    let mut v = View::new(html);
    let target = match kind {
        "approval.pending" => Some((Screen::Approvals, "🛡", l.m("ui.approvals"))),
        "operation.failed" if can(Screen::Activity(None).capability()) => {
            Some((Screen::Activity(None), "📜", l.m("ui.call_history")))
        }
        "operation.failed" => Some((Screen::Recent, "🕘", l.m("ui.recent_calls"))),
        "workspace.changed" => Some((Screen::Workspace, "📁", l.m("ui.workspace"))),
        "gateway.connection" | "digest" => Some((Screen::Status, "📊", l.m("control.status"))),
        "agent.task" => Some((Screen::Runs(0), "🤖", l.m("ui.subagents"))),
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
        row.push(InlineButton::callback(l.m("ui.pause_1_h"), "y:1h"));
    }
    v.rows.push(row);
    v
}

#[cfg(test)]
mod tests {
    use super::*;

    const RUN: &str = "sub-0123456789abcdef0123456789abcdef";

    fn every_screen() -> Vec<Screen> {
        vec![
            Screen::Home,
            Screen::Status,
            Screen::Workspace,
            Screen::Runs(0),
            Screen::Runs(7),
            Screen::Run(RUN.into()),
            Screen::Operations,
            Screen::Operation("op-1234-5678".into()),
            Screen::Permissions,
            Screen::Browser,
            Screen::Activity(None),
            Screen::Activity(Some(123_456_789_012)),
            Screen::Call("sp-0123456789abcdef0123456789abcdef".into()),
            Screen::Payload("sp-0123456789abcdef0123456789abcdef".into(), 'o', 262_144),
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
    fn every_command_and_supported_capability_has_wording_in_both_languages() {
        for vi in [false, true] {
            for c in COMMANDS {
                assert!(
                    super::super::i18n::has(vi, &format!("cmd.{}.title", c.name)),
                    "{}",
                    c.name
                );
                assert!(
                    super::super::i18n::has(vi, &format!("cmd.{}.how", c.name)),
                    "{}",
                    c.name
                );
            }
            for c in super::super::registry::CAPABILITIES
                .iter()
                .filter(|c| c.supported)
            {
                let key = format!("cap.{}", c.id.replace('.', "_"));
                assert!(super::super::i18n::has(vi, &key), "{key}");
            }
        }
        // Keys built from a table are all used: nothing in cmd.* or cap.* is left over.
        let known: std::collections::BTreeSet<String> = COMMANDS
            .iter()
            .flat_map(|c| {
                [
                    format!("cmd.{}.title", c.name),
                    format!("cmd.{}.how", c.name),
                ]
            })
            .chain(
                super::super::registry::CAPABILITIES
                    .iter()
                    .map(|c| format!("cap.{}", c.id.replace('.', "_"))),
            )
            .chain(["cap.other".to_owned()])
            .collect();
        for key in
            super::super::i18n::keys().filter(|k| k.starts_with("cmd.") || k.starts_with("cap."))
        {
            assert!(
                known.contains(&key),
                "{key} is not used by any command or capability"
            );
        }
    }

    #[test]
    fn screens_survive_the_callback_codec_and_fit_telegrams_limit() {
        for s in every_screen() {
            assert_eq!(Screen::decode(&s.encode()), Some(s.clone()), "{s:?}");
            assert!(s.go().len() <= 64 && s.open().len() <= 64, "{s:?}");
        }
        // The longest id that may travel still fits.
        assert!(Screen::Run("a".repeat(44)).go().len() <= 64);
        assert!(Screen::Payload("a".repeat(44), 'e', 9_999_999).go().len() <= 64);
        assert!(Screen::Call("a".repeat(44)).go().len() <= 64);
    }

    #[test]
    fn a_run_is_named_by_its_title_and_the_end_of_its_id() {
        assert_eq!(run_name(None, RUN, 40), "…89abcdef");
        assert_eq!(run_name(Some(" \n"), RUN, 40), "…89abcdef");
        assert_eq!(
            run_name(Some("Fix\nthe parser"), RUN, 40),
            "Fix the parser (…89abcdef)"
        );
        assert_eq!(run_tail("missing"), "missing");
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
            // The screen of provider sign-ins is gone; its buttons may still be in a chat.
            "pv",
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
            assert!(
                (3..=256).contains(&c.title(false).chars().count()),
                "{}",
                c.name
            );
            assert!(
                (3..=256).contains(&c.title(true).chars().count()),
                "{}",
                c.name
            );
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
