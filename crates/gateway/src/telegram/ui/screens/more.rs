//! Screens that mirror the rest of the Control Center: operation detail, the call history with masked payloads, the
//! permission mode, browser sessions and provider sign-ins. All of them show metadata or text that was masked
//! when it was captured; none shows an address, a token, a path of the workspace or the arguments of a call.

use super::*;
use crate::telegram::Control;
use crate::telegram::approvals::hidden;

/// Escaped characters of one page of a payload (Telegram's limit is 4096 for the whole message).
const PAYLOAD_BUDGET: usize = 3300;
/// Calls on one page of the history.
const CALLS_PER_PAGE: usize = 8;

// ------------------------------------------------------------------------------------- operation

pub(super) async fn operation(ctx: &Ctx<'_>, id: &str) -> View {
    let l = ctx.l;
    let found = ctx
        .hub
        .telegram_operations()
        .await
        .and_then(|ops| ops.items.into_iter().find(|i| i["id"].as_str() == Some(id)));
    let mut v;
    match found {
        None => {
            v = View::new(format!(
                "<b>⚙️ {}</b>\n{}",
                l.m("screen.operation"),
                l.m("screen.it_is_no_longer_listed_it")
            ));
        }
        Some(op) => {
            let started = op["startedAt"]
                .as_i64()
                .filter(|t| *t > 0)
                .map(|t| ago(l, ctx.now - t))
                .unwrap_or_default();
            let yes_no = |b: bool| {
                if b {
                    l.m("screen.yes")
                } else {
                    l.m("screen.no_2")
                }
            };
            let mut html = format!(
                "<b>⚙️ {}</b>\n<blockquote>{}</blockquote>\n",
                esc(op["kind"].as_str().unwrap_or("operation"), 20),
                esc(op["summary"].as_str().unwrap_or(""), 120)
            );
            html.push_str(&format!(
                "{}: <b>{}</b>\n",
                l.m("screen.state"),
                esc(&op["state"].as_str().unwrap_or("?").replace('_', " "), 24)
            ));
            if let Some(tool) = op["tool"].as_str().filter(|t| !t.is_empty()) {
                html.push_str(&format!("{}: {}\n", l.m("screen.tool"), esc(tool, 40)));
            }
            if let Some(via) = op["ingress"].as_str().filter(|t| !t.is_empty()) {
                html.push_str(&format!("{}: {}\n", l.m("screen.via"), esc(via, 24)));
            }
            if !started.is_empty() {
                html.push_str(&format!("{}: {started}\n", l.m("screen.started")));
            }
            if let Some(ms) = op["durationMs"].as_i64() {
                html.push_str(&format!("{}: {}\n", l.m("screen.running_for"), span(l, ms)));
            }
            html.push_str(&format!(
                "{}: {}\n",
                l.m("screen.changes_things"),
                yes_no(op["effectful"] == true)
            ));
            html.push_str(&stamp(ctx));
            v = View::new(html);
            if ctx.can("operations.stop")
                && (op["cancellable"] == true || op["terminable"] == true)
                && let Some(tok) = ctx.button_data(
                    &Screen::Operation(id.to_owned()),
                    Act::StopSelect(Target::Operation(id.to_owned())),
                )
            {
                v.rows
                    .push(vec![btn(l.m("screen.stop_2"), tok).styled("danger")]);
            }
        }
    }
    v.rows.push(vec![btn(
        l.m("screen.operations_3"),
        Screen::Operations.go(),
    )]);
    footer(&mut v, ctx, &Screen::Operation(id.to_owned()));
    v
}

// ----------------------------------------------------------------------------------- permissions

fn mode_word(l: L, id: &str) -> String {
    match id {
        "read_only" => l.m("screen.read_only").into(),
        "ask" => l.m("screen.ask").into(),
        "auto_execute" => l.m("screen.auto_execute").into(),
        "trusted_workspace" => l.m("screen.trusted_workspace").into(),
        "full_control" => l.m("screen.full_control").into(),
        other => esc(&other.replace('_', " "), 24),
    }
}

