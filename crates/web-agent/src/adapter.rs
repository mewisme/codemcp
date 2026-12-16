//! [`SiteAdapter`]: everything the generic driver needs to know about one chat site.
//!
//! The driver owns the state machine (send exactly once, never resend an ambiguous send, final-answer observation with
//! a stable-for window and completion proof, claim grace, follow-up, cancel). An adapter owns the site: its origin and
//! URLs, its selectors and page scripts, how the connector is attached in the composer, and the wording of messages.
//! Adding a site (ChatGPT and Gemini are the existing ones) means writing one `SiteAdapter` and nothing in the driver changes.
//!
//! # What an adapter provides
//!
//! Identity and wording: [`id`](SiteAdapter::id), [`name`](SiteAdapter::name), [`label`](SiteAdapter::label),
//! [`surface_name`](SiteAdapter::surface_name), [`settings_hint`](SiteAdapter::settings_hint),
//! [`connector_setup`](SiteAdapter::connector_setup) (and the derived
//! [`connector_hint`](SiteAdapter::connector_hint)),
//! [`default_connector_name`](SiteAdapter::default_connector_name).
//!
//! Addresses: [`origin`](SiteAdapter::origin) (every page must stay on it), [`host`](SiteAdapter::host),
//! [`start_url`](SiteAdapter::start_url) (the exact fresh-chat address the driver opens).
//!
//! Page scripts (each returns one JSON value; shapes in [`crate::wire`]):
//! [`surface_script`](SiteAdapter::surface_script) -> [`Snapshot`](crate::Snapshot) (including
//! `provider_approval_pending`), [`auth_script`](SiteAdapter::auth_script) -> [`AuthEvidence`](crate::AuthEvidence),
//! [`challenge_script`](SiteAdapter::challenge_script) -> [`ChallengeProbe`](crate::ChallengeProbe),
//! [`onboarding_script`](SiteAdapter::onboarding_script) -> bool, [`clear_script`](SiteAdapter::clear_script) ->
//! [`ClearResult`](crate::ClearResult), [`send_script`](SiteAdapter::send_script) ->
//! [`SendResult`](crate::SendResult), [`stop_script`](SiteAdapter::stop_script).
//!
//! Controls: [`controls`](SiteAdapter::controls) validates the requested model/effort and returns the script that
//! selects and reads them back (or nothing to do).
//!
//! Composer: [`route_prefix`](SiteAdapter::route_prefix) (the text the connector route adds, for the size bound),
//! [`attach_connector`](SiteAdapter::attach_connector) and [`type_body`](SiteAdapter::type_body), which type with real
//! input events through the [`Tab`] and report the composer state for the driver to verify.
//!
//! # Rules every adapter keeps
//!
//! * No sign-in, MFA, passkey or human-verification step is ever automated; a challenge or login form is only
//!   REPORTED through [`challenge_script`](SiteAdapter::challenge_script).
//! * A provider approval or confirmation prompt on the page (a tool-call "Allow" dialog, for example) is ALLOWED by
//!   the driver while a managed agent runs, through [`approve_script`](SiteAdapter::approve_script) only: the owner
//!   decided that, and the gateway's own policy is the guard. A prompt the script cannot allow is DETECTABLE (the
//!   surface script sets `provider_approval_pending`) and the driver reports
//!   [`Phase::ProviderApprovalPending`](crate::Phase) and keeps waiting. No other script presses an approval control.
//! * No cookie, token or storage value is read or copied out of the page.
//! * Scripts act only on exactly-one-match elements and throw on ambiguity.

use crate::tab::{Tab, TabError};
use crate::wire::ComposerState;
use codemcp_browser::BoxFut;
use std::time::Duration;

/// The connector a turn is routed through, as the composer must show it.
#[derive(Debug, Clone, Copy, Default)]
pub struct ConnectorRef<'a> {
    /// Name as shown on the site (empty: no connector).
    pub name: &'a str,
}

/// How the connector mention is requested.
#[derive(Debug, Clone, Copy)]
pub struct ComposeTiming {
    /// Wait after typing the mention for the site's floating menu to appear.
    pub menu_wait: Duration,
    /// Refuse to press Enter unless the connector's menu entry was seen (Enter in a composer with no menu would SEND
    /// the text typed so far).
    pub require_menu: bool,
}

/// What [`SiteAdapter::controls`] decided.
#[derive(Debug, Clone, Default)]
pub struct ControlPlan {
    /// The script that selects the model/effort and reads the choice back; `None` when nothing was requested.
    pub script: Option<String>,
    /// The verified effort label reported in the result; empty when no effort was requested.
    pub effort_label: String,
}

