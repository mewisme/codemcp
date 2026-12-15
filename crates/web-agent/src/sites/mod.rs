//! The chat sites that have a [`crate::SiteAdapter`]. Each is optional; the generic driver knows none of them.

pub mod chatgpt;
pub mod claude;
pub mod gemini;
mod script;
