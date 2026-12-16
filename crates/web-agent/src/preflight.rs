//! Readiness preflight: is the site signed in, is the fresh chat surface usable, and is the connector available,
//! WITHOUT sending anything. It types only the connector mention into the composer, looks for the structured mention,
//! and clears the composer again. Send is never activated.

use crate::adapter::{ComposeTiming, ConnectorRef, SiteAdapter};
use crate::driver::{
    DEFAULT_CONTROL_TIMEOUT, DEFAULT_MENTION_MENU_WAIT, DEFAULT_POLL_INTERVAL,
    DEFAULT_SURFACE_TIMEOUT,
};
use crate::tab::{Tab, eval_json as eval};
use crate::wire::{
    AccountSummary, AuthEvidence, Catalog, ChallengeProbe, ClearResult, MentionAttrs, Snapshot,
};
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
    /// The page is the exact fresh chat surface (for ChatGPT: Temporary Chat).
    pub surface_ok: bool,
    /// Exactly one visible composer was found.
    pub composer_ok: bool,
    /// Connector result.
    pub connector: ConnectorStatus,
    /// A human-verification challenge is showing; nothing was automated.
    pub challenge: bool,
    /// The provider is asking the person to approve something on the page; nothing was clicked.
    pub provider_approval_pending: bool,
    /// The privacy/history state the page showed (see [`Snapshot::privacy`]); empty when the site reports none.
    pub privacy: String,
    /// Attribute NAMES (never contents) of the composer elements that looked like the connector mention, to help tune
    /// the matching against the live site.
    pub mention_attrs: Vec<MentionAttrs>,
    /// The models and effort levels the account can choose, when the site's picker could be read.
    pub catalog: Option<Catalog>,
    /// A short, content-free explanation.
    pub detail: String,
}

/// Preflight settings.
#[derive(Debug, Clone)]
pub struct PreflightOptions {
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
            surface_timeout: DEFAULT_SURFACE_TIMEOUT,
            control_timeout: DEFAULT_CONTROL_TIMEOUT,
            poll_interval: DEFAULT_POLL_INTERVAL,
            mention_menu_wait: DEFAULT_MENTION_MENU_WAIT,
            require_menu_probe: true,
        }
    }
}

/// [`preflight_with`] with the default options.
pub async fn preflight(
    tab: &dyn Tab,
    site: &dyn SiteAdapter,
    connector_name: &str,
) -> PreflightReport {
    preflight_with(tab, site, connector_name, &PreflightOptions::default()).await
}

/// Opens the fresh chat in `tab`, checks sign-in and the connector, clears the composer. Never sends.
pub async fn preflight_with(
    tab: &dyn Tab,
    site: &dyn SiteAdapter,
    connector_name: &str,
    opts: &PreflightOptions,
) -> PreflightReport {
    let mut r = PreflightReport {
        authenticated: false,
        account: None,
        surface_ok: false,
        composer_ok: false,
        connector: ConnectorStatus::Unknown,
        challenge: false,
        provider_approval_pending: false,
        privacy: String::new(),
        mention_attrs: Vec::new(),
        catalog: None,
        detail: String::new(),
    };
    let site_name = site.name();
    let surface_name = site.surface_name();
    if let Err(e) = tab.navigate(&site.start_url()).await {
        r.detail = format!("could not open {surface_name}: {e}");
        return r;
    }
    let (onboarding, challenge, auth, surface) = (
        site.onboarding_script(),
        site.challenge_script(),
        site.auth_script(),
        site.surface_script(),
    );
    let to = opts.control_timeout;
    let deadline = Instant::now() + opts.surface_timeout;
    let mut unauth = 0u32;
    let mut ready = false;
    r.detail = format!("the {surface_name} surface was not proven in time");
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
            r.surface_ok = s.fresh_surface;
            r.provider_approval_pending = s.provider_approval_pending;
            r.privacy.clone_from(&s.privacy);
            r.composer_ok = s.composer_count == 1;
            if !s.origin.is_empty() && s.origin != site.origin() {
                r.detail = format!(
                    "{site_name} redirected away from {}; sign in first",
                    site.host()
                );
                r.authenticated = false;
                r.account = None;
                return r;
            }
            if s.session_expired {
                r.authenticated = false;
                r.account = None;
                r.detail = format!("the {site_name} session expired");
                return r;
            }
            if s.rate_limited {
                r.detail = format!("{site_name} is rate limiting this account");
                return r;
            }
        }
        if let (Ok(e), Ok(s)) = (&evidence, &snapshot) {
            if e.ready() && s.fresh_surface && s.composer_count == 1 {
                ready = true;
                break;
            }
            if e.origin_ok && e.auth_known && !e.authenticated {
                unauth += 1;
                if unauth >= 3 {
                    r.detail = format!("{site_name} is not signed in");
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
    let connector = ConnectorRef { name };
    // Only the `@Connector` mention is requested (an empty prompt body). Send is never part of this function.
    let timing = ComposeTiming {
        menu_wait: opts.mention_menu_wait,
        require_menu: opts.require_menu_probe,
    };
    let attached = site.attach_connector(tab, connector, timing, to).await;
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
                ConnectorStatus::NotFound => format!(
                    "the connector was not found in the composer (no chip, or a chip of another connector); {}",
                    site.connector_hint()
                ),
                _ => "more than one mention chip appeared in the composer".to_owned(),
            };
        }
        Err(e) => r.detail = format!("the composer could not be checked: {e}"),
    }
    match eval::<ClearResult>(tab, &site.clear_script(), to).await {
        Ok(c) if c.cleared => {}
        _ => {
            r.detail
                .push_str("; the composer could not be proven empty afterwards");
        }
    }
    // The picker is only read after the composer is back to empty: opening it is not part of the connector check.
    if let Some(script) = site.catalog_script() {
        r.catalog = eval::<Catalog>(tab, &script, to)
            .await
            .ok()
            .map(|c| c.bounded().annotated(site));
    }
    r
}
