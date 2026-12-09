//! One agent/task engine for every MCP surface (the `agent_*` tools and the Tasks extension).
//!
//! An agent is a conversation in a provider's web chat (ChatGPT Web or Claude Chat). Replies are untrusted text handed
//! back by a person, because the providers' terms do not permit unattended use; the engine never starts a local
//! program as an agent and never gives a reply any authority.
//!
//! * Agents are persisted in a workspace-private SQLite database **before** anything runs; a restart never replays
//!   work: anything that was waiting or running becomes `interrupted` and stays that way.
//! * Every agent is bound to the workspace identity and activation generation it was created for; a generation change
//!   interrupts running agents. Nothing moves between workspaces.
//! * Ownership: only the controller (authenticated principal) that created an agent can see, message or cancel it.
//! * Limits: total and per-provider parallelism, queue length, depth, message queue, history.

mod backend;
mod engine;
pub mod isolation;
pub mod managed;

pub use backend::{
    ActivitySink, BoxFuture, ChatBackend, ConversationBackend, Readiness, ReplyInbox, TurnOutcome,
    TurnRequest,
};
pub use engine::{AgentError, Config, Engine, dispatch};
