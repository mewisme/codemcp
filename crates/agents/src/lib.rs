//! One agent/task engine for every MCP surface (legacy `agent_*` tools and the Tasks extension).
//!
//! * Agents are persisted in a workspace-private SQLite database **before** anything runs; a restart never replays
//!   work: anything that was running becomes `interrupted` and stays that way.
//! * Every agent is bound to the workspace identity and activation generation it was created for; a generation change
//!   interrupts running agents. Nothing moves between workspaces.
//! * Ownership: only the controller (authenticated principal) that created an agent can see, message or cancel it.
//! * Limits: total and per-backend parallelism, queue length, depth, message queue, history.

mod backend;
mod engine;
pub mod isolation;

pub use backend::{
    ActivitySink, AgentBackend, BoxFuture, CodexBackend, Mode, Readiness, TurnOutcome, TurnRequest,
    kill_tree,
};
pub use engine::{AgentError, Config, Engine, dispatch};
