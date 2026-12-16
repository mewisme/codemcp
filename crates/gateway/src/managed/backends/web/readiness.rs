//! The web backend's readiness probe: a browser tab is opened, signed-in state and the connector are read, and
//! nothing is sent. The wording comes from the site adapter (`name`, `surface_name`, `connector_setup`).

use super::{MANAGED_OWNER, WebBackend, WebConfig, item};
use codemcp_browser::AdapterId;
use codemcp_web_agent::{ConnectorStatus, PreflightOptions, SessionTab, preflight_with};
use serde_json::{Value, json};
use std::path::Path;
use std::time::Duration;

impl WebBackend {
    pub(super) async fn check_browser_side(
        &self,
        cfg: &WebConfig,
        window: Option<&str>,
    ) -> (Value, Vec<Value>, Value) {
        let not_checked = |key: &str, why: &str| {
            vec![
                item(
                    "signedIn",
                    false,
                    key,
                    json!({}),
                    format!("not checked: {why}"),
                ),
                item(
                    "connector",
                    false,
                    key,
                    json!({}),
                    format!("not checked: {why}"),
                ),
            ]
        };
        if let Some(why) = cfg.missing(&self.profile) {
            return (
                item(
                    "browser",
                    true,
                    "web.browser_not_needed",
                    json!({}),
                    "not needed until a connector is configured",
                ),
                vec![
                    item(
                        "signedIn",
                        false,
                        "web.not_checked_no_connector",
                        json!({}),
                        "not checked: no connector is configured",
                    ),
                    item(
                        "connector",
                        false,
                        "web.connector_name_missing",
                        json!({"site": self.site().name()}),
                        why,
                    ),
                ],
                json!({}),
            );
        }
        let browser_down = |key: &str, params: Value, detail: String| {
            (
                item("browser", false, key, params, detail),
                not_checked("web.not_checked_browser", "browser unavailable"),
                json!({}),
            )
        };
        // The test double stands for tab and driver; the real path opens a throw-away tab for the preflight.
        let report = if let Some(seam) = &self.seams.attempt {
            seam.preflight(&cfg.connector_name).await
        } else {
            let Some(hub) = self.hub() else {
                return browser_down(
                    "web.browser_shutting_down",
                    json!({}),
                    "the gateway is shutting down".to_owned(),
                );
            };
            if cfg.adapter == "integrated" {
                let win = Self::window(&hub, window);
                let status = hub.browser.status(Some(&win)).await;
                let usable = status
                    .iter()
                    .find(|s| s.adapter == AdapterId::Integrated)
                    .is_some_and(|s| s.state == "available");
                if !usable {
                    let why = status
                        .iter()
                        .find(|s| s.adapter == AdapterId::Integrated)
                        .and_then(|s| s.reason.clone())
                        .unwrap_or_else(|| "the Integrated Browser is not available".to_owned());
                    return (
                        item("browser", false, format!("browser unavailable: {why}")),
                        not_checked("browser unavailable"),
                        json!({}),
                    );
                }
            } else if cfg.adapter == "camoufox" {
                let installed = hub
                    .browser
                    .settings()
                    .camoufox_executable
                    .is_some_and(|p| p.is_file());
                if !installed {
                    return (
                        item(
                            "browser",
                            false,
                            "browser unavailable: the Camoufox browser is not installed (install it in Runtimes & Assets); nothing else is started in its place",
                        ),
                        not_checked("browser unavailable"),
                        json!({}),
                    );
                }
            } else if codemcp_browser::detect_executable(cfg.chrome_path.as_deref().map(Path::new))
                .is_none()
            {
                return (
                    item(
                        "browser",
                        false,
                        "browser unavailable: no installed Chrome was found (set its path in Managed agents)",
                    ),
                    not_checked("browser unavailable"),
                    json!({}),
                );
            }
            let win = Self::window(&hub, window);
            let generation = None;
            let info = match self.open_tab(&hub, cfg, &win, "", generation, None).await {
                Ok(i) => i,
                Err(e) => {
                    return browser_down(
                        "web.browser_unavailable",
                        json!({"reason": e.to_string()}),
                        format!("browser unavailable: {e}"),
                    );
                }
            };
            let tab = SessionTab::new(
                hub.browser.clone(),
                MANAGED_OWNER,
                generation,
                info.id.clone(),
            );
            let opts = PreflightOptions {
                connector_app_id: cfg.connector_app_id.clone(),
                surface_timeout: Duration::from_secs(20),
                ..PreflightOptions::default()
            };
            let report =
                preflight_with(&tab, self.site().as_ref(), &cfg.connector_name, &opts).await;
            hub.browser.close(MANAGED_OWNER, &info.id).await;
            report
        };
        let browser = item(
            "browser",
            true,
            "web.browser_ok",
            json!({}),
            "a browser tab could be opened",
        );
        let name = &cfg.connector_name;
        let site = self.site();
        let (site_name, surface) = (site.name(), site.surface_name());
        let signed_in = if report.challenge {
            item(
                "signedIn",
                false,
                "web.signed_in_challenge",
                json!({"site": site_name}),
                format!(
                    "{site_name} shows a human-verification challenge: complete it yourself in the browser, then check again"
                ),
            )
        } else if !report.authenticated {
            let account = self
                .hub()
                .map(|h| h.accounts.status_of(self.profile.id).to_string());
            item(
                "signedIn",
                false,
                if account.is_some() {
                    "web.signed_in_no_account"
                } else {
                    "web.signed_in_no"
                },
                json!({
                    "site": site_name,
                    "label": site.label(),
                    "reason": report.detail,
                    "account": account.clone().unwrap_or_default(),
                }),
                format!(
                    "{site_name} is not signed in ({}); sign in to the {} account from the Backends page of the Control Center{}",
                    report.detail,
                    site.label(),
                    account
                        .map(|a| format!(" (account: {a})"))
                        .unwrap_or_default()
                ),
            )
        } else {
            item(
                "signedIn",
                true,
                "web.signed_in_ok",
                json!({"site": site_name}),
                format!("{site_name} is signed in (server-proven)"),
            )
        };
        let connector = if !report.authenticated || report.challenge {
            item(
                "connector",
                false,
                "web.connector_unchecked_signin",
                json!({"site": site_name}),
                format!("not checked: {site_name} is not signed in"),
            )
        } else {
            match report.connector {
                ConnectorStatus::Verified => item(
                    "connector",
                    true,
                    "web.connector_verified",
                    json!({"name": name, "surface": surface}),
                    format!(
                        "connector \"{name}\" was recognised in a {surface} (nothing was sent)"
                    ),
                ),
                ConnectorStatus::NotFound => item(
                    "connector",
                    false,
                    "web.connector_not_found",
                    json!({"name": name, "site": site_name, "backend": self.profile.id}),
                    format!(
                        "connector \"{name}\" was not found in the {site_name} composer: connect it {} with exactly this name",
                        site.connector_setup()
                    ),
                ),
                ConnectorStatus::Ambiguous => item(
                    "connector",
                    false,
                    "web.connector_ambiguous",
                    json!({"name": name}),
                    format!(
                        "more than one composer element matched connector \"{name}\"; rename the connector so the name is unique"
                    ),
                ),
                ConnectorStatus::Unknown => item(
                    "connector",
                    false,
                    "web.connector_unknown",
                    json!({"name": name, "reason": report.detail}),
                    format!(
                        "connector \"{name}\" could not be checked: {}",
                        report.detail
                    ),
                ),
            }
        };
        let mut diagnostics = json!({
            "temporaryChat": report.surface_ok,
            "composer": report.composer_ok,
            "challenge": report.challenge,
            "privacy": report.privacy,
            "connector": report.connector,
            "mentionAttrs": report.mention_attrs,
            "detail": report.detail,
        });
        let mut items = vec![signed_in, connector];
        if report.provider_approval_pending {
            // The page waits for the person: nothing was clicked, and an attempt would end with the same reason.
            diagnostics["providerApprovalPending"] = json!(true);
            items.push(item(
                "providerApproval",
                false,
                "web.provider_approval",
                json!({"site": site_name}),
                format!(
                    "{site_name} is waiting for an approval on the page: decide it yourself in the browser, then check again (provider_approval_pending)"
                ),
            ));
        }
        (browser, items, diagnostics)
    }
}
