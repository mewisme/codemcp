//! Managed browser sessions for CodeMCP.
//!
//! Every session is its OWN Chromium-family process with its OWN throw-away profile directory, so two sessions share
//! no cookies, storage or tabs. The browser is launched headful by default (the user can see it and sign in
//! interactively) and is controlled over the DevTools protocol on a loopback port that belongs to that private
//! process only. Nothing here touches the user's own browser, profile or cookies, and nothing here automates sign-in:
//! typing into password fields is refused.

mod cdp;
mod detect;
mod manager;
mod page;
mod policy;

pub use detect::{Availability, detect_executable};
pub use manager::{BrowserError, Config, Manager, SessionInfo, Snapshot};
pub use policy::check_url;
