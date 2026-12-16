//! Web-chat agents: one managed agent turn is a real conversation in a chat site's browser tab, driven through a
//! [`Tab`] by the site-independent [`Driver`].
//!
//! The driver is generic over a [`SiteAdapter`] (see its documentation for the full list of methods a new site must
//! provide). ChatGPT is the first adapter ([`sites::chatgpt`]), then Gemini
//! ([`sites::gemini`]); a further site is added by implementing the trait, without touching the driver. The driver sends EXACTLY once (an ambiguous send is never resent), reads the
//! final answer only with completion proof and a stable-for window, and reports a human-verification challenge, a
//! sign-in page or a provider approval prompt without ever automating or clicking them. The answer text read from the
//! page is advisory: the authoritative result of a managed agent arrives through its own MCP completion call.

mod adapter;
mod bootstrap;
mod driver;
mod error;
mod preflight;
pub mod sites;
mod tab;
mod wire;

pub use adapter::{ComposeTiming, ConnectorRef, ControlPlan, SiteAdapter};
pub use bootstrap::{
    BootstrapInput, BootstrapTools, MAX_BOOTSTRAP_BYTES, MAX_RECOVERY_BYTES, build_bootstrap,
};
pub use driver::{
    DEFAULT_CLOSE_TIMEOUT, DEFAULT_COMPLETION_PROOF_TIMEOUT, DEFAULT_CONTROL_TIMEOUT,
    DEFAULT_MAX_PROMPT_BYTES, DEFAULT_MENTION_MENU_WAIT, DEFAULT_POLL_INTERVAL,
    DEFAULT_STABLE_FINAL_FOR, DEFAULT_SUBMIT_TIMEOUT, DEFAULT_SURFACE_TIMEOUT,
    DEFAULT_TURN_TIMEOUT, Driver, DriverOptions, Phase, PhaseFn, TurnRequest, TurnResult,
    TurnState,
};
pub use error::{DriverError, ErrorCode, OptionsError};
pub use preflight::{
    ConnectorStatus, PreflightOptions, PreflightReport, preflight, preflight_with,
};
pub use tab::{Key, SessionTab, Tab, TabError, eval_json};
pub use wire::{
    AccountSummary, AuthEvidence, Catalog, CatalogEffort, CatalogModel, ChallengeProbe,
    ClearResult, ComposerState, ControlResult, MentionAttrs, SendResult, Snapshot, effort_rank,
    normalize_for_integrity, normalize_prompt,
};
