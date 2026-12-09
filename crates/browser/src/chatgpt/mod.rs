//! ChatGPT Web Temporary Chat driver: a managed subagent is a real Temporary Chat in a managed browser tab.
//!
//! The selectors and scripts were tuned against the live site (`selectors.rs`, `dom.rs`, `js/`) and may break when
//! ChatGPT's interface changes; every uncertain step fails closed. No human-verification challenge, sign-in, MFA or
//! passkey step is ever automated, and no cookie, token or storage is read or copied.

mod bootstrap;
mod compose;
mod dom;
mod driver;
mod error;
mod preflight;
mod selectors;
mod tab;

pub use bootstrap::{
    BootstrapInput, BootstrapTools, MAX_BOOTSTRAP_BYTES, MAX_RECOVERY_BYTES, build_bootstrap,
};
pub use dom::{AccountSummary, MentionAttrs, connector_route_prefix, normalize_effort};
pub use driver::{
    CHATGPT_ORIGIN, DEFAULT_CLOSE_TIMEOUT, DEFAULT_COMPLETION_PROOF_TIMEOUT,
    DEFAULT_CONNECTOR_NAME, DEFAULT_CONTROL_TIMEOUT, DEFAULT_MAX_PROMPT_BYTES,
    DEFAULT_MENTION_MENU_WAIT, DEFAULT_POLL_INTERVAL, DEFAULT_STABLE_FINAL_FOR,
    DEFAULT_SUBMIT_TIMEOUT, DEFAULT_SURFACE_TIMEOUT, DEFAULT_TURN_TIMEOUT, Driver, DriverOptions,
    Phase, PhaseFn, TEMPORARY_CHAT_URL, TurnRequest, TurnResult, TurnState,
};
pub use error::{DriverError, ErrorCode, OptionsError};
pub use preflight::{
    ConnectorStatus, PreflightOptions, PreflightReport, preflight, preflight_with,
};
pub use tab::{Key, SessionTab, Tab, TabError};
