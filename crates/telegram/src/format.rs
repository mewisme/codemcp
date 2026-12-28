//! Safe text helpers and fixed bot reply templates.
//!
//! Every template is plain text (sent without a `parse_mode`) and never embeds attacker-controlled
//! content. English is the default; Vietnamese is used when the user's `language_code` starts with `vi`.

/// Telegram's hard limit for the text of one message.
pub const MAX_MESSAGE_CHARS: usize = 4096;

/// Escapes text for Telegram `parse_mode=HTML` (`&`, `<`, `>`, `"`).
#[must_use]
pub fn html_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            c => out.push(c),
        }
    }
    out
}

fn is_invisible(c: char) -> bool {
    matches!(
        c,
        '\u{00AD}'
            | '\u{061C}'
            | '\u{180E}'
            | '\u{200B}'..='\u{200F}'
            | '\u{202A}'..='\u{202E}'
            | '\u{2060}'..='\u{2064}'
            | '\u{2066}'..='\u{206F}'
            | '\u{FEFF}'
            | '\u{FFF9}'..='\u{FFFB}'
    )
}

/// Makes remote-controlled text safe to display: control characters, bidi overrides and zero-width
/// characters are removed, whitespace runs collapse to one space, the result is trimmed and cut to at
/// most `max_chars` characters on a character boundary.
#[must_use]
pub fn sanitize_display(s: &str, max_chars: usize) -> String {
    let mut out = String::new();
    let mut count = 0usize;
    let mut pending_space = false;
    for c in s.chars() {
        if c.is_whitespace() {
            pending_space = true;
            continue;
        }
        if c.is_control() || is_invisible(c) {
            continue;
        }
        if pending_space && !out.is_empty() {
            if count + 1 > max_chars {
                break;
            }
            out.push(' ');
            count += 1;
        }
        pending_space = false;
        if count + 1 > max_chars {
            break;
        }
        out.push(c);
        count += 1;
    }
    out.truncate(out.trim_end().len());
    out
}

/// Shortens `text` to at most `max` characters, ending with `…` when something was cut.
#[must_use]
pub fn truncate(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_owned();
    }
    if max == 0 {
        return String::new();
    }
    let mut out: String = text.chars().take(max - 1).collect();
    out.push('…');
    out
}

/// Byte index at which a trailing, unterminated HTML entity (`&amp` without `;`) starts.
fn dangling_entity_start(prefix: &str) -> Option<usize> {
    let tail_start = prefix.len().saturating_sub(10);
    let tail_start = (tail_start..=prefix.len()).find(|i| prefix.is_char_boundary(*i))?;
    let tail = &prefix[tail_start..];
    let amp = tail.rfind('&')?;
    if tail[amp..].contains(';') {
        return None;
    }
    Some(tail_start + amp)
}

/// Splits `text` into chunks of at most `max` characters, preferring line then space boundaries and never
/// cutting inside an HTML entity such as `&amp;`.
#[must_use]
pub fn split_message(text: &str, max: usize) -> Vec<String> {
    let max = max.max(1);
    let mut out = Vec::new();
    let mut rest = text;
    while !rest.is_empty() {
        let Some((window_end, _)) = rest.char_indices().nth(max) else {
            out.push(rest.to_owned());
            break;
        };
        let window = &rest[..window_end];
        let mut cut = window
            .rfind('\n')
            .filter(|i| *i > 0)
            .map(|i| i + 1)
            .or_else(|| window.rfind(' ').filter(|i| *i > 0).map(|i| i + 1))
            .unwrap_or(window_end);
        if let Some(amp) = dangling_entity_start(&rest[..cut])
            && amp > 0
        {
            cut = amp;
        }
        out.push(rest[..cut].to_owned());
        rest = &rest[cut..];
    }
    out
}

/// The plain-text reading of a message built from the tags the bot uses: tags removed, entities decoded. Used
/// only when Telegram refuses the markup, so the person still gets the words.
#[must_use]
pub fn strip_html(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let mut in_tag = false;
    for c in html.chars() {
        match c {
            '<' => in_tag = true,
            '>' if in_tag => in_tag = false,
            c if !in_tag => out.push(c),
            _ => {}
        }
    }
    out.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&amp;", "&")
}

/// Whether `lang` selects Vietnamese (any `vi*` code); everything else is English.
#[must_use]
pub fn is_vi(lang: Option<&str>) -> bool {
    lang.and_then(|l| l.get(..2))
        .is_some_and(|l| l.eq_ignore_ascii_case("vi"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn escapes_html() {
        assert_eq!(html_escape("a<b>&\"c\""), "a&lt;b&gt;&amp;&quot;c&quot;");
    }

    #[test]
    fn a_language_code_of_any_shape_selects_a_language() {
        for vi in ["vi", "VI-vn", "vi_VN"] {
            assert!(is_vi(Some(vi)), "{vi}");
        }
        for other in ["", "v", "é", "aé", "vé", "日本", "en"] {
            assert!(!is_vi(Some(other)), "{other}");
        }
        assert!(!is_vi(None));
    }

    #[test]
    fn sanitize_strips_hostile_characters() {
        let s = "  Al\u{202E}ice\u{200B}\n\t Smith\u{0007} ";
        assert_eq!(sanitize_display(s, 64), "Alice Smith");
        assert_eq!(sanitize_display("héllo wörld", 7), "héllo w");
        assert_eq!(sanitize_display("ab   ", 3), "ab");
        assert_eq!(sanitize_display("\u{200B}\u{202E}", 8), "");
        assert_eq!(sanitize_display("abc", 0), "");
    }

    #[test]
    fn truncate_is_char_safe() {
        assert_eq!(truncate("héllo", 10), "héllo");
        assert_eq!(truncate("héllo wörld", 5), "héll…");
        assert_eq!(truncate("abc", 0), "");
    }

    #[test]
    fn split_prefers_lines_and_bounds_chunks() {
        let text = format!("{}\n{}", "a".repeat(10), "b".repeat(10));
        let parts = split_message(&text, 15);
        assert_eq!(parts, vec![format!("{}\n", "a".repeat(10)), "b".repeat(10)]);
        assert_eq!(parts.concat(), text);
    }

    #[test]
    fn split_never_cuts_inside_an_entity() {
        let text = "x".repeat(8) + &"&amp;".repeat(6);
        for max in 5..20 {
            let parts = split_message(&text, max);
            assert_eq!(parts.concat(), text);
            for p in &parts {
                assert!(p.chars().count() <= max, "{p:?} > {max}");
                let amps = p.matches('&').count();
                let semis = p.matches(';').count();
                assert_eq!(amps, semis, "cut entity in {p:?} (max {max})");
            }
        }
    }

    #[test]
    fn split_hard_cuts_without_boundaries_and_handles_multibyte() {
        let text = "é".repeat(25);
        let parts = split_message(&text, 10);
        assert_eq!(parts.len(), 3);
        assert_eq!(parts.concat(), text);
        assert!(split_message("", 10).is_empty());
    }
}