pub(super) fn permissions(ctx: &Ctx<'_>) -> View {
    let l = ctx.l;
    let p = ctx.hub.telegram_policy();
    let mut html = format!("<b>🔒 {}</b>\n", l.m("screen.permissions"));
    match ctx.hub.telegram_workspace() {
        Some((name, _)) => html.push_str(&format!("📁 {}\n", esc(&name, 60))),
        None => html.push_str(&format!(
            "{}\n",
            l.m("screen.no_workspace_is_active_this_is")
        )),
    }
    html.push_str(&format!(
        "<blockquote>{}: <b>{}</b></blockquote>\n",
        l.m("screen.mode"),
        mode_word(l, p["mode"].as_str().unwrap_or(""))
    ));
    let kinds = [
        ("read", "perm_kind.read"),
        ("write", "perm_kind.write"),
        ("execute", "perm_kind.execute"),
        ("network", "perm_kind.network"),
        ("control", "perm_kind.control"),
    ];
    for (key, label) in kinds {
        let verdict = match p["effective"][key].as_str().unwrap_or("") {
            "allow" | "auto" => l.m("screen.automatic"),
            "ask" => l.m("screen.asks_you"),
            "deny" => l.m("screen.refused"),
            _ => "?",
        };
        html.push_str(&format!("• {}: {verdict}\n", l.m(label)));
    }
    html.push_str(&format!(
        "\n{}: <b>{}</b>\n",
        l.m("screen.session_grants_in_force"),
        ctx.hub.grants.len()
    ));
    html.push_str(&format!(
        "<i>{}</i>",
        l.m("screen.the_mode_is_changed_in_vs")
    ));
    html.push_str(&stamp(ctx));
    let mut v = View::new(html);
    footer(&mut v, ctx, &Screen::Permissions);
    v
}

// --------------------------------------------------------------------------------------- browser

fn adapter_word(l: L, state: &str) -> String {
    match state {
        "available" => l.m("screen.ready").into(),
        "unavailable" => l.m("screen.unavailable").into(),
        "unsupported" => l.m("screen.unsupported").into(),
        "disabled" => l.m("screen.off").into(),
        "requires_user_action" => l.m("screen.needs_you_in_vs_code").into(),
        other => esc(&other.replace('_', " "), 24),
    }
}

pub(super) async fn browser(ctx: &Ctx<'_>) -> View {
    let l = ctx.l;
    let s = ctx.hub.telegram_browser().await;
    let mut html = format!("<b>🌐 {}</b>\n", l.m("screen.browser"));
    html.push_str(&format!(
        "{}: <b>{}</b>\n",
        l.m("screen.chosen_backend"),
        esc(s["backend"].as_str().unwrap_or("?"), 20)
    ));
    for a in s["adapters"].as_array().into_iter().flatten() {
        html.push_str(&format!(
            "• {}: {}\n",
            esc(a["adapter"].as_str().unwrap_or("?"), 20),
            adapter_word(l, a["state"].as_str().unwrap_or("?"))
        ));
    }
    let sessions = s["sessions"].as_array().cloned().unwrap_or_default();
    html.push_str(&format!(
        "\n<b>{}</b>: {}\n",
        l.m("screen.sessions"),
        sessions.len()
    ));
    for x in sessions.iter().take(LIST_MAX) {
        let used = x["lastUsedMs"]
            .as_i64()
            .map(|t| ago(l, ctx.now - t))
            .unwrap_or_default();
        let owner = x["provider"]
            .as_str()
            .filter(|p| !p.is_empty())
            .map(|p| format!(" · {}", esc(p, 24)))
            .unwrap_or_default();
        html.push_str(&format!(
            "• {} · {}{owner} · {used}\n",
            esc(x["adapter"].as_str().unwrap_or("?"), 16),
            esc(x["status"].as_str().unwrap_or("?"), 20)
        ));
    }
    if sessions.len() > LIST_MAX {
        html.push_str(&format!(
            "<i>{} {}</i>\n",
            sessions.len() - LIST_MAX,
            l.m("screen.more_not_shown")
        ));
    }
    html.push_str(&format!(
        "\n<i>{}</i>",
        l.m("screen.states_only_no_addresses_or_page")
    ));
    html.push_str(&stamp(ctx));
    let mut v = View::new(html);
    if ctx.can("browser.control") {
        let mut row = Vec::new();
        if let Some(tok) =
            ctx.button_data(&Screen::Browser, Act::ControlConfirm(Control::BrowserTest))
        {
            row.push(btn(l.m("screen.test_backend"), tok));
        }
        if !sessions.is_empty()
            && let Some(tok) =
                ctx.button_data(&Screen::Browser, Act::ControlSelect(Control::BrowserClose))
        {
            row.push(
                btn(
                    format!("{} ({})", l.m("screen.close_all"), sessions.len()),
                    tok,
                )
                .styled("danger"),
            );
        }
        v.rows.push(row);
    }
    footer(&mut v, ctx, &Screen::Browser);
    v
}

