//! The ChatGPT backend's readiness probe: a browser tab is opened, signed-in state and the connector are read, and
//! nothing is sent.

use super::{ChatGptBackend, MANAGED_OWNER, item};
use crate::managed::backends::chatgpt::ChatGptConfig;
use codemcp_browser::AdapterId;
use codemcp_browser::chatgpt::{ConnectorStatus, PreflightOptions, SessionTab, preflight_with};
use serde_json::{Value, json};
use std::path::Path;
use std::time::Duration;

impl ChatGptBackend {
    pub(super) async fn check_browser_side(
        &self,
        cfg: &ChatGptConfig,
        window: Option<&str>,
    ) -> (Value, Vec<Value>, Value) {
        let not_checked = |why: &str| {
            vec![
                item("signedIn", false, format!("not checked: {why}")),
                item("connector", false, format!("not checked: {why}")),
            ]
        };
        if let Some(why) = cfg.missing() {
            return (
                item(
                    "browser",
                    true,
                    "not needed until a connector is configured",
                ),
                vec![
                    item("signedIn", false, "not checked: no connector is configured"),
                    item("connector", false, why),
                ],
                json!({}),
            );
        }
        // The test double stands for tab and driver; the real path opens a throw-away tab for the preflight.
        let report = if let Some(seam) = &self.seams.attempt {
            seam.preflight(&cfg.connector_name).await
        } else {
            let Some(hub) = self.hub() else {
                return (
                    item("browser", false, "the gateway is shutting down"),
                    not_checked("browser unavailable"),
                    json!({}),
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
                    return (
                        item("browser", false, format!("browser unavailable: {e}")),
                        not_checked("browser unavailable"),
                        json!({}),
                    );
                }
            };
            let tab = SessionTab::new(
                hub.browser.clone(),
                MANAGED_OWNER,
                generation,
                info.id.clone(),
            );
            let mut opts = match &self.seams.driver_origin {
                Some(o) => PreflightOptions::for_test_origin(o),
                None => PreflightOptions::default(),
            };
            opts.connector_app_id.clone_from(&cfg.connector_app_id);
            opts.surface_timeout = Duration::from_secs(20);
            let report = preflight_with(&tab, &cfg.connector_name, &opts).await;
            hub.browser.close(MANAGED_OWNER, &info.id).await;
            report
        };
        let browser = item("browser", true, "a browser tab could be opened");
        let name = &cfg.connector_name;
        let signed_in = if report.challenge {
            item(
                "signedIn",
                false,
                "ChatGPT shows a human-verification challenge: complete it yourself in the browser, then check again",
            )
        } else if !report.authenticated {
            item(
                "signedIn",
                false,
                format!(
                    "ChatGPT is not signed in ({}); sign in from Settings > Browser & Providers",
                    report.detail
                ),
            )
        } else {
            item("signedIn", true, "ChatGPT is signed in (server-proven)")
        };
        let connector = if !report.authenticated || report.challenge {
            item("connector", false, "not checked: ChatGPT is not signed in")
        } else {
            match report.connector {
                ConnectorStatus::Verified => item(
                    "connector",
                    true,
                    format!(
                        "connector \"{name}\" was recognised in a Temporary Chat (nothing was sent)"
                    ),
                ),
                ConnectorStatus::NotFound => item(
                    "connector",
                    false,
                    format!(
                        "connector \"{name}\" was not found in the ChatGPT composer: connect it in ChatGPT (Settings > Connectors) with exactly this name"
                    ),
                ),
                ConnectorStatus::Ambiguous => item(
                    "connector",
                    false,
                    format!(
                        "more than one composer element matched connector \"{name}\"; rename the connector so the name is unique"
                    ),
                ),
                ConnectorStatus::Unknown => item(
                    "connector",
                    false,
                    format!(
                        "connector \"{name}\" could not be checked: {}",
                        report.detail
                    ),
                ),
            }
        };
        let diagnostics = json!({
            "temporaryChat": report.temporary_chat_ok,
            "composer": report.composer_ok,
            "challenge": report.challenge,
            "connector": report.connector,
            "mentionAttrs": report.mention_attrs,
            "detail": report.detail,
        });
        (browser, vec![signed_in, connector], diagnostics)
    }
}
