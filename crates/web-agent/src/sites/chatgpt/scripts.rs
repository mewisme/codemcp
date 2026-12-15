//! The scripts that read and operate ChatGPT's page. The JavaScript lives in
//! `js/*.js` (ported verbatim from the reference implementation, with `__NAME__` placeholders); all of it is built
//! here from `selectors.rs`. Scripts only ever act on exactly-one-match elements and throw on ambiguity.

use super::selectors as sel;
use crate::sites::script::{js, prelude, render};
use serde::Deserialize;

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

/// Whether the connector's floating menu entry is showing.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub(super) struct MenuProbe {
    pub menu_visible: bool,
}

/// The `@Connector ` text the composed prompt is accounted as for the size bound (the chip itself is created by
/// typing `@Connector` and pressing Enter, see `compose.rs`).
pub(super) fn connector_route_prefix(connector: &str) -> String {
    let c = connector.trim();
    if c.is_empty() {
        String::new()
    } else {
        format!("@{c} ")
    }
}

/// Maps a reasoning effort name to (slider index, label); `Ok((-1, ""))` for none.
pub(super) fn normalize_effort(value: &str) -> Result<(i32, &'static str), String> {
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

pub(super) fn surface_js(origin: &str) -> String {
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

pub(super) fn auth_js(origin: &str) -> String {
    render(
        AUTH,
        &[
            ("ORIGIN", js(origin)),
            ("COMPOSER_RAW", sel::COMPOSER.to_owned()),
        ],
    )
}

pub(super) fn challenge_js() -> String {
    render(CHALLENGE, &[prelude(), ("COMPOSER", js(sel::COMPOSER))])
}

pub(super) fn controls_js(model: &str, effort_index: i32, effort_label: &str) -> String {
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
pub(super) fn mentions_js(connector: &str, app_id: &str) -> String {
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
pub(super) fn menu_js(connector: &str, app_id: &str) -> String {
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

pub(super) fn clear_js() -> String {
    render(
        CLEAR,
        &[
            prelude(),
            ("COMPOSER", js(sel::COMPOSER)),
            ("MENTION", js(sel::CONNECTOR_MENTION)),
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
    fn route_prefix() {
        assert_eq!(connector_route_prefix("  PC "), "@PC ");
        assert_eq!(connector_route_prefix(" "), "");
    }
}