// ------------------------------------------------------------------------------------- providers

fn provider_word(l: L, status: &str) -> String {
    match status {
        "connected" => l.m("screen.signed_in").into(),
        "not_connected" => l.m("screen.not_signed_in").into(),
        "checking" => l.m("screen.checking").into(),
        "expired" | "stale" => l.m("screen.needs_a_check").into(),
        other => esc(&other.replace('_', " "), 24),
    }
}

pub(super) async fn providers(ctx: &Ctx<'_>) -> View {
    let l = ctx.l;
    let list = ctx.hub.telegram_accounts().await;
    let items = list["providers"].as_array().cloned().unwrap_or_default();
    let mut html = format!("<b>🔑 {}</b>\n", l.m("screen.provider_sign_ins"));
    if items.is_empty() {
        html.push_str(l.m("screen.no_providers"));
    }
    let mut buttons = Vec::new();
    for p in &items {
        let name = esc(p["name"].as_str().unwrap_or("?"), 40);
        let status = p["status"].as_str().unwrap_or("?");
        let verified = p["lastVerifiedAt"]
            .as_i64()
            .map(|t| format!(" · {} {}", l.m("screen.checked"), ago(l, ctx.now - t)))
            .unwrap_or_default();
        let tab = if p["loginTabOpen"] == true {
            format!(" · {}", l.m("screen.sign_in_tab_open"))
        } else {
            String::new()
        };
        html.push_str(&format!(
            "• <b>{name}</b> — {}{verified}{tab}\n",
            provider_word(l, status)
        ));
        if ctx.can("providers.control")
            && let Some(id) = p["id"].as_str()
        {
            if let Some(tok) = ctx.button_data(
                &Screen::Providers,
                Act::ControlConfirm(Control::ProviderVerify(id.to_owned())),
            ) {
                buttons.push(btn(
                    format!(
                        "✔ {} {}",
                        l.m("screen.verify"),
                        sanitize_display(p["name"].as_str().unwrap_or(id), 16)
                    ),
                    tok,
                ));
            }
            if status == "connected"
                && let Some(tok) = ctx.button_data(
                    &Screen::Providers,
                    Act::ControlSelect(Control::ProviderDisconnect(id.to_owned())),
                )
            {
                buttons.push(
                    btn(
                        format!(
                            "⛓ {} {}",
                            l.m("screen.disconnect"),
                            sanitize_display(p["name"].as_str().unwrap_or(id), 16)
                        ),
                        tok,
                    )
                    .styled("danger"),
                );
            }
        }
    }
    html.push_str(&format!(
        "\n<i>{}</i>",
        l.m("screen.signing_in_is_done_by_a")
    ));
    html.push_str(&stamp(ctx));
    let mut v = View::new(html);
    v.grid(buttons);
    footer(&mut v, ctx, &Screen::Providers);
    v
}

// ------------------------------------------------------------------------------------- activity

fn status_icon(status: &str) -> &'static str {
    match status {
        "completed" => "✅",
        "failed" => "❌",
        "denied" => "🚫",
        "cancelled" => "⏹",
        "unknown" => "❓",
        "received" | "awaiting_approval" | "dispatched" | "running" => "⏳",
        _ => "•",
    }
}

