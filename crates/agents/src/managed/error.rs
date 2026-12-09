//! Error taxonomy of the managed agent module. Messages carry no secrets and no paths.

use super::model::AgentState;
use super::policy::PolicyError;
use super::store::StoreError;

/// Failure of a manager call.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ManagedError {
    /// Bad input.
    #[error("{0}")]
    Invalid(String),
    /// Unknown agent, or one owned by somebody else (indistinguishable on purpose).
    #[error("no such agent")]
    NotFound,
    /// The state does not allow this; the text is a stable reason code.
    #[error("conflict: {0}")]
    Conflict(String),
    /// The backend cannot be used for managed execution.
    #[error("unsupported: {0}")]
    Unsupported(String),
    /// Requested scopes are not a subset of the parent's authority.
    #[error("scope escalation")]
    ScopeEscalation,
    /// A capacity limit was hit; the text names it.
    #[error("limit reached: {0}")]
    Limit(String),
    /// The caller holds no current authority.
    #[error("not authorized")]
    Unauthorized,
    /// Storage failure.
    #[error("managed agent storage error")]
    Storage,
}

impl From<rusqlite::Error> for ManagedError {
    fn from(_: rusqlite::Error) -> Self {
        ManagedError::Storage
    }
}

impl From<StoreError> for ManagedError {
    fn from(_: StoreError) -> Self {
        ManagedError::Storage
    }
}

impl From<PolicyError> for ManagedError {
    fn from(e: PolicyError) -> Self {
        ManagedError::Invalid(e.to_string())
    }
}

/// A claim failed. One public variant on purpose: no oracle for whether an agent exists.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum ClaimError {
    /// The claim was not accepted.
    #[error("claim rejected")]
    Rejected,
}

/// Why a claim was rejected. For privileged diagnostics only; never show it to the claimant.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClaimReason {
    /// No such agent.
    UnknownAgent,
    /// The attempt is not the agent's current one.
    WrongAttempt,
    /// The claim deadline passed.
    Expired,
    /// The claim was already consumed.
    Reused,
    /// The session is already bound to an attempt (this or another), or its binding ended.
    SessionBound,
    /// The session is the parent that spawned the agent.
    ParentSession,
    /// The claim secret does not match.
    WrongSecret,
    /// The attempt was fenced or ended.
    Fenced,
    /// The agent is not waiting for a claim.
    State,
    /// The claim came from another workspace or activation than the agent's.
    WorkspaceChanged,
    /// Storage failed.
    Storage,
}

impl ClaimReason {
    /// Stable code.
    pub fn as_str(self) -> &'static str {
        match self {
            ClaimReason::UnknownAgent => "unknown_agent",
            ClaimReason::WrongAttempt => "wrong_attempt",
            ClaimReason::Expired => "expired",
            ClaimReason::Reused => "reused",
            ClaimReason::SessionBound => "session_bound",
            ClaimReason::ParentSession => "parent_session",
            ClaimReason::WrongSecret => "wrong_secret",
            ClaimReason::Fenced => "fenced",
            ClaimReason::State => "state",
            ClaimReason::WorkspaceChanged => "workspace_changed",
            ClaimReason::Storage => "storage",
        }
    }
}

/// A rejected claim with its privileged reason.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ClaimFailure {
    /// The public error.
    pub error: ClaimError,
    /// The private reason.
    pub reason: ClaimReason,
}

/// A child call lacks current authority.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum AuthError {
    /// The attempt is not the agent's current claimed one (fenced, replaced, ended, terminal).
    #[error("authority revoked")]
    Revoked,
    /// The agent is in a state that does not allow this call.
    #[error("agent is {}", .0.as_str())]
    NotWorking(AgentState),
    /// Storage failed.
    #[error("managed agent storage error")]
    Storage,
}

impl From<AuthError> for ManagedError {
    fn from(e: AuthError) -> Self {
        match e {
            AuthError::Storage => ManagedError::Storage,
            _ => ManagedError::Unauthorized,
        }
    }
}

impl From<rusqlite::Error> for ClaimFailure {
    fn from(_: rusqlite::Error) -> Self {
        ClaimFailure {
            error: ClaimError::Rejected,
            reason: ClaimReason::Storage,
        }
    }
}

impl From<ManagedError> for ClaimFailure {
    fn from(_: ManagedError) -> Self {
        ClaimFailure {
            error: ClaimError::Rejected,
            reason: ClaimReason::Storage,
        }
    }
}
