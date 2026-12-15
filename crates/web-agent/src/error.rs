//! Typed failures of the web-chat driver, with messages a user can act on.

use crate::adapter::SiteAdapter;
use std::fmt;

/// What went wrong, coarsely. Each code has a user-actionable default message.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ErrorCode {
    /// Not signed in, session expired, or redirected away from the site's origin.
    Authentication,
    /// The page does not look like the structure the driver understands.
    UiContract,
    /// The connector was not found in (or did not stay in) the composer; nothing was sent.
    ConnectorMismatch,
    /// Send may or may not have happened; the prompt is never resent.
    SubmissionAmbiguous,
    /// The turn ended without proof of a stable final answer.
    CompletionAmbiguous,
    /// The site is rate limiting.
    RateLimited,
    /// The site or the browser reported a terminal error.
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

    /// What the user can do about it, worded for `site`.
    pub fn advice(self, site: &dyn SiteAdapter) -> String {
        let name = site.name();
        match self {
            Self::Authentication => format!(
                "{name} is not signed in; sign in from {}",
                site.settings_hint()
            ),
            Self::UiContract => {
                format!("the {name} page did not look as expected; its interface may have changed")
            }
            Self::ConnectorMismatch => format!(
                "the CodeMCP connector was not found in the {name} composer: {}",
                site.connector_hint()
            ),
            Self::SubmissionAmbiguous => {
                "it is unknown whether the prompt was sent; it will not be sent again".to_owned()
            }
            Self::CompletionAmbiguous => {
                format!("the {name} turn did not reach a provable final state")
            }
            Self::RateLimited => format!("{name} is rate limiting this account; retry later"),
            Self::Upstream => format!("{name} reported an error or the browser tab closed"),
            Self::Cancelled => "the turn was cancelled".to_owned(),
            Self::ModelMismatch => format!("the requested {name} model could not be selected"),
            Self::EffortMismatch => {
                format!("the requested {name} reasoning effort could not be selected")
            }
            Self::Challenge => format!(
                "{name} is asking for human verification; complete it yourself in the browser from {}",
                site.settings_hint()
            ),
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
    /// The site label (`ChatGPT Web`) the driver stamped on the error; empty for an error built elsewhere.
    pub site: &'static str,
}

impl DriverError {
    /// Builds an error whose message is `message`.
    pub fn new(code: ErrorCode, op: &str, message: impl Into<String>) -> Self {
        Self {
            code,
            op: op.to_owned(),
            message: message.into(),
            source: None,
            site: "",
        }
    }

    /// Attaches the underlying failure.
    #[must_use]
    pub fn with_source(mut self, source: impl std::error::Error + Send + Sync + 'static) -> Self {
        self.source = Some(Box::new(source));
        self
    }

    /// Stamps the site label shown in front of the message.
    #[must_use]
    pub fn with_site(mut self, site: &'static str) -> Self {
        self.site = site;
        self
    }

    /// Builds an error with the code's default actionable message for `site`.
    pub fn actionable(site: &dyn SiteAdapter, code: ErrorCode, op: &str) -> Self {
        Self::new(code, op, code.advice(site))
    }
}

impl fmt::Display for DriverError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(if self.site.is_empty() {
            "web chat"
        } else {
            self.site
        })?;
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

/// An unusable [`crate::DriverOptions`] value.
#[derive(Debug, thiserror::Error)]
#[error("web chat driver {0}")]
pub struct OptionsError(pub String);