pub(super) async fn activity(ctx: &Ctx<'_>, cursor: Option<u64>) -> View {
    let l = ctx.l;
    let mut html = format!("<b>📜 {}</b>\n", l.m("ui.call_history"));
    let mut v;
    match ctx.hub.telegram_calls(cursor, CALLS_PER_PAGE).await {
        None => {
            html.push_str(l.m("screen.the_call_history_is_not_available"));
            html.push_str(&stamp(ctx));
            v = View::new(html);
        }
        Some(page) => {
            let counts = &page["counts"];
            html.push_str(&format!(
                "<blockquote>{} {} · {} {} · {} {}</blockquote>\n",
                counts["all"],
                l.m("screen.calls"),
                counts["failed"],
                l.m("screen.failed_2"),
                counts["running"],
                l.m("screen.running"),
            ));
            let calls = page["calls"].as_array().cloned().unwrap_or_default();
            if calls.is_empty() {
                html.push_str(l.m("screen.no_calls_recorded"));
            }
            let mut buttons = Vec::new();
            for (n, c) in calls.iter().enumerate() {
                let status = c["status"].as_str().unwrap_or("?");
                let age = c["startedMs"]
                    .as_i64()
                    .map(|t| ago(l, ctx.now - t))
                    .unwrap_or_default();
                let tool = c["tool"].as_str().unwrap_or("?");
                html.push_str(&format!(
                    "{}. {} <b>{}</b> · {} ms · {age}\n",
                    n + 1,
                    status_icon(status),
                    esc(tool, 40),
                    c["durationMs"].as_u64().unwrap_or(0),
                ));
                if let Some(id) = c["spanId"].as_str().filter(|i| id_fits(i)) {
                    buttons.push(btn(
                        format!(
                            "{}. {} {}",
                            n + 1,
                            status_icon(status),
                            sanitize_display(tool, 20)
                        ),
                        Screen::Call(id.to_owned()).go(),
                    ));
                }
            }
            html.push_str(&format!(
                "\n<i>{}</i>",
                l.m("screen.open_a_call_to_read_its")
            ));
            html.push_str(&stamp(ctx));
            v = View::new(html);
            v.grid(buttons);
            let mut nav = Vec::new();
            if cursor.is_some() {
                nav.push(btn(l.m("screen.newest"), Screen::Activity(None).go()));
            }
            if let Some(next) = page["nextCursor"].as_u64() {
                nav.push(btn(l.m("screen.older"), Screen::Activity(Some(next)).go()));
            }
            v.rows.push(nav);
        }
    }
    footer(&mut v, ctx, &Screen::Activity(cursor));
    v
}

pub(super) async fn call(ctx: &Ctx<'_>, id: &str) -> View {
    let l = ctx.l;
    let here = Screen::Call(id.to_owned());
    let Some(data) = ctx.hub.telegram_trace_call(id).await else {
        let mut v = View::new(format!(
            "<b>📜 {}</b>\n{}",
            l.m("screen.call"),
            l.m("screen.this_call_is_no_longer_in")
        ));
        v.rows.push(vec![btn(
            l.m("screen.history"),
            Screen::Activity(None).go(),
        )]);
        footer(&mut v, ctx, &here);
        return v;
    };
    let c = &data["call"];
    let status = c["status"].as_str().unwrap_or("?");
    let mut html = format!(
        "<b>{} {}</b>\n",
        status_icon(status),
        esc(c["tool"].as_str().unwrap_or("?"), 40)
    );
    if let Some(s) = c["summary"].as_str().filter(|s| !s.is_empty()) {
        html.push_str(&format!("<blockquote>{}</blockquote>\n", esc(s, 160)));
    }
    let mut fact = |key: &str, value: String| {
        if !value.is_empty() {
            html.push_str(&format!("{}: {value}\n", l.m(key)));
        }
    };
    fact("call_fact.status", esc(&status.replace('_', " "), 24));
    if let Some(o) = c["outcome"]
        .as_str()
        .filter(|o| *o != "ok" && !o.is_empty())
    {
        fact("call_fact.outcome", esc(o, 32));
    }
    fact(
        "call_fact.kind",
        esc(c["category"].as_str().unwrap_or(""), 16),
    );
    fact(
        "call_fact.via",
        esc(c["ingress"].as_str().unwrap_or(""), 24),
    );
    fact(
        "call_fact.approval",
        esc(c["approval"].as_str().unwrap_or(""), 16),
    );
    fact("call_fact.mode", esc(c["mode"].as_str().unwrap_or(""), 24));
    if let Some(ms) = c["durationMs"].as_u64() {
        fact("call_fact.duration", format!("{ms} ms"));
    }
    if let Some(t) = c["startedMs"].as_i64() {
        fact("call_fact.started", ago(l, ctx.now - t));
    }
    let children = data["children"].as_array().map_or(0, Vec::len);
    if children > 0 {
        fact("call_fact.nested_calls", children.to_string());
    }
    html.push_str(&stamp(ctx));
    let mut v = View::new(html);
    let mut row = Vec::new();
    for p in data["payloads"].as_array().into_iter().flatten() {
        let (kind, label) = match p["kind"].as_str() {
            Some("input") => ('i', "payload_button.input"),
            Some("output") => ('o', "payload_button.output"),
            Some("error") => ('e', "payload_button.error"),
            _ => continue,
        };
        row.push(btn(
            format!("{} · {} B", l.m(label), p["bytes"].as_u64().unwrap_or(0)),
            Screen::Payload(id.to_owned(), kind, 0).go(),
        ));
    }
    v.grid(row);
    v.rows.push(vec![btn(
        l.m("screen.history"),
        Screen::Activity(None).go(),
    )]);
    footer(&mut v, ctx, &here);
    v
}

