//! The ChatGPT Web adapter: a managed subagent is a real Temporary Chat in a managed browser tab.
//!
//! The selectors and scripts were tuned against the live site (`selectors.rs`, `scripts.rs`, `js/`) and may break when
//! ChatGPT's interface changes; every uncertain step fails closed. No human-verification challenge, sign-in, MFA or
//! passkey step is ever automated, and no cookie, token or storage is read or copied.

mod compose;
mod scripts;
mod selectors;

use crate::adapter::{ComposeTiming, ConnectorRef, ControlPlan, SiteAdapter};
use crate::tab::{Tab, TabError};
use crate::wire::ComposerState;
use codemcp_browser::BoxFut;
use std::time::Duration;

/// The only Temporary Chat address production code opens.
pub const TEMPORARY_CHAT_URL: &str = "https://chatgpt.com/?temporary-chat=true";
/// Origin of the production site.
pub const CHATGPT_ORIGIN: &str = "https://chatgpt.com";
/// Connector name used when a request requires the connector but names none. The runtime always overrides it with the
/// configured name.
pub const DEFAULT_CONNECTOR_NAME: &str = "CodeMCP";

/// The ChatGPT Web site adapter.
#[derive(Debug, Clone)]
pub struct ChatGpt {
    origin: String,
}

impl Default for ChatGpt {
    fn default() -> Self {
        Self {
            origin: CHATGPT_ORIGIN.to_owned(),
        }
    }
}

impl ChatGpt {
    /// The production site.
    pub fn new() -> Self {
        Self::default()
    }

    /// Test-only: a local fixture origin (`http://127.0.0.1:port`). There is deliberately no runtime, configuration
    /// or environment switch for the origin in production.
    #[doc(hidden)]
    pub fn for_test_origin(origin: &str) -> Self {
        Self {
            origin: origin.trim_end_matches('/').to_owned(),
        }
    }
}

impl SiteAdapter for ChatGpt {
    fn id(&self) -> &'static str {
        "chatgpt-web"
    }
    fn name(&self) -> &'static str {
        "ChatGPT"
    }
    fn label(&self) -> &'static str {
        "ChatGPT Web"
    }
    fn surface_name(&self) -> &'static str {
        "Temporary Chat"
    }
    fn connector_setup(&self) -> &'static str {
        "in ChatGPT (Settings > Connectors)"
    }
    fn default_connector_name(&self) -> &'static str {
        DEFAULT_CONNECTOR_NAME
    }
    fn origin(&self) -> &str {
        &self.origin
    }
    fn start_url(&self) -> String {
        format!("{}/?temporary-chat=true", self.origin)
    }
    fn surface_script(&self) -> String {
        scripts::surface_js(&self.origin)
    }
    fn auth_script(&self) -> String {
        scripts::auth_js(&self.origin)
    }
    fn challenge_script(&self) -> String {
        scripts::challenge_js()
    }
    fn onboarding_script(&self) -> String {
        scripts::onboarding_js()
    }
    fn clear_script(&self) -> String {
        scripts::clear_js()
    }
    fn send_script(&self) -> String {
        scripts::send_js()
    }
    fn stop_script(&self) -> String {
        scripts::stop_js()
    }
    fn approve_script(&self) -> String {
        crate::sites::script::approve_js(selectors::ASSISTANT_TURN)
    }
    fn controls(&self, model: &str, effort: &str) -> Result<ControlPlan, String> {
        let (model, effort) = (model.trim(), effort.trim());
        if model.is_empty() && effort.is_empty() {
            return Ok(ControlPlan::default());
        }
        // Names are matched against the page's own rows and slider labels, so the vocabulary is the page's.
        Ok(ControlPlan {
            script: Some(scripts::controls_js(model, effort)),
            effort_label: effort.to_owned(),
        })
    }
    fn catalog_script(&self) -> Option<String> {
        Some(scripts::catalog_js())
    }
    /// OpenAI names its sizes Luna (quick answers), Terra (everyday), Sol (balanced reasoning) and Astra (demanding
    /// work); a `Pro` variant is the extra-thorough setting built on Astra.
    fn model_tier(&self, model: &crate::CatalogModel) -> u8 {
        let words: Vec<&str> = model.id.split('-').collect();
        let has = |w: &str| words.contains(&w);
        if has("astra") || words.last() == Some(&"pro") {
            4
        } else if has("sol") {
            3
        } else if has("terra") {
            2
        } else if has("luna") {
            1
        } else {
            0
        }
    }
    fn route_prefix(&self, connector: &str) -> String {
        scripts::connector_route_prefix(connector)
    }
    fn attach_connector<'a>(
        &'a self,
        tab: &'a dyn Tab,
        connector: ConnectorRef<'a>,
        timing: ComposeTiming,
        timeout: Duration,
    ) -> BoxFut<'a, Result<ComposerState, TabError>> {
        Box::pin(compose::attach_connector(tab, connector, timing, timeout))
    }
    fn type_body<'a>(
        &'a self,
        tab: &'a dyn Tab,
        body: &'a str,
        connector: ConnectorRef<'a>,
        timeout: Duration,
    ) -> BoxFut<'a, Result<ComposerState, TabError>> {
        Box::pin(compose::type_body(tab, body, connector, timeout))
    }
}
