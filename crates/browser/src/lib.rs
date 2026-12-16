//! Browser sessions for CodeMCP.
//!
//! Browser sessions for CodeMCP: Camoufox is the only engine. A session is one Camoufox browser (or one window of a
//! shared one) and the tabs it owns; pages the user opened are never adopted. Nothing here automates sign-in: typing
//! into password fields is refused.

mod adapter;
mod driver;
mod error;
mod manager;
mod ops;
mod page;
mod policy;
mod profile;
mod proxy;
mod viewer;

pub use adapter::{AdapterStatus, BoxFut, Cap, Capabilities};
pub use codemcp_camoufox::ScreencastOptions;
pub use error::BrowserError;
pub use manager::{
    Config, CurrentGeneration, Manager, OpenExtras, OpenSpec, Pick, ProfileChoice, SessionInfo,
    SessionSummary, Settings, Snapshot, Tgt,
};
pub use ops::{Emulation, MAX_RESULT_BYTES, MAX_TABS};
pub use policy::{
    NetGuard, check_url, host_port, judge_host, non_public, origin_of, within_origins,
};
pub use profile::{
    ProfileError, ProfileKind, ProfileLease, ProfileManager, ProfileRecord, valid_name,
};
pub use viewer::{ViewerInput, ViewerStream};
