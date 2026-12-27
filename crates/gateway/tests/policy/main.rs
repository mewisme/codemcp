//! Governance, permission modes, approvals, capabilities and workflows.

#[path = "../common/mod.rs"]
mod common;
#[path = "../managed_support/mod.rs"]
mod managed_support;

mod auth_policy_matrix;
mod capabilities;
mod capabilities_agents;
mod governance;
mod pending_approvals;
mod plan_mode;
mod workflows;