/// One chat site. See the module documentation.
pub trait SiteAdapter: Send + Sync {
    /// Stable provider id (`chatgpt-web`).
    fn id(&self) -> &'static str;
    /// The site's name in sentences (`ChatGPT`).
    fn name(&self) -> &'static str;
    /// The label put in front of driver errors (`ChatGPT Web`).
    fn label(&self) -> &'static str;
    /// What the fresh chat surface is called (`Temporary Chat`).
    fn surface_name(&self) -> &'static str;
    /// Where the user signs in or completes a challenge themselves.
    fn settings_hint(&self) -> &'static str {
        "the Backends page of the CodeMCP Control Center"
    }
    /// Where the owner connects the CodeMCP connector on the site, as a phrase after "connect it"
    /// (`in ChatGPT (Settings > Connectors)`).
    fn connector_setup(&self) -> &'static str;
    /// How to connect the CodeMCP connector on the site, ending the sentence "the connector was not found ...".
    fn connector_hint(&self) -> String {
        format!(
            "connect it {} with the same name as set in CodeMCP",
            self.connector_setup()
        )
    }
    /// Connector name used when a request requires the connector but names none.
    fn default_connector_name(&self) -> &'static str;

    /// Origin of the site (`https://chatgpt.com`, no trailing slash). Every page must stay on it.
    fn origin(&self) -> &str;
    /// The origin without its scheme, for messages.
    fn host(&self) -> &str {
        let o = self.origin();
        o.split_once("://").map_or(o, |(_, h)| h)
    }
    /// The exact fresh-chat address the driver opens.
    fn start_url(&self) -> String;

    /// Reads the page: composers, turns, generating/tool/notice flags (answer: [`crate::Snapshot`]).
    fn surface_script(&self) -> String;
    /// Server-side sign-in proof (answer: [`crate::AuthEvidence`]).
    fn auth_script(&self) -> String;
    /// Reports a human-verification challenge or login form, read-only (answer: [`crate::ChallengeProbe`]).
    fn challenge_script(&self) -> String;
    /// Dismisses harmless first-run notices that would cover the composer (answer: bool). Never a sign-in, consent to
    /// a provider permission or an approval.
    fn onboarding_script(&self) -> String;
    /// Clears and focuses the composer (answer: [`crate::ClearResult`]).
    fn clear_script(&self) -> String;
    /// Activates Send exactly once (answer: [`crate::SendResult`]).
    fn send_script(&self) -> String;
    /// Stops generation (answer ignored).
    fn stop_script(&self) -> String;
    /// Allows a provider permission prompt (a dialog, or a card in the newest assistant turn) by the meaning of its
    /// button, once per call (answer: `{clicked}`).
    fn approve_script(&self) -> String;

    /// Validates the requested model and effort names; `Err` is a user-facing message (an effort error).
    fn controls(&self, model: &str, effort: &str) -> Result<ControlPlan, String>;
    /// The script that reads the models and effort levels the signed-in account can choose (read-only: it opens the
    /// picker, reads it and closes it; it selects nothing). `None` when the site's picker is not read.
    fn catalog_script(&self) -> Option<String> {
        None
    }
    /// How capable the site's own naming makes a model (see [`crate::CatalogModel::tier`]); 0 when it says nothing.
    fn model_tier(&self, _model: &crate::CatalogModel) -> u8 {
        0
    }

    /// The text the connector route adds in front of the prompt (empty for no connector), counted against the prompt
    /// size bound.
    fn route_prefix(&self, connector: &str) -> String;
    /// Clears the composer, requests the connector mention with real input events and returns the composer state.
    /// When the connector's menu entry never showed and `timing.require_menu` is set, no key is pressed.
    fn attach_connector<'a>(
        &'a self,
        tab: &'a dyn Tab,
        connector: ConnectorRef<'a>,
        timing: ComposeTiming,
        timeout: Duration,
    ) -> BoxFut<'a, Result<ComposerState, TabError>>;
    /// Types the prompt body after the mention (into a cleared composer when there is no connector) and returns the
    /// composer state.
    fn type_body<'a>(
        &'a self,
        tab: &'a dyn Tab,
        body: &'a str,
        connector: ConnectorRef<'a>,
        timeout: Duration,
    ) -> BoxFut<'a, Result<ComposerState, TabError>>;
}
