//! The scripts that read and operate ChatGPT's page, and the typed answers they return. The JavaScript lives in
//! `js/*.js` (ported verbatim from the reference implementation, with `__NAME__` placeholders); all of it is built
//! here from `selectors.rs`. Scripts only ever act on exactly-one-match elements and throw on ambiguity.

use super::selectors as sel;
use serde::{Deserialize, Serialize};

/// The visibility helper every script starts with.
const PRELUDE: &str = r#"const visible=(el)=>{if(!el||!el.isConnected)return false;for(let n=el;n;n=n.parentElement){if(n.hidden||n.hasAttribute('inert')||n.getAttribute('aria-hidden')==='true')return false;const s=getComputedStyle(n);if(s.display==='none'||s.visibility==='hidden'||s.opacity==='0')return false;}const r=el.getBoundingClientRect();return r.width>0||r.height>0;};"#;

const SURFACE: &str = include_str!("js/surface.js");
const CONTROLS: &str = include_str!("js/controls.js");
const MENTIONS: &str = include_str!("js/mentions.js");
const MENU: &str = include_str!("js/menu.js");
const SEND: &str = include_str!("js/send.js");
const STOP: &str = include_str!("js/stop.js");
const ONBOARDING: &str = include_str!("js/onboarding.js");
const AUTH: &str = include_str!("js/auth.js");
const CLEAR: &str = include_str!("js/clear.js");
const CHALLENGE: &str = include_str!("js/challenge.js");

/// A JavaScript string literal for `value`.
fn js(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "\"\"".to_owned())
}

/// Substitutes `__KEY__` tokens in one pass, so substituted text (a prompt, say) is never itself scanned for tokens.
fn render(template: &str, args: &[(&str, String)]) -> String {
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

fn prelude() -> (&'static str, String) {
    ("PRELUDE", PRELUDE.to_owned())
}

/// What the page looks like right now.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub(crate) struct Snapshot {
    pub origin: String,
    pub temporary_chat: bool,
    pub composer_count: usize,
    pub user_turns: usize,
    pub assistant_turns: usize,
    pub latest_assistant_text: String,
    pub completion_action_visible: bool,
    pub generating: bool,
    pub tool_active: bool,
    pub rate_limited: bool,
    pub session_expired: bool,
    pub upstream_error: bool,
}

/// Account name and email as shown by the session endpoint. Bounded, never persisted by this crate.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct AccountSummary {
    /// Display name (at most 160 characters).
    pub name: String,
    /// Email address (at most 320 characters).
    pub email: String,
}

impl AccountSummary {
    pub(crate) fn bounded(self) -> Self {
        Self {
            name: self.name.trim().chars().take(160).collect(),
            email: self.email.trim().chars().take(320).collect(),
        }
    }
}

/// Server-side proof of a signed-in session plus the surface facts the probe could see.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub(crate) struct AuthEvidence {
    pub origin_ok: bool,
    pub temporary_chat: bool,
    pub authenticated: bool,
    /// The session endpoint answered definitively (JSON, or 401/403).
    pub auth_known: bool,
    pub composer: bool,
    pub account: Option<AccountSummary>,
}

impl AuthEvidence {
    pub(crate) fn ready(&self) -> bool {
        self.origin_ok && self.temporary_chat && self.authenticated && self.composer
    }
}

/// Answer of the human-verification / login probe.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub(crate) struct ChallengeProbe {
    pub challenge: bool,
    pub login: bool,
}

/// Result of the model / effort controls script.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub(crate) struct ControlResult {
    pub model_verified: bool,
    pub effort_supported: bool,
    pub effort_verified: bool,
}

/// Names (never contents) of the attributes of one composer element that looked like a connector mention.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct MentionAttrs {
    /// Tag name.
    pub tag: String,
    /// Attribute NAMES present on the element (bounded).
    pub attributes: Vec<String>,
    /// The attribute names the connector matched on (`app-mention-display-name`, `data-keyword`, `aria-label`,
    /// `data-id`); empty for a candidate that did not match.
    pub matched_on: Vec<String>,
}

/// What the composer holds: its text without the connector chip, and the chips it contains.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub(crate) struct MentionState {
    pub text: String,
    /// Structured mention chips of any connector.
    pub mention_count: usize,
    /// 1 when there is exactly one chip and it is the configured connector (name, and app id when given).
    pub connector_count: usize,
    pub mention_attrs: Vec<MentionAttrs>,
}

/// Whether the connector's floating menu entry is showing.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub(crate) struct MenuProbe {
    pub menu_visible: bool,
}

/// Result of clearing the composer.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub(crate) struct ClearResult {
    pub cleared: bool,
}

/// Result of clicking Send.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub(crate) struct SendResult {
    pub activated: bool,
}

/// The `@Connector ` text the composed prompt is accounted as for the size bound (the chip itself is created by
/// typing `@Connector` and pressing Enter, see `compose.rs`).
pub fn connector_route_prefix(connector: &str) -> String {
    let c = connector.trim();
    if c.is_empty() {
        String::new()
    } else {
        format!("@{c} ")
    }
}

/// Trims and unifies line endings.
pub(crate) fn normalize_prompt(value: &str) -> String {
    value.replace("\r\n", "\n").trim().to_owned()
}

