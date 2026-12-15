//! Browser sessions for CodeMCP.
//!
//! Exactly two backends exist: the editor's Integrated Browser (default, reached through the editor's debug adapter) and
//! an installed Chromium-family browser that the user enabled and selected. A session is one DevTools connection plus
//! ONE page it owns; pages the user opened are never adopted and no backend is ever started because another failed.
//! Nothing here automates sign-in: typing into password fields is refused.

mod adapter;
mod cdp;
mod detect;
mod driver;
mod error;
mod launch;
mod manager;
mod ops;
mod page;
mod policy;
mod profile;
mod proxy;
mod viewer;

pub use adapter::{
    AdapterId, AdapterStatus, BoxFut, Cap, Capabilities, IntegratedProbe, IntegratedProvider,
};
pub use cdp::is_loopback_ws;
pub use codemcp_camoufox::ScreencastOptions;
pub use detect::{
    Candidate, ProbeOutcome, Source, build_candidates, candidate_for_path, detect_executable,
    discover, is_system_location, probe_executable,
};
pub use error::BrowserError;
pub use manager::{
    Config, CurrentGeneration, ManagedBrowser, Manager, OpenExtras, OpenSpec, Pick, ProfileChoice,
    SessionInfo, SessionSummary, Settings, Snapshot, Tgt,
};
pub use ops::{Emulation, MAX_RESULT_BYTES, MAX_TABS};
pub use policy::{
    NetGuard, check_url, host_port, judge_host, non_public, origin_of, within_origins,
};
pub use profile::{
    ProfileError, ProfileKind, ProfileLease, ProfileManager, ProfileRecord, valid_name,
};
pub use viewer::{ViewerInput, ViewerStream};
