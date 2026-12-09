//! Error types.

use serde_json::{Value, json};

/// Failures of the SQLite-backed [`Store`](crate::Store).
#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    /// The database file is unreadable or damaged; the caller should quarantine it.
    #[error("oauth store is corrupt")]
    Corrupt,
    /// The database was written by a newer version; refusing to touch it.
    #[error("oauth store schema {found} is newer than supported {supported}")]
    TooNew {
        /// Version found in the file.
        found: i64,
        /// Newest version this build understands.
        supported: i64,
    },
    /// Filesystem failure creating or securing the file.
    #[error("oauth store io error: {0}")]
    Io(String),
    /// Any other SQLite failure.
    #[error("oauth store error: {0}")]
    Sqlite(String),
}

impl From<rusqlite::Error> for StoreError {
    fn from(e: rusqlite::Error) -> Self {
        use rusqlite::ErrorCode::{DatabaseCorrupt, NotADatabase};
        if let rusqlite::Error::SqliteFailure(f, _) = &e
            && matches!(f.code, DatabaseCorrupt | NotADatabase)
        {
            return StoreError::Corrupt;
        }
        StoreError::Sqlite(e.to_string())
    }
}

/// Invalid [`IssuerConfig`](crate::IssuerConfig).
#[derive(Debug, thiserror::Error)]
pub enum ConfigError {
    /// A setting is invalid; the message names it.
    #[error("invalid oauth config: {0}")]
    Invalid(&'static str),
    /// The store could not be consulted.
    #[error(transparent)]
    Store(#[from] StoreError),
}

/// Errors from registration, consent and administration calls.
#[derive(Debug, thiserror::Error)]
pub enum OAuthError {
    /// RFC 7591 `invalid_client_metadata`.
    #[error("invalid_client_metadata: {0}")]
    InvalidClientMetadata(String),
    /// RFC 7591 `invalid_redirect_uri`.
    #[error("invalid_redirect_uri: {0}")]
    InvalidRedirectUri(String),
    /// Malformed request.
    #[error("invalid_request: {0}")]
    InvalidRequest(String),
    /// The decision token or binding secret did not match.
    #[error("unauthorized")]
    Unauthorized,
    /// No such pending consent / object.
    #[error("not found")]
    NotFound,
    /// The consent expired.
    #[error("expired")]
    Expired,
    /// The consent was already decided.
    #[error("already decided")]
    AlreadyDecided,
    /// Granted scopes exceed what was requested/allowed, or none were granted.
    #[error("invalid_scope")]
    InvalidScope,
    /// Too many requests from this caller.
    #[error("rate limited")]
    RateLimited,
    /// A global capacity limit was reached.
    #[error("capacity reached")]
    Capacity,
    /// Registration is disabled.
    #[error("disabled")]
    Disabled,
    /// Randomness or storage failed.
    #[error("internal error")]
    Internal,
    /// Store failure.
    #[error("storage error")]
    Store(#[from] StoreError),
}

impl OAuthError {
    /// OAuth error code for the wire.
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidClientMetadata(_) => "invalid_client_metadata",
            Self::InvalidRedirectUri(_) => "invalid_redirect_uri",
            Self::InvalidRequest(_) | Self::Disabled => "invalid_request",
            Self::Unauthorized => "access_denied",
            Self::NotFound => "not_found",
            Self::Expired => "expired",
            Self::AlreadyDecided => "already_decided",
            Self::InvalidScope => "invalid_scope",
            Self::RateLimited => "slow_down",
            Self::Capacity => "temporarily_unavailable",
            Self::Internal | Self::Store(_) => "server_error",
        }
    }

    /// Suggested HTTP status.
    pub fn status(&self) -> u16 {
        match self {
            Self::InvalidClientMetadata(_)
            | Self::InvalidRedirectUri(_)
            | Self::InvalidRequest(_)
            | Self::InvalidScope
            | Self::AlreadyDecided => 400,
            Self::Unauthorized => 403,
            Self::NotFound => 404,
            Self::Expired => 410,
            Self::Disabled => 404,
            Self::RateLimited => 429,
            Self::Capacity => 503,
            Self::Internal | Self::Store(_) => 500,
        }
    }

    /// RFC 6749-style JSON error body with a generic description.
    pub fn body(&self) -> Value {
        json!({ "error": self.code(), "error_description": self.to_string() })
    }
}
