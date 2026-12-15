//! Camoufox runtime for CodeMCP: starts the modified Firefox with a Juggler pipe and drives it.
//!
//! No Node.js, Python or Playwright is involved; the protocol is spoken directly over the
//! browser's inherited pipe pair (see [`spawn`]).

pub mod browser;
pub mod conn;
pub mod error;
pub mod page;
pub mod spawn;

pub use browser::{Browser, LaunchOptions};
pub use error::{Error, Result};
pub use page::Page;
