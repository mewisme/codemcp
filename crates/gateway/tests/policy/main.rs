//! Governance, permission modes, approvals, capabilities and workflows.

#[path = "../common/mod.rs"]
mod common;
#[path = "../support/mod.rs"]
mod support;

mod approval_limits;
mod auth_policy_matrix;
mod capabilities;
mod capabilities_agents;
mod governance;
mod pending_approvals;
mod plan_mode;
mod waits;
mod workflows;