/// Whitespace-insensitive form used to compare the composer text with the prompt.
pub(crate) fn normalize_for_integrity(value: &str) -> String {
    normalize_prompt(value)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// Maps a reasoning effort name to (slider index, label); `Ok((-1, ""))` for none.
pub fn normalize_effort(value: &str) -> Result<(i32, &'static str), String> {
    match value.trim().to_lowercase().as_str() {
        "" => Ok((-1, "")),
        "instant" | "low" => Ok((0, "Instant")),
        "medium" => Ok((1, "Medium")),
        "high" => Ok((2, "High")),
        "extra high" | "extra-high" | "xhigh" => Ok((3, "Extra High")),
        "pro" | "max" => Ok((4, "Pro")),
        _ => Err(format!("unsupported ChatGPT reasoning effort {value:?}")),
    }
}

pub(crate) fn surface_js(origin: &str) -> String {
    render(
        SURFACE,
        &[
            prelude(),
            ("ORIGIN", js(origin)),
            ("COMPOSER", js(sel::COMPOSER)),
            ("USER_TURN", js(sel::USER_TURN)),
            ("ASSISTANT_TURN", js(sel::ASSISTANT_TURN)),
            ("COMPLETION", js(sel::COMPLETION_ACTION)),
            ("STOP", js(sel::STOP_BUTTON)),
            ("SEND", js(sel::SEND_BUTTON)),
        ],
    )
}

pub(crate) fn auth_js(origin: &str) -> String {
    render(
        AUTH,
        &[
            ("ORIGIN", js(origin)),
            ("COMPOSER_RAW", sel::COMPOSER.to_owned()),
        ],
    )
}

pub(crate) fn challenge_js() -> String {
    render(CHALLENGE, &[prelude(), ("COMPOSER", js(sel::COMPOSER))])
}

pub(crate) fn controls_js(model: &str, effort_index: i32, effort_label: &str) -> String {
    render(
        CONTROLS,
        &[
            prelude(),
            ("MODEL", js(model)),
            ("EFFORT_INDEX", effort_index.to_string()),
            ("EFFORT_LABEL", js(effort_label)),
            ("COMPOSER", js(sel::COMPOSER)),
            ("EFFORT_CONTROL", js(sel::EFFORT_CONTROL)),
            ("EFFORT_MENU", js(sel::EFFORT_MENU)),
            ("EFFORT_ITEM", js(sel::EFFORT_ITEM)),
            ("SLIDER", js(sel::EFFORT_SLIDER_CONTAINER)),
        ],
    )
}

/// Reads the composer's chips and text (read-only).
pub(crate) fn mentions_js(connector: &str, app_id: &str) -> String {
    render(
        MENTIONS,
        &[
            prelude(),
            ("CONNECTOR", js(connector)),
            ("APP_ID", js(app_id)),
            ("COMPOSER", js(sel::COMPOSER)),
            ("MENTION", js(sel::CONNECTOR_MENTION)),
        ],
    )
}

/// Whether the floating menu's HIGHLIGHTED entry is `connector` (and `app_id` when given); read-only.
pub(crate) fn menu_js(connector: &str, app_id: &str) -> String {
    render(
        MENU,
        &[
            prelude(),
            ("CONNECTOR", js(connector)),
            ("APP_ID", js(app_id)),
            ("COMPOSER", js(sel::COMPOSER)),
        ],
    )
}

pub(crate) fn clear_js() -> String {
    render(
        CLEAR,
        &[
            prelude(),
            ("COMPOSER", js(sel::COMPOSER)),
            ("MENTION", js(sel::CONNECTOR_MENTION)),
        ],
    )
}

pub(crate) fn send_js() -> String {
    render(
        SEND,
        &[
            prelude(),
            ("COMPOSER", js(sel::COMPOSER)),
            ("SEND", js(sel::SEND_BUTTON)),
        ],
    )
}

pub(crate) fn stop_js() -> String {
    render(STOP, &[prelude(), ("STOP", js(sel::STOP_BUTTON))])
}

pub(crate) fn onboarding_js() -> String {
    render(ONBOARDING, &[prelude()])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn has_placeholder(s: &str) -> bool {
        let b = s.as_bytes();
        (0..b.len().saturating_sub(3))
            .any(|i| b[i] == b'_' && b[i + 1] == b'_' && b[i + 2].is_ascii_uppercase())
    }

    #[test]
    fn every_script_is_fully_rendered() {
        for s in [
            surface_js("https://chatgpt.com"),
            auth_js("https://chatgpt.com"),
            challenge_js(),
            controls_js("gpt", 2, "High"),
            mentions_js("PC", "app://x"),
            menu_js("PC", "app://x"),
            clear_js(),
            send_js(),
            stop_js(),
            onboarding_js(),
        ] {
            assert!(
                !has_placeholder(&s),
                "unrendered placeholder in {}",
                &s[..60]
            );
        }
    }

    #[test]
    fn substituted_text_is_never_scanned_for_placeholders() {
        let s = mentions_js("__COMPOSER__ __SEND__ \"quote\" \\ back", "");
        assert!(s.contains(r#"__COMPOSER__ __SEND__ \"quote\" \\ back"#));
    }

    #[test]
    fn effort_names_normalise() {
        assert_eq!(normalize_effort("").unwrap(), (-1, ""));
        assert_eq!(normalize_effort(" LOW ").unwrap(), (0, "Instant"));
        assert_eq!(normalize_effort("xhigh").unwrap(), (3, "Extra High"));
        assert_eq!(normalize_effort("Max").unwrap(), (4, "Pro"));
        assert!(normalize_effort("turbo").is_err());
    }

    #[test]
    fn route_prefix_and_prompt_normalisation() {
        assert_eq!(connector_route_prefix("  PC "), "@PC ");
        assert_eq!(connector_route_prefix(" "), "");
        assert_eq!(normalize_prompt("  a\r\nb \n"), "a\nb");
        assert_eq!(normalize_for_integrity("a \n\n  b\t c"), "a b c");
    }
}
