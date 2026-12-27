//! Subagents: bounded tasks an MCP client delegates to a model on the owner's model APIs.
//!
//! A run is not a conversation and not an identity. It works as its caller: every tool call it makes carries that
//! caller's principal and scopes, narrowed by what the run asked for and by the owner's limits, and goes through the
//! gateway's one pipeline. Runs live in memory; a restart forgets them and repeats nothing.

pub mod authority;
pub(crate) mod config;
pub(crate) mod definition;
mod policy;
mod port;
pub(crate) mod request;
mod run;
mod service;
mod view;

#[cfg(test)]
pub(crate) use port::RESULT_TOOL;
pub use run::Run;
pub use service::{SubagentService, WAIT_DEFAULT_MS, WAIT_MAX_MS};
