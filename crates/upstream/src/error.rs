//! Error type, bounding and secret scrubbing, and mapping of SDK errors.

use std::collections::VecDeque;
use std::error::Error as StdError;
use std::sync::{Mutex, PoisonError};

use rmcp::ErrorData;
use rmcp::service::ServiceError;
use rmcp::transport::DynamicTransportError;
use rmcp::transport::auth::AuthError;
use rmcp::transport::streamable_http_client::{
    AuthRequiredError, InsufficientScopeError, StreamableHttpError,
};

use crate::{PROTOCOL_VERSION, Secretish};

/// Why an operation failed. Messages are bounded and never contain header or environment values.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum UpstreamError {
    /// The server does not speak [`PROTOCOL_VERSION`] through `server/discover`.
    #[error("server does not support MCP {PROTOCOL_VERSION} (it offers: {supported:?})")]
    IncompatibleProtocol {
        /// Versions the server named, if any.
        supported: Vec<String>,
    },
    /// The server refused the credentials (401/403).
    #[error("authorization required")]
    AuthRequired {
        /// The `WWW-Authenticate` challenge.
        www_authenticate: Option<String>,
        /// The credentials are valid but not enough (403): a renewed token would be refused as well.
        forbidden: bool,
    },
    /// The request was not delivered.
    #[error("upstream unavailable: {0}")]
    Unavailable(String),
    /// The caller cancelled.
    #[error("cancelled (request sent: {sent})")]
    Cancelled {
        /// The request may have reached the server.
        sent: bool,
    },
    /// The deadline passed.
    #[error("timed out (request sent: {sent})")]
    Timeout {
        /// The request may have reached the server.
        sent: bool,
    },
    /// The request may have reached the server and its effect is unknown. Never retry it automatically.
    #[error("outcome unknown: {0}")]
    UnknownOutcome(String),
    /// The server broke the protocol.
    #[error("protocol error: {0}")]
    Protocol(String),
    /// A response or listing exceeded a bound.
    #[error("response exceeds the configured limit")]
    TooLarge,
    /// A JSON-RPC error from the server.
    #[error("server error {code}: {message}")]
    Remote {
        /// JSON-RPC code.
        code: i64,
        /// Server message.
        message: String,
    },
    /// Refused locally before anything was sent: scheme, address or header policy.
    #[error("blocked: {0}")]
    Blocked(String),
}

const MAX_MESSAGE: usize = 1024;
/// Shorter configuration values are not scrubbed: replacing them would garble messages and they cannot be secrets.
const MIN_SECRET: usize = 4;

/// Tokens remembered beyond the configured values; older ones have expired.
const REMEMBERED: usize = 8;

/// Removes configured values from text that originates at the server or in the OS.
#[derive(Default)]
pub(crate) struct Redactor(Vec<String>, Mutex<VecDeque<String>>);

impl Redactor {
    pub(crate) fn new(values: &[(String, Secretish)]) -> Self {
        let mut secrets: Vec<String> = Vec::new();
        for (_, value) in values {
            let value = value.expose();
            let token = value.split_once(' ').map(|(_, token)| token);
            for secret in std::iter::once(value).chain(token) {
                if secret.len() >= MIN_SECRET {
                    secrets.push(secret.to_owned());
                }
            }
        }
        // Longest first, so a value containing another is removed whole.
        secrets.sort_by_key(|s| std::cmp::Reverse(s.len()));
        Self(secrets, Mutex::default())
    }

    /// Adds a secret learned after the connection started, such as an access token.
    pub(crate) fn remember(&self, secret: &str) {
        let mut recent = self.1.lock().unwrap_or_else(PoisonError::into_inner);
        if secret.len() >= MIN_SECRET && !recent.iter().any(|s| s == secret) {
            if recent.len() == REMEMBERED {
                recent.pop_front();
            }
            recent.push_back(secret.to_owned());
        }
    }

    pub(crate) fn scrub(&self, text: &str) -> String {
        let mut out = text.to_owned();
        let recent = self.1.lock().unwrap_or_else(PoisonError::into_inner);
        for secret in self.0.iter().chain(recent.iter()) {
            if out.contains(secret.as_str()) {
                out = out.replace(secret.as_str(), "[redacted]");
            }
        }
        out
    }

