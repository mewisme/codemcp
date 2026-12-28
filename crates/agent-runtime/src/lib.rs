//! Provider-neutral agent loop, key pool and model routing for managed agents on model API endpoints.
//!
//! The crate depends only on `codemcp-llm-api`. The host supplies a [`ToolPort`] (the single
//! place where tool calls are authorized and executed), a [`RunSink`] and a [`Clock`]; the
//! [`AgentLoop`] never executes anything itself. Accounts of an endpoint live in a
//! [`KeyPool`]; the [`Router`] maps owner policy ([`ModelPolicy`]) to candidates using known
//! capabilities only, and a [`RouteSource`] hands routes to the loop.

mod agent_loop;
mod budget;
mod clock;
pub mod context;
mod exec;
mod pool;
mod port;
mod progress;
mod route;
mod router;

pub use agent_loop::{
    AgentLoop, LoopConfig, MIN_OUTPUT, NUDGE_MESSAGE, RAISED_OUTPUT, RunInput, RunOutcome, Stop,
    USUAL_OUTPUT,
};
pub use budget::{Budget, BudgetKind};
pub use clock::{Clock, ManualClock, SystemClock};
pub use pool::{
    AccountSpec, AccountStatus, Health, KeyPool, Lease, PoolConfig, PoolError, RETRY_AFTER_CEILING,
};
pub use port::{RunSink, ToolCall, ToolInfo, ToolPort, ToolResult};
pub use progress::MAX_LINE_BYTES;
pub use route::{NoRoute, Route, RouteLabel, RouteSource, StaticRoute};
pub use router::{
    Access, Candidate, CandidateSource, Endpoint, ModelPolicy, ModelRef, RouteError, RouteRequest,
    Router, Workload, effective_effort,
};
