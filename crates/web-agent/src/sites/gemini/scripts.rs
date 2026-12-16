//! The scripts that read and operate Gemini's page (`js/*.js`, `__NAME__` placeholders, built from `selectors.rs`).
//! Scripts only act on exactly-one-match elements and throw on ambiguity. Only the shared approve script (`approve.js`)
//! presses a confirmation or an "allow" control, because the owner allows provider permission prompts.

use super::selectors as sel;
use crate::sites::script::{js, prelude, render};
use serde::Deserialize;

const SURFACE: &str = include_str!("js/surface.js");
const CONTROLS: &str = include_str!("js/controls.js");
const CATALOG: &str = include_str!("js/catalog.js");
const MENTIONS: &str = include_str!("js/mentions.js");
const MENU: &str = include_str!("js/menu.js");
const SEND: &str = include_str!("js/send.js");
const STOP: &str = include_str!("js/stop.js");
const ONBOARDING: &str = include_str!("js/onboarding.js");
const AUTH: &str = include_str!("js/auth.js");
const CLEAR: &str = include_str!("js/clear.js");
const CHALLENGE: &str = include_str!("js/challenge.js");

/// Whether the connector's floating list entry is highlighted.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub(super) struct MenuProbe {
    pub menu_visible: bool,
}

/// The `@App ` text the composed prompt is accounted as for the size bound.
pub(super) fn connector_route_prefix(connector: &str) -> String {
    let c = connector.trim();
    if c.is_empty() {
        String::new()
    } else {
        format!("@{c} ")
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
            ("RETRY", js(sel::RETRY_WITHOUT_APPS)),
            ("APPROVAL", js(sel::APPROVAL_SCOPE)),
        ],
    )
}

pub(super) fn auth_js(origin: &str) -> String {
    render(
        AUTH,
        &[
            prelude(),
            ("ORIGIN", js(origin)),
            ("COMPOSER", js(sel::COMPOSER)),
            ("USER_TURN", js(sel::USER_TURN)),
            ("SIGN_IN", js(sel::SIGN_IN)),
            ("ACCOUNT", js(sel::ACCOUNT)),
        ],
    )
}

pub(super) fn challenge_js() -> String {
    render(CHALLENGE, &[prelude(), ("SIGN_IN", js(sel::SIGN_IN))])
}

pub(super) fn controls_js(model: &str, effort: &str) -> String {
    render(
        CONTROLS,
        &[
            prelude(),
            ("MODEL", js(model)),
            ("EFFORT", js(effort)),
            ("COMPOSER", js(sel::COMPOSER)),
            ("MODE_BUTTON", js(sel::MODE_BUTTON)),
            ("MODE_ITEM", js(sel::MODE_ITEM)),
        ],
    )
}

/// Reads the models and thinking levels the picker offers (read-only).
pub(super) fn catalog_js() -> String {
    render(
        CATALOG,
        &[
            prelude(),
            ("COMPOSER", js(sel::COMPOSER)),
            ("MODE_BUTTON", js(sel::MODE_BUTTON)),
            ("MODE_ITEM", js(sel::MODE_ITEM)),
        ],
    )
}

/// Reads the composer's chips and text (read-only).
pub(super) fn mentions_js(connector: &str) -> String {
    render(
        MENTIONS,
        &[
            prelude(),
            ("CONNECTOR", js(connector)),
            ("COMPOSER", js(sel::COMPOSER)),
            ("MENTION", js(sel::MENTION)),
        ],
    )
}

/// Whether the floating list's single highlighted entry is `connector`; read-only.
pub(super) fn menu_js(connector: &str) -> String {
    render(
        MENU,
        &[
            prelude(),
            ("CONNECTOR", js(connector)),
            ("COMPOSER", js(sel::COMPOSER)),
            ("LIST", js(sel::MENTION_LIST)),
            ("ENTRY", js(sel::MENTION_ENTRY)),
        ],
    )
}

pub(super) fn clear_js() -> String {
    render(
        CLEAR,
        &[
            prelude(),
            ("COMPOSER", js(sel::COMPOSER)),
            ("MENTION", js(sel::MENTION)),
        ],
    )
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
            ("surface", surface_js("https://gemini.google.com")),
            ("auth", auth_js("https://gemini.google.com")),
            ("challenge", challenge_js()),
            ("controls", controls_js("Pro", "low")),
            ("catalog", catalog_js()),
            ("mentions", mentions_js("PC")),
            ("menu", menu_js("PC")),
            ("clear", clear_js()),
            ("send", send_js()),
            ("stop", stop_js()),
            ("onboarding", onboarding_js()),
        ] {
            assert!(!has_placeholder(&s), "unrendered placeholder in {name}");
        }
    }

    #[test]
    fn substituted_text_is_never_scanned_for_placeholders() {
        let s = mentions_js("__COMPOSER__ \"q\" \\ b");
        assert!(s.contains(r#"__COMPOSER__ \"q\" \\ b"#));
    }

    #[test]
    fn route_prefix() {
        assert_eq!(connector_route_prefix("  PC "), "@PC ");
        assert_eq!(connector_route_prefix(" "), "");
    }
}
