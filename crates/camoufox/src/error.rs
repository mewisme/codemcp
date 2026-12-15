//! Errors of the Camoufox runtime.

/// Failure of a launch, a protocol exchange or a page operation.
#[derive(Debug, thiserror::Error)]
pub enum Error {
    /// The operating system refused an operation (spawn, pipe, file).
    #[error("io: {0}")]
    Io(String),
    /// The browser answered with a protocol error.
    #[error("browser protocol error: {0}")]
    Protocol(String),
    /// An operation did not finish in time.
    #[error("timed out: {0}")]
    Timeout(String),
    /// The browser process or its pipe is gone.
    #[error("browser closed: {0}")]
    Closed(String),
    /// The platform cannot run this runtime.
    #[error("unsupported platform: {0}")]
    Unsupported(String),
}

/// Result alias for this crate.
pub type Result<T> = std::result::Result<T, Error>;

impl From<std::io::Error> for Error {
    fn from(error: std::io::Error) -> Self {
        Self::Io(error.to_string())
    }
}
