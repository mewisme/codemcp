//! The Claude Web adapter: a managed subagent is a real incognito chat on claude.ai in a managed browser tab, whose
//! model reaches CodeMCP through the OWNER's own custom connector (added under Settings > Connectors and switched on
//! for the chat from the `+` menu) and claims its agent with `agent_claim`.
//!
//! # What this adapter never does
//!
//! * No cookie, token or storage value is read; the sign-in proof is the HTTP status of one same-origin request.
//! * No sign-in, MFA, CAPTCHA or challenge is automated; a challenge or login form is only reported.
//! * It never enables the connector: the `+` menu toggle state is READ, and the adapter refuses to send when the
//!   connector is not switched on (or its state cannot be read).
//! * It never clicks a permission prompt (`Allow once`, `Always allow`, `Deny`): a visible prompt sets
//!   `provider_approval_pending` and the driver waits for the person. For an unattended agent the owner sets the
//!   connector's tool permissions to `Always allow` in Claude.
//!
//! # Verified and unverified
//!
//! See `selectors.rs`: the composer, `+` menu, send button, model selector and the incognito frame were read on the
//! live site; conversation turns, the stop button, completion actions, tool markers, permission prompts and the shape
//! of a connector row were NOT observable without a sent message and a connected connector (UNVERIFIED). Every
//! uncertain step fails closed.

mod compose;
mod scripts;
mod selectors;

use crate::adapter::{ComposeTiming, ConnectorRef, ControlPlan, SiteAdapter};
use crate::tab::{Tab, TabError};
use crate::wire::ComposerState;
use codemcp_browser::BoxFut;
use std::time::Duration;

/// Origin of the production site.
pub const CLAUDE_ORIGIN: &str = "https://claude.ai";
/// Connector name used when a request requires the connector but names none. The runtime always overrides it with the
/// configured name.
pub const DEFAULT_CONNECTOR_NAME: &str = "CodeMCP";

/// The Claude Web site adapter.
#[derive(Debug, Clone)]
pub struct Claude {
    origin: String,
}

impl Default for Claude {
    fn default() -> Self {
        Self {
            origin: CLAUDE_ORIGIN.to_owned(),
        }
    }
}

impl Claude {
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

impl SiteAdapter for Claude {
    fn id(&self) -> &'static str {
        "claude-web"
    }
    fn name(&self) -> &'static str {
        "Claude"
    }
    fn label(&self) -> &'static str {
        "Claude Web"
    }
    fn surface_name(&self) -> &'static str {
        "Incognito chat"
    }
    fn connector_setup(&self) -> &'static str {
        "in Claude (Settings > Connectors; switch it on from the + menu of the chat)"
    }
    fn connector_hint(&self) -> String {
        "add the CodeMCP custom connector in Claude (Settings > Connectors) with the same name as set in CodeMCP, switch it on from the + menu of a chat, and set its tool permissions to Always allow (CodeMCP never clicks Allow for you)".to_owned()
    }
    fn default_connector_name(&self) -> &'static str {
        DEFAULT_CONNECTOR_NAME
    }
    fn origin(&self) -> &str {
        &self.origin
    }
    fn start_url(&self) -> String {
        format!("{}/new?incognito", self.origin)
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
    fn controls(&self, model: &str, effort: &str) -> Result<ControlPlan, String> {
        let label = scripts::normalize_effort(effort)?;
        if model.is_empty() && label.is_empty() {
            return Ok(ControlPlan::default());
        }
        Ok(ControlPlan {
            script: Some(scripts::controls_js(model, label)),
            effort_label: label.to_owned(),
        })
    }
    fn route_prefix(&self, _connector: &str) -> String {
        // The connector is a per-chat switch, not text in the prompt.
        String::new()
    }
    fn attach_connector<'a>(
        &'a self,
        tab: &'a dyn Tab,
        connector: ConnectorRef<'a>,
        _timing: ComposeTiming,
        timeout: Duration,
    ) -> BoxFut<'a, Result<ComposerState, TabError>> {
        Box::pin(compose::attach_connector(tab, connector, timeout))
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
