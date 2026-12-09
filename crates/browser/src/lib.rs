//! Browser sessions for CodeMCP.
//!
//! Exactly two backends exist: the editor's Integrated Browser (default, reached through the editor's debug adapter) and
//! an installed Chromium-family browser that the user enabled and selected. A session is one DevTools connection plus
//! ONE page it owns; pages the user opened are never adopted and no backend is ever started because another failed.
//! Nothing here automates sign-in: typing into password fields is refused.

mod adapter;
mod cdp;
pub mod chatgpt;
mod detect;
mod error;
mod launch;
mod manager;
mod page;
mod policy;

pub use adapter::{
    AdapterId, AdapterStatus, BoxFut, Cap, Capabilities, IntegratedProbe, IntegratedProvider,
};
pub use cdp::is_loopback_ws;
pub use detect::{
    Candidate, ProbeOutcome, Source, build_candidates, candidate_for_path, detect_executable,
    discover, is_system_location, probe_executable,
};
pub use error::BrowserError;
pub use manager::{
    Config, CurrentGeneration, ManagedBrowser, Manager, OpenSpec, SessionInfo, SessionSummary,
    Settings, Snapshot,
};
pub use policy::{check_url, origin_of, within_origins};
