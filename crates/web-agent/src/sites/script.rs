//! Helpers shared by the page-script builders of every site: the visibility prelude, JavaScript string literals and
//! one-pass `__KEY__` substitution.

/// The visibility helper every script starts with.
const PRELUDE: &str = r#"const visible=(el)=>{if(!el||!el.isConnected)return false;for(let n=el;n;n=n.parentElement){if(n.hidden||n.hasAttribute('inert')||n.getAttribute('aria-hidden')==='true')return false;const s=getComputedStyle(n);if(s.display==='none'||s.visibility==='hidden'||s.opacity==='0')return false;}const r=el.getBoundingClientRect();return r.width>0||r.height>0;};"#;

/// A JavaScript string literal for `value`.
pub(crate) fn js(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "\"\"".to_owned())
}

/// Substitutes `__KEY__` tokens in one pass, so substituted text (a prompt, say) is never itself scanned for tokens.
pub(crate) fn render(template: &str, args: &[(&str, String)]) -> String {
    let tokens: Vec<(String, &String)> =
        args.iter().map(|(k, v)| (format!("__{k}__"), v)).collect();
    let mut out = String::with_capacity(template.len() + 512);
    let mut rest = template;
    'scan: while !rest.is_empty() {
        if rest.starts_with("__") {
            for (token, value) in &tokens {
                if let Some(after) = rest.strip_prefix(token.as_str()) {
                    out.push_str(value);
                    rest = after;
                    continue 'scan;
                }
            }
        }
        let n = rest.chars().next().map_or(1, char::len_utf8);
        out.push_str(&rest[..n]);
        rest = &rest[n..];
    }
    out
}

/// The `PRELUDE` argument every script template takes.
pub(crate) fn prelude() -> (&'static str, String) {
    ("PRELUDE", PRELUDE.to_owned())
}

/// The script that allows a provider permission prompt (answer: [`crate::ApproveResult`]); `assistant_turn` is the
/// site's selector for an assistant turn.
pub(crate) fn approve_js(assistant_turn: &str) -> String {
    render(
        include_str!("approve.js"),
        &[prelude(), ("ASSISTANT_TURN", js(assistant_turn))],
    )
}

/// Whether `s` still holds an unrendered `__UPPER` placeholder (for tests).
#[cfg(test)]
pub(crate) fn has_placeholder(s: &str) -> bool {
    let b = s.as_bytes();
    (0..b.len().saturating_sub(3))
        .any(|i| b[i] == b'_' && b[i + 1] == b'_' && b[i + 2].is_ascii_uppercase())
}
