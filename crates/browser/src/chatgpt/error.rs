//! Typed failures of the ChatGPT driver, with messages a user can act on.

use std::fmt;

/// What went wrong, coarsely. Each code has a user-actionable default message.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ErrorCode {
    /// Not signed in, session expired, or redirected away from chatgpt.com.
    Authentication,
    /// The page does not look like the structure the driver understands.
    UiContract,
    /// The connector was not found in (or did not stay in) the composer; nothing was sent.
    ConnectorMismatch,
    /// Send may or may not have happened; the prompt is never resent.
    SubmissionAmbiguous,
    /// The turn ended without proof of a stable final answer.
    CompletionAmbiguous,
    /// ChatGPT is rate limiting.
    RateLimited,
    /// ChatGPT or the browser reported a terminal error.
    Upstream,
    /// The turn was cancelled.
    Cancelled,
    /// The requested model could not be selected and verified.
    ModelMismatch,
    /// The requested reasoning effort could not be selected and verified.
    EffortMismatch,
    /// A human-verification challenge is showing; it is never automated.
    Challenge,
}

impl ErrorCode {
    /// Stable snake_case name.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Authentication => "authentication",
            Self::UiContract => "ui_contract",
            Self::ConnectorMismatch => "connector_mismatch",
            Self::SubmissionAmbiguous => "submission_ambiguous",
            Self::CompletionAmbiguous => "completion_ambiguous",
            Self::RateLimited => "rate_limited",
            Self::Upstream => "upstream",
            Self::Cancelled => "cancelled",
            Self::ModelMismatch => "model_mismatch",
            Self::EffortMismatch => "effort_mismatch",
            Self::Challenge => "challenge",
        }
    }

    /// What the user can do about it.
    pub fn advice(self) -> &'static str {
        match self {
            Self::Authentication => {
                "ChatGPT is not signed in; sign in from CodeMCP Settings > Browser & Providers"
            }
            Self::UiContract => {
                "the ChatGPT page did not look as expected; its interface may have changed"
            }
            Self::ConnectorMismatch => {
                "the CodeMCP connector was not found in the ChatGPT composer: connect it in ChatGPT (Settings > Connectors) with the same name as set in CodeMCP"
            }
            Self::SubmissionAmbiguous => {
                "it is unknown whether the prompt was sent; it will not be sent again"
            }
            Self::CompletionAmbiguous => "the ChatGPT turn did not reach a provable final state",
            Self::RateLimited => "ChatGPT is rate limiting this account; retry later",
            Self::Upstream => "ChatGPT reported an error or the browser tab closed",
            Self::Cancelled => "the turn was cancelled",
            Self::ModelMismatch => "the requested ChatGPT model could not be selected",
            Self::EffortMismatch => "the requested ChatGPT reasoning effort could not be selected",
            Self::Challenge => {
                "ChatGPT is asking for human verification; complete it yourself in the browser from CodeMCP Settings > Browser & Providers"
            }
        }
    }
}

impl fmt::Display for ErrorCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// A failed driver operation.
#[derive(Debug)]
pub struct DriverError {
    /// Coarse kind.
    pub code: ErrorCode,
    /// The step that failed (`preflight`, `submit`, `turn` ...).
    pub op: String,
    /// What happened, in user terms.
    pub message: String,
    /// The underlying failure, when there is one.
    pub source: Option<Box<dyn std::error::Error + Send + Sync>>,
}

impl DriverError {
    /// Builds an error whose message is `message`.
    pub fn new(code: ErrorCode, op: &str, message: impl Into<String>) -> Self {
        Self {
            code,
            op: op.to_owned(),
            message: message.into(),
            source: None,
        }
    }

    /// Attaches the underlying failure.
    #[must_use]
    pub fn with_source(mut self, source: impl std::error::Error + Send + Sync + 'static) -> Self {
        self.source = Some(Box::new(source));
        self
    }

    /// Builds an error with the code's default actionable message.
    pub fn actionable(code: ErrorCode, op: &str) -> Self {
        Self::new(code, op, code.advice())
    }
}

impl fmt::Display for DriverError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "ChatGPT Web")?;
        if !self.op.is_empty() {
            write!(f, " {}", self.op)?;
        }
        write!(f, ": {}", self.message)?;
        if let Some(s) = &self.source {
            write!(f, " ({s})")?;
        }
        Ok(())
    }
}

impl std::error::Error for DriverError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        self.source
            .as_deref()
            .map(|e| e as &(dyn std::error::Error + 'static))
    }
}

/// An unusable [`crate::chatgpt::DriverOptions`] value.
#[derive(Debug, thiserror::Error)]
#[error("ChatGPT Web {0}")]
pub struct OptionsError(pub String);
