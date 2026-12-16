//! The Gemini Web adapter: a managed subagent is a real chat on gemini.google.com in a managed browser tab, whose model
//! reaches CodeMCP through the OWNER's own custom app (MCP; personal accounts, 18+, US, English, with chat history on)
//! and claims its agent with `agent_claim`.
//!
//! # What this adapter never does
//!
//! * No cookie, token or storage value is read; the sign-in proof is the page itself (an account control and no
//!   `Sign in` link). No account name or email is read.
//! * No sign-in, MFA, CAPTCHA or challenge is automated; a challenge or login is only reported.
//! * A confirmation or approval is allowed only by the shared approve script (the owner decided that; the gateway's
//!   policy is the guard). One it cannot allow sets `provider_approval_pending` and the driver waits. The backend's scope
//!   ceiling is read-only (see the gateway's site profile).
//!
//! # Verified and unverified
//!
//! The development profile was not signed in to Google when this adapter was written. Only the guest page of
//! gemini.google.com/app was inspected (composer, mode picker, sign-in link: see `selectors.rs`). Everything else is
//! UNVERIFIED: the signed-in account control, the send/stop buttons, turn markup, the `@` app list, the mention chip,
//! confirmation prompts and the history state. Every uncertain step fails closed with a specific error.

mod compose;
mod scripts;
mod selectors;

use crate::adapter::{ComposeTiming, ConnectorRef, ControlPlan, SiteAdapter};
use crate::tab::{Tab, TabError};
use crate::wire::ComposerState;
use codemcp_browser::BoxFut;
use std::time::Duration;

/// Origin of the production site.
pub const GEMINI_ORIGIN: &str = "https://gemini.google.com";
/// App name used when a request requires the connector but names none. The runtime always overrides it with the
/// configured name.
pub const DEFAULT_CONNECTOR_NAME: &str = "CodeMCP";

/// The Gemini Web site adapter.
#[derive(Debug, Clone)]
pub struct Gemini {
    origin: String,
}

impl Default for Gemini {
    fn default() -> Self {
        Self {
            origin: GEMINI_ORIGIN.to_owned(),
        }
    }
}

impl Gemini {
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

impl SiteAdapter for Gemini {
    fn id(&self) -> &'static str {
        "gemini-web"
    }
    fn name(&self) -> &'static str {
        "Gemini"
    }
    fn label(&self) -> &'static str {
        "Gemini Web"
    }
    fn surface_name(&self) -> &'static str {
        "new chat"
    }
    fn connector_setup(&self) -> &'static str {
        "as a custom app in Gemini (Settings > Apps), with chat history turned on"
    }
    fn default_connector_name(&self) -> &'static str {
        DEFAULT_CONNECTOR_NAME
    }
    fn origin(&self) -> &str {
        &self.origin
    }
    fn start_url(&self) -> String {
        format!("{}/app", self.origin)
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
        // The model picker's own thinking level: its rows are matched by name on the page, and an account whose
        // picker has none is reported by the script (`effort_supported: false`).
        Ok(ControlPlan {
            script: Some(scripts::controls_js(model, effort)),
            effort_label: effort.to_owned(),
        })
    }
    fn catalog_script(&self) -> Option<String> {
        Some(scripts::catalog_js())
    }
    /// Google names its sizes by codename: Hydrogen (fast), Neon (deeper analysis) and Carbon (the strongest, Ultra
    /// only). The codename is the alias the catalog reads from the row's subtitle, so the page's language does not matter.
    fn model_tier(&self, model: &crate::CatalogModel) -> u8 {
        let has = |name: &str| model.aliases.iter().any(|a| a == name);
        if has("carbon") {
            4
        } else if has("neon") {
            3
        } else if has("hydrogen") {
            2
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