/// Takes characters of `text` while their escaped form stays within `budget`, dropping terminal colour codes and
/// writing control and bidirectional characters out. Returns the escaped text and how many bytes of `text` it used.
fn fit(text: &str, budget: usize) -> (String, usize) {
    let mut out = String::new();
    let (mut len, mut used) = (0usize, 0usize);
    // 0: text, 1: after ESC, 2: inside a CSI sequence.
    let mut state = 0u8;
    for c in text.chars() {
        match (state, c) {
            (0, '\u{1b}') => {
                state = 1;
                used += c.len_utf8();
                continue;
            }
            (1, '[') => {
                state = 2;
                used += c.len_utf8();
                continue;
            }
            (2, '\u{40}'..='\u{7e}') => {
                state = 0;
                used += c.len_utf8();
                continue;
            }
            (2, _) => {
                used += c.len_utf8();
                continue;
            }
            (1, _) => state = 0,
            _ => {}
        }
        let piece = if hidden(c) {
            format!("\\u{{{:04X}}}", c as u32)
        } else {
            codemcp_telegram::format::html_escape(c.encode_utf8(&mut [0; 4]))
        };
        if len + piece.len() > budget {
            break;
        }
        out.push_str(&piece);
        len += piece.len();
        used += c.len_utf8();
    }
    (out, used)
}

pub(super) async fn payload(ctx: &Ctx<'_>, id: &str, kind: char, offset: u64) -> View {
    let l = ctx.l;
    let here = Screen::Payload(id.to_owned(), kind, offset);
    let (name, icon, label) = match kind {
        'i' => ("input", "📥", "payload_name.input"),
        'o' => ("output", "📤", "payload_name.output"),
        _ => ("error", "⚠️", "payload_name.error"),
    };
    let mut v;
    match ctx.hub.telegram_payload(id, name, offset).await {
        None => {
            v = View::new(format!(
                "<b>{icon} {}</b>\n{}",
                l.m(label),
                l.m("screen.nothing_is_stored_for_this_it")
            ));
        }
        Some(page) => {
            let text = page["text"].as_str().unwrap_or("");
            let total = page["totalBytes"].as_u64().unwrap_or(0);
            let (shown, used) = fit(text, PAYLOAD_BUDGET);
            let end = offset + used as u64;
            let mut html = format!(
                "<b>{icon} {}</b> · {offset}–{end} / {total} B\n",
                l.m(label)
            );
            if shown.is_empty() {
                html.push_str(&format!("<i>{}</i>\n", l.m("screen.nothing_to_show")));
            } else {
                html.push_str(&format!("<pre>{shown}</pre>\n"));
            }
            let masked = page["redactions"].as_u64().unwrap_or(0);
            html.push_str(&format!(
                "<i>{} {masked} {}</i>",
                l.m("screen.secrets_were_masked_when_this_was"),
                l.m("screen.places")
            ));
            html.push_str(&stamp(ctx));
            v = View::new(html);
            let mut nav = Vec::new();
            if offset > 0 {
                nav.push(btn(
                    l.m("screen.start"),
                    Screen::Payload(id.to_owned(), kind, 0).go(),
                ));
            }
            if used > 0 && end < total {
                nav.push(btn(
                    l.m("screen.next"),
                    Screen::Payload(id.to_owned(), kind, end).go(),
                ));
            }
            v.rows.push(nav);
        }
    }
    v.rows.push(vec![btn(
        l.m("screen.call_2"),
        Screen::Call(id.to_owned()).go(),
    )]);
    footer(&mut v, ctx, &here);
    v
}

#[cfg(test)]
mod tests {
    use super::fit;

    #[test]
    fn colour_codes_vanish_and_hidden_characters_are_written_out() {
        let (shown, used) = fit("\u{1b}[31mred\u{1b}[0m \u{202E}x<", 100);
        assert_eq!(shown, "red \\u{202E}x&lt;");
        assert_eq!(used, "\u{1b}[31mred\u{1b}[0m \u{202E}x<".len());
    }

    #[test]
    fn a_page_stops_before_its_escaped_form_overflows() {
        let text = "<".repeat(100);
        let (shown, used) = fit(&text, 40);
        assert_eq!(shown.len(), 40);
        assert_eq!(used, 10);
    }
}
