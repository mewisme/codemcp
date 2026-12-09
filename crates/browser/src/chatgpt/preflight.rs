//! Readiness preflight: is ChatGPT signed in, is Temporary Chat usable, and is the connector available, WITHOUT
//! sending anything. It types only the `@<Connector> ` route prefix into the composer, looks for the structured
//! mention, and clears the composer again. Send is never activated.

use super::compose::{self, ChipTiming};
use super::dom::{
    self, AccountSummary, AuthEvidence, ChallengeProbe, ClearResult, MentionAttrs, Snapshot,
};
use super::driver::{
    CHATGPT_ORIGIN, DEFAULT_CONTROL_TIMEOUT, DEFAULT_POLL_INTERVAL, DEFAULT_SURFACE_TIMEOUT,
};
use super::tab::Tab;
use serde::Serialize;
use std::time::Duration;
use tokio::time::Instant;

/// What the preflight found about the connector.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ConnectorStatus {
    /// Exactly one structured mention of the connector appeared.
    Verified,
    /// The route prefix stayed plain text: the connector is not connected under that name.
    NotFound,
    /// More than one mention matched.
    Ambiguous,
    /// Could not be checked (not signed in, challenge, UI not recognised, no connector name).
    Unknown,
}

/// Result of [`preflight`].
#[derive(Debug, Clone, Serialize)]
pub struct PreflightReport {
    /// The server confirmed a signed-in session.
    pub authenticated: bool,
    /// Account name and email for the immediate readiness answer only; never persist it.
    pub account: Option<AccountSummary>,
    /// The page is the exact Temporary Chat surface.
    pub temporary_chat_ok: bool,
    /// Exactly one visible composer was found.
    pub composer_ok: bool,
    /// Connector result.
    pub connector: ConnectorStatus,
    /// A human-verification challenge is showing; nothing was automated.
    pub challenge: bool,
    /// Attribute NAMES (never contents) of the composer elements that looked like the connector mention, to help tune
    /// the matching against the live site.
    pub mention_attrs: Vec<MentionAttrs>,
    /// A short, content-free explanation.
    pub detail: String,
}

/// Preflight settings.
#[derive(Debug, Clone)]
pub struct PreflightOptions {
    origin: String,
    /// Optional app id of the connector, matched against the mention's `data-id`.
    pub connector_app_id: Option<String>,
    /// Wait for the surface.
    pub surface_timeout: Duration,
    /// Bound of one script.
    pub control_timeout: Duration,
    /// Poll interval.
    pub poll_interval: Duration,
    /// Wait after typing `@Connector` for the floating menu.
    pub mention_menu_wait: Duration,
    /// Press Enter only after the connector's menu entry was seen.
    pub require_menu_probe: bool,
}

impl Default for PreflightOptions {
    fn default() -> Self {
        Self {
            origin: CHATGPT_ORIGIN.to_owned(),
            connector_app_id: None,
            surface_timeout: DEFAULT_SURFACE_TIMEOUT,
            control_timeout: DEFAULT_CONTROL_TIMEOUT,
            poll_interval: DEFAULT_POLL_INTERVAL,
            mention_menu_wait: super::driver::DEFAULT_MENTION_MENU_WAIT,
            require_menu_probe: true,
        }
    }
}

impl PreflightOptions {
    /// Test-only: point at a local fixture origin. No production switch exists.
    #[doc(hidden)]
    pub fn for_test_origin(origin: &str) -> Self {
        Self {
            origin: origin.trim_end_matches('/').to_owned(),
            ..Self::default()
        }
    }
}

/// [`preflight_with`] with the production defaults.
pub async fn preflight(tab: &dyn Tab, connector_name: &str) -> PreflightReport {
    preflight_with(tab, connector_name, &PreflightOptions::default()).await
}

use compose::eval;