    /// Scrubbed and bounded.
    pub(crate) fn message(&self, text: &str) -> String {
        let mut out = self.scrub(text);
        if out.len() > MAX_MESSAGE {
            let mut end = MAX_MESSAGE;
            while !out.is_char_boundary(end) {
                end -= 1;
            }
            out.truncate(end);
            out.push('…');
        }
        out
    }

    /// The error of a JSON-RPC error reply.
    pub(crate) fn remote(&self, error: &ErrorData) -> UpstreamError {
        if error.code.0 == -32022 {
            return UpstreamError::IncompatibleProtocol {
                supported: supported_versions(error),
            };
        }
        UpstreamError::Remote {
            code: i64::from(error.code.0),
            message: self.message(&error.message),
        }
    }

    /// The error of a request that was handed to the transport. Anything that does not prove non-delivery is an
    /// unknown outcome.
    pub(crate) fn after_send(&self, error: ServiceError) -> UpstreamError {
        match error {
            ServiceError::McpError(e) => self.remote(&e),
            ServiceError::TransportSend(e) => self.transport(&e),
            ServiceError::ResponseTooLarge { .. } => UpstreamError::TooLarge,
            ServiceError::Timeout { .. } => UpstreamError::Timeout { sent: true },
            ServiceError::UnexpectedResponse | ServiceError::ResponseDecode { .. } => {
                UpstreamError::Protocol("unexpected response".into())
            }
            other => UpstreamError::UnknownOutcome(self.message(&other.to_string())),
        }
    }

    /// The error of a failed transport send.
    pub(crate) fn transport(&self, error: &DynamicTransportError) -> UpstreamError {
        let root: &(dyn StdError + 'static) = error.error.as_ref();
        let mut source = Some(root);
        while let Some(current) = source {
            if let Some(e) = current.downcast_ref::<AuthRequiredError>() {
                return auth(&e.www_authenticate_header, false);
            }
            if let Some(e) = current.downcast_ref::<InsufficientScopeError>() {
                return auth(&e.www_authenticate_header, true);
            }
            if let Some(e) = current.downcast_ref::<reqwest::Error>()
                && e.is_connect()
            {
                return UpstreamError::Unavailable("connection failed".into());
            }
            if let Some(e) = current.downcast_ref::<StreamableHttpError<reqwest::Error>>() {
                match e {
                    StreamableHttpError::Client(e) if e.is_connect() => {
                        return UpstreamError::Unavailable("connection failed".into());
                    }
                    // The token source failed before anything was sent.
                    StreamableHttpError::Auth(AuthError::AuthorizationRequired) => {
                        return UpstreamError::AuthRequired {
                            www_authenticate: None,
                            forbidden: false,
                        };
                    }
                    StreamableHttpError::Auth(AuthError::InternalError(m)) => {
                        return UpstreamError::Unavailable(self.message(m));
                    }
                    StreamableHttpError::AuthRequired(e) => {
                        return auth(&e.www_authenticate_header, false);
                    }
                    StreamableHttpError::InsufficientScope(e) => {
                        return auth(&e.www_authenticate_header, true);
                    }
                    StreamableHttpError::ResponseBodyTooLarge { .. } => {
                        return UpstreamError::TooLarge;
                    }
                    StreamableHttpError::UnexpectedServerResponse(text) => {
                        if text.starts_with("HTTP 3") {
                            return UpstreamError::Blocked("redirect refused".into());
                        }
                        if text.starts_with("HTTP 401") || text.starts_with("HTTP 403") {
                            return UpstreamError::AuthRequired {
                                www_authenticate: None,
                                forbidden: text.starts_with("HTTP 403"),
                            };
                        }
                    }
                    _ => {}
                }
            }
            source = current.source();
        }
        let mut text = root.to_string();
        let mut source = root.source();
        while let Some(current) = source {
            text = format!("{text}: {current}");
            source = current.source();
        }
        UpstreamError::UnknownOutcome(self.message(&text))
    }
}

fn auth(challenge: &str, forbidden: bool) -> UpstreamError {
    UpstreamError::AuthRequired {
        www_authenticate: Some(challenge.chars().take(MAX_MESSAGE).collect()),
        forbidden,
    }
}

fn supported_versions(error: &ErrorData) -> Vec<String> {
    error
        .data
        .as_ref()
        .and_then(|d| d.get("supported"))
        .and_then(|v| v.as_array())
        .map(|list| {
            list.iter()
                .filter_map(|v| v.as_str())
                .take(16)
                .map(|v| v.chars().take(32).collect())
                .collect()
        })
        .unwrap_or_default()
}
