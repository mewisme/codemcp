//! Camoufox runtime for CodeMCP: starts the modified Firefox with a Juggler pipe and drives it.
//!
//! No Node.js, Python or Playwright is involved; the protocol is spoken directly over the
//! browser's inherited pipe pair (see [`spawn`]).

pub mod browser;
pub mod config;
pub mod conn;
pub mod error;
pub mod keys;
pub mod observe;
pub mod page;
pub mod page_ops;
pub mod screencast;
pub mod spawn;

pub use browser::{Browser, LaunchOptions};
pub use config::CamouConfig;
pub use error::{Error, Result};
pub use page::Page;
pub use page_ops::button_bit;
pub use screencast::{Screencast, ScreencastFrame, ScreencastOptions};