/// Opens Temporary Chat in `tab`, checks sign-in and the connector, clears the composer. Never sends.
pub async fn preflight_with(
    tab: &dyn Tab,
    connector_name: &str,
    opts: &PreflightOptions,
) -> PreflightReport {
    let mut r = PreflightReport {
        authenticated: false,
        account: None,
        temporary_chat_ok: false,
        composer_ok: false,
        connector: ConnectorStatus::Unknown,
        challenge: false,
        mention_attrs: Vec::new(),
        detail: String::new(),
    };
    let url = format!("{}/?temporary-chat=true", opts.origin);
    if let Err(e) = tab.navigate(&url).await {
        r.detail = format!("could not open Temporary Chat: {e}");
        return r;
    }
    let (onboarding, challenge, auth, surface) = (
        dom::onboarding_js(),
        dom::challenge_js(),
        dom::auth_js(&opts.origin),
        dom::surface_js(&opts.origin),
    );
    let to = opts.control_timeout;
    let deadline = Instant::now() + opts.surface_timeout;
    let mut unauth = 0u32;
    let mut ready = false;
    r.detail = "the Temporary Chat surface was not proven in time".to_owned();
    loop {
        if tab.closed() {
            r.detail = "the browser tab closed".to_owned();
            return r;
        }
        let _ = eval::<bool>(tab, &onboarding, to).await;
        if let Ok(c) = eval::<ChallengeProbe>(tab, &challenge, to).await
            && c.challenge
        {
            r.challenge = true;
            r.detail =
                "a human-verification challenge is showing; complete it yourself in the browser"
                    .to_owned();
            return r;
        }
        let evidence = eval::<AuthEvidence>(tab, &auth, to).await;
        let snapshot = eval::<Snapshot>(tab, &surface, to).await;
        if let Ok(e) = &evidence {
            r.authenticated = e.authenticated;
            r.account = if e.authenticated {
                e.account.clone().map(AccountSummary::bounded)
            } else {
                None
            };
        }
        if let Ok(s) = &snapshot {
            r.temporary_chat_ok = s.temporary_chat;
            r.composer_ok = s.composer_count == 1;
            if !s.origin.is_empty() && s.origin != opts.origin {
                r.detail = "ChatGPT redirected away from chatgpt.com; sign in first".to_owned();
                r.authenticated = false;
                r.account = None;
                return r;
            }
            if s.session_expired {
                r.authenticated = false;
                r.account = None;
                r.detail = "the ChatGPT session expired".to_owned();
                return r;
            }
            if s.rate_limited {
                r.detail = "ChatGPT is rate limiting this account".to_owned();
                return r;
            }
        }
        if let (Ok(e), Ok(s)) = (&evidence, &snapshot) {
            if e.ready() && s.temporary_chat && s.composer_count == 1 {
                ready = true;
                break;
            }
            if e.origin_ok && e.auth_known && !e.authenticated {
                unauth += 1;
                if unauth >= 3 {
                    r.detail = "ChatGPT is not signed in".to_owned();
                    return r;
                }
            } else {
                unauth = 0;
            }
        }
        if Instant::now() >= deadline {
            break;
        }
        tokio::time::sleep(opts.poll_interval).await;
    }
    if !ready {
        return r;
    }
    r.detail = String::new();
    let name = connector_name.trim();
    if name.is_empty() {
        r.detail = "no connector name is configured".to_owned();
        return r;
    }
    let app_id = opts.connector_app_id.as_deref().unwrap_or("");
    // Only the `@Connector` mention is requested (an empty prompt body). Send is never part of this function.
    let timing = ChipTiming {
        menu_wait: opts.mention_menu_wait,
        require_menu: opts.require_menu_probe,
    };
    let attached = compose::attach_connector(tab, name, app_id, timing, to).await;
    match attached {
        Ok(a) => {
            r.mention_attrs = a.mention_attrs;
            r.connector = match (a.connector_count, a.mention_count) {
                (1, 1) => ConnectorStatus::Verified,
                (_, 0) => ConnectorStatus::NotFound,
                (_, 1) => ConnectorStatus::NotFound,
                _ => ConnectorStatus::Ambiguous,
            };
            r.detail = match r.connector {
                ConnectorStatus::Verified => "the connector mention was recognised".to_owned(),
                ConnectorStatus::NotFound => "the connector was not found in the composer (no chip, or a chip of another connector); connect it in ChatGPT (Settings > Connectors) with the same name as set in CodeMCP".to_owned(),
                _ => "more than one mention chip appeared in the composer".to_owned(),
            };
        }
        Err(e) => r.detail = format!("the composer could not be checked: {e}"),
    }
    match eval::<ClearResult>(tab, &dom::clear_js(), to).await {
        Ok(c) if c.cleared => {}
        _ => {
            r.detail
                .push_str("; the composer could not be proven empty afterwards");
        }
    }
    r
}
