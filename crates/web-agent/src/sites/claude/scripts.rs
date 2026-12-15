//! The scripts that read and operate Claude's page. The JavaScript lives in `js/*.js` with `__NAME__` placeholders;
//! all of it is built here from `selectors.rs`. Scripts only act on exactly-one-match elements and throw on
//! ambiguity. No script clicks a connector row, a toggle, a permission or any "allow" control.

use super::selectors as sel;
use crate::sites::script::{js, prelude, render};
use serde::Deserialize;

const SURFACE: &str = include_str!("js/surface.js");
const CONTROLS: &str = include_str!("js/controls.js");
const COMPOSER: &str = include_str!("js/composer.js");
const CONNECTOR: &str = include_str!("js/connector.js");
const SEND: &str = include_str!("js/send.js");
const STOP: &str = include_str!("js/stop.js");
const ONBOARDING: &str = include_str!("js/onboarding.js");
const AUTH: &str = include_str!("js/auth.js");
const CLEAR: &str = include_str!("js/clear.js");
const CHALLENGE: &str = include_str!("js/challenge.js");

/// What the read-only connector probe saw in the `+` menu.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub(super) struct ConnectorProbe {
    /// Rows of the connector (plugins) submenu that matched the configured name.
    pub matches: usize,
    /// The matching row's switched-on state; `None` when the row shows none the probe can read.
    pub enabled: Option<bool>,
    /// The row says it needs attention (reconnect, authenticate).
    pub attention: bool,
    /// Tag name of the matching row (diagnostics).
    pub tag: String,
    /// Attribute NAMES of the matching row (diagnostics).
    pub attributes: Vec<String>,
}

/// Maps a reasoning effort name to the label Claude's effort menu shows; `Ok("")` for none.
pub(super) fn normalize_effort(value: &str) -> Result<&'static str, String> {
    match value.trim().to_lowercase().as_str() {
        "" => Ok(""),
        "low" | "instant" => Ok("Low"),
        "medium" => Ok("Medium"),
        "high" => Ok("High"),
        "extra" | "extra high" | "extra-high" | "xhigh" => Ok("Extra"),
        "max" | "pro" => Ok("Max"),
        _ => Err(format!("unsupported Claude effort {value:?}")),
    }
}

pub(super) fn surface_js(origin: &str) -> String {
    render(
        SURFACE,
        &[
            prelude(),
            ("ORIGIN", js(origin)),
            ("COMPOSER", js(sel::COMPOSER)),
            ("USER_TURN", js(sel::USER_TURN)),
            ("ASSISTANT_TURN", js(sel::ASSISTANT_TURN)),
            ("ANSWER", js(sel::ANSWER)),
            ("COMPLETION", js(sel::COMPLETION_ACTION)),
            ("STOP", js(sel::STOP_BUTTON)),
            ("TOOL", js(sel::TOOL_MARKER)),
            ("ALERTS", js(sel::ALERTS)),
            ("APPROVAL", js(sel::APPROVAL_SCOPE)),
            ("INCOGNITO", js(sel::INCOGNITO)),
        ],
    )
}

pub(super) fn auth_js(origin: &str) -> String {
    render(
        AUTH,
        &[
            ("ORIGIN", js(origin)),
            ("COMPOSER", js(sel::COMPOSER)),
            ("INCOGNITO", js(sel::INCOGNITO)),
        ],
    )
}

pub(super) fn challenge_js() -> String {
    render(CHALLENGE, &[prelude(), ("COMPOSER", js(sel::COMPOSER))])
}

pub(super) fn controls_js(model: &str, effort: &str) -> String {
    render(
        CONTROLS,
        &[
            prelude(),
            ("MODEL", js(model)),
            ("EFFORT", js(effort)),
            ("MODEL_BUTTON", js(sel::MODEL_BUTTON)),
        ],
    )
}

/// Reads the composer text (read-only).
pub(super) fn composer_js() -> String {
    render(COMPOSER, &[prelude(), ("COMPOSER", js(sel::COMPOSER))])
}

/// Reads whether the connector is switched on in the `+` menu (opens and closes the menu; never toggles).
pub(super) fn connector_js(connector: &str) -> String {
    render(
        CONNECTOR,
        &[
            prelude(),
            ("CONNECTOR", js(connector)),
            ("ATTACH", js(sel::ATTACH)),
            ("PLUGINS", js(sel::PLUGINS)),
        ],
    )
}

pub(super) fn clear_js() -> String {
    render(CLEAR, &[prelude(), ("COMPOSER", js(sel::COMPOSER))])
}

pub(super) fn send_js() -> String {
    render(
        SEND,
        &[
            prelude(),
            ("COMPOSER", js(sel::COMPOSER)),
            ("SEND", js(sel::SEND_BUTTON)),
        ],
    )
}

pub(super) fn stop_js() -> String {
    render(STOP, &[prelude(), ("STOP", js(sel::STOP_BUTTON))])
}

pub(super) fn onboarding_js() -> String {
    render(ONBOARDING, &[prelude()])
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sites::script::has_placeholder;

    #[test]
    fn every_script_is_fully_rendered() {
        for (name, s) in [
            ("surface", surface_js("https://claude.ai")),
            ("auth", auth_js("https://claude.ai")),
            ("challenge", challenge_js()),
            ("controls", controls_js("sonnet", "High")),
            ("composer", composer_js()),
            ("connector", connector_js("CodeMCP")),
            ("clear", clear_js()),
            ("send", send_js()),
            ("stop", stop_js()),
            ("onboarding", onboarding_js()),
        ] {
            assert!(!has_placeholder(&s), "unrendered placeholder in {name}");
        }
    }

    #[test]
    fn the_connector_probe_never_clicks_a_row_or_a_toggle() {
        // The only `.click()` calls are the `+` control and the submenu opener; no row, switch or checkbox is clicked.
        let s = connector_js("CodeMCP");
        let clicks: Vec<_> = s.match_indices(".click()").collect();
        assert_eq!(clicks.len(), 3, "{clicks:?}");
        for (i, _) in clicks {
            let before = &s[i.saturating_sub(12)..i];
            assert!(
                before.ends_with("btn") || before.ends_with("plugins"),
                "unexpected click on {before:?}"
            );
        }
    }

    #[test]
    fn substituted_text_is_never_scanned_for_placeholders() {
        let s = connector_js("__ATTACH__ \"q\" \\ b");
        assert!(s.contains(r#"__ATTACH__ \"q\" \\ b"#));
    }

    #[test]
    fn effort_names_normalise() {
        assert_eq!(normalize_effort("").unwrap(), "");
        assert_eq!(normalize_effort(" LOW ").unwrap(), "Low");
        assert_eq!(normalize_effort("xhigh").unwrap(), "Extra");
        assert_eq!(normalize_effort("Max").unwrap(), "Max");
        assert!(normalize_effort("turbo").is_err());
    }
}
