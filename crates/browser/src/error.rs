//! Typed outcomes of browser operations. None of them carries page content, URLs or file paths.

/// Failures of browser operations.
#[derive(Debug, thiserror::Error)]
pub enum BrowserError {
    /// No browser backend can be used here.
    #[error("{0}")]
    Unavailable(String),
    /// Bad arguments, or a session that does not exist for this caller.
    #[error("{0}")]
    InvalidRequest(String),
    /// Session limits reached.
    #[error("{0}")]
    Capacity(String),
    /// The session belonged to an earlier workspace activation and was closed.
    #[error("the session belonged to an earlier workspace activation and was closed")]
    Stale,
    /// The browser exited or crashed; the session was removed.
    #[error("the browser session ended unexpectedly and was removed")]
    Crashed,
    /// A policy refusal (for example typing into a password field).
    #[error("{0}")]
    Refused(String),
    /// The operation was denied by policy (origin, ownership).
    #[error("{0}")]
    Denied(String),
    /// A read did not finish in time; nothing changed.
    #[error("{0}")]
    Timeout(String),
    /// The operation was cancelled before it had an effect.
    #[error("the browser operation was cancelled")]
    Cancelled,
    /// An effectful step may or may not have happened.
    #[error("{0}")]
    Uncertain(String),
    /// The provider page shows a login screen: the user has to sign in.
    #[error("{0}")]
    LoginRequired(String),
    /// The provider stopped or refused the interaction.
    #[error("{0}")]
    BlockedByProvider(String),
    /// Anything else the browser reported.
    #[error("{0}")]
    Failed(String),
}

impl BrowserError {
    /// The typed result name used in audit records and status payloads.
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Unavailable(_) => "unavailable",
            Self::InvalidRequest(_) => "invalid_request",
            Self::Capacity(_) => "capacity",
            Self::Stale => "stale",
            Self::Crashed => "crashed",
            Self::Refused(_) | Self::Denied(_) => "denied",
            Self::Timeout(_) => "timeout",
            Self::Cancelled => "cancelled",
            Self::Uncertain(_) => "uncertain",
            Self::LoginRequired(_) => "login_required",
            Self::BlockedByProvider(_) => "blocked_by_provider",
            Self::Failed(_) => "failed",
        }
    }
}
