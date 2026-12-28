//! Public data types.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::util::{ct_eq, sha256_hex};

/// How much the consent UI may trust the client's self-description.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "value", rename_all = "camelCase")]
pub enum ClientIdentity {
    /// Metadata fetched from the client's own https document; only the host is verified.
    CimdVerifiedDocument {
        /// Host serving the document.
        host: String,
    },
    /// Registered through dynamic client registration; name and redirect URIs are unverified.
    DynamicUnverified,
    /// A client known to the owner by name.
    Known(String),
}

/// The workspace a grant is bound to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceBinding {
    /// Workspace identity.
    pub identity: String,
    /// Activation generation at approval time.
    pub generation: u64,
}

/// The owner's decision on a pending consent.
#[derive(Debug, Clone)]
pub struct Decision {
    /// Approve or deny.
    pub approve: bool,
    /// Scopes the owner grants (must be a non-empty subset of the allowed scopes).
    pub scopes_granted: Vec<String>,
    /// Optional workspace binding stored with the grant.
    pub workspace: Option<WorkspaceBinding>,
}

/// Raw authorization request parameters (all optional so absence can be reported precisely).
#[derive(Debug, Clone, Default)]
pub struct AuthorizeParams {
    /// `response_type`.
    pub response_type: Option<String>,
    /// `client_id`.
    pub client_id: Option<String>,
    /// `redirect_uri`.
    pub redirect_uri: Option<String>,
    /// `code_challenge`.
    pub code_challenge: Option<String>,
    /// `code_challenge_method`.
    pub code_challenge_method: Option<String>,
    /// `state`.
    pub state: Option<String>,
    /// `scope`.
    pub scope: Option<String>,
    /// RFC 8707 `resource`.
    pub resource: Option<String>,
    /// Origin the browser request came from, shown to the owner as untrusted text.
    pub request_origin: Option<String>,
    /// Remote address of the request (for rate limits; empty or `None` when unknown).
    pub remote: Option<String>,
}

impl AuthorizeParams {
    /// Builds parameters from decoded query pairs; a repeated parameter is an error.
    pub fn from_pairs(pairs: &[(String, String)]) -> Result<Self, AuthorizeError> {
        let mut p = Self::default();
        for (k, v) in pairs {
            let slot = match k.as_str() {
                "response_type" => &mut p.response_type,
                "client_id" => &mut p.client_id,
                "redirect_uri" => &mut p.redirect_uri,
                "code_challenge" => &mut p.code_challenge,
                "code_challenge_method" => &mut p.code_challenge_method,
                "state" => &mut p.state,
                "scope" => &mut p.scope,
                "resource" => &mut p.resource,
                _ => continue,
            };
            if slot.replace(v.clone()).is_some() {
                return Err(AuthorizeError::Page {
                    error: "invalid_request".to_owned(),
                    description: "repeated parameter".to_owned(),
                });
            }
        }
        Ok(p)
    }
}

/// Hash of the secret the HTTP layer keeps in an HttpOnly cookie for the browser session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BrowserBinding {
    /// Lowercase hex SHA-256 of the secret.
    pub secret_hash: String,
}

impl BrowserBinding {
    /// Derives the binding from the raw cookie secret.
    pub fn from_secret(secret: &str) -> Self {
        Self {
            secret_hash: sha256_hex(secret),
        }
    }

    pub(crate) fn matches(&self, secret: &str) -> bool {
        ct_eq(&self.secret_hash, &sha256_hex(secret))
    }
}

/// Result of a successful `begin_authorization`.
#[derive(Debug, Clone)]
pub struct PendingConsent {
    /// Pending consent id (also shown in the consent UI).
    pub id: String,
    /// Raw decision token, returned once; hand it only to the trusted UI.
    pub decision_token: String,
    /// Expiry in milliseconds since the epoch.
    pub expires_ms: i64,
}

/// Sanitised facts about a pending consent for the owner UI.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingView {
    /// Pending consent id.
    pub id: String,
    /// The [short code](crate::consent_code) the waiting browser shows for this request.
    pub code: String,
    /// Client display name (plain text, sanitised).
    pub client_display: String,
    /// Client identifier.
    pub client_id: String,
    /// How the client was identified.
    pub identity: ClientIdentity,
    /// Redirect URI the result will be sent to.
    pub redirect_uri: String,
    /// Host of the redirect URI.
    pub redirect_host: String,
    /// True for loopback redirects.
    pub redirect_loopback: bool,
    /// Scopes the client asked for.
    pub scopes_requested: Vec<String>,
    /// Scopes the owner may grant.
    pub scopes_allowed: Vec<String>,
    /// Resource the token would be bound to.
    pub resource: String,
    /// True when the client did not send `resource`.
    pub resource_omitted: bool,
    /// Issuer string.
    pub issuer: String,
    /// Sanitised request origin, when known.
    pub request_origin: Option<String>,
    /// Creation time.
    pub created_ms: i64,
    /// Expiry time.
    pub expires_ms: i64,
}

/// What the waiting browser should do next.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BrowserPoll {
    /// Owner has not decided yet.
    Waiting,
    /// Approved: redirect the browser here (delivered once).
    Redirect(String),
    /// Denied: redirect with `error=access_denied` (delivered once).
    Denied(String),
    /// The consent expired; redirect with `error=access_denied`.
    Expired(String),
    /// Unknown id, wrong binding or already delivered.
    Unknown,
}

/// Why an authorization request failed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AuthorizeError {
    /// Before the redirect URI is validated: show an error page, never redirect.
    Page {
        /// OAuth error code.
        error: String,
        /// Human-readable text (no secrets).
        description: String,
    },
    /// After validation: redirect the browser to `url` (already carries error, state, iss).
    Redirect {
        /// OAuth error code.
        error: String,
        /// Fully built redirect URL.
        url: String,
    },
}

/// Outcome of the token endpoint.
#[derive(Debug, Clone, PartialEq)]
pub enum TokenResult {
    /// Success body.
    Ok(Value),
    /// Error status and RFC 6749 body.
    Err {
        /// HTTP status.
        status: u16,
        /// `{error, error_description}`.
        body: Value,
    },
}

/// A verified access token.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedToken {
    /// Grant id.
    pub grant_id: String,
    /// Client id.
    pub client_id: String,
    /// Subject (`owner`).
    pub subject: String,
    /// Scopes carried by the token.
    pub scopes: Vec<String>,
    /// Audience.
    pub resource: String,
    /// Token expiry.
    pub expires_ms: i64,
    /// Workspace binding of the grant.
    pub workspace: Option<WorkspaceBinding>,
    /// `oauth:` + 16 hex of sha256(issuer|client_id|grant_id); distinct from the local principal.
    pub principal: String,
}

/// Why an access token was rejected (the HTTP layer maps these to 401/403).
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum VerifyError {
    /// No bearer token presented.
    #[error("missing token")]
    Missing,
    /// The token could not be looked up, so nothing is known about it.
    #[error("token store unavailable")]
    Unavailable,
    /// Unknown or malformed token.
    #[error("invalid token")]
    Invalid,
    /// Token expired.
    #[error("expired token")]
    Expired,
    /// Token or grant revoked.
    #[error("revoked token")]
    Revoked,
    /// Token was not minted for this issuer/resource.
    #[error("wrong audience")]
    WrongAudience,
    /// Token lacks a required scope.
    #[error("insufficient scope")]
    InsufficientScope {
        /// The scope that was required.
        needed: String,
    },
}

/// Lifecycle state of a grant.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum GrantStatus {
    /// Usable.
    Active,
    /// Revoked by the owner or by reuse detection.
    Revoked,
    /// Past its lifetime.
    Expired,
}

/// Owner-visible description of a grant (no secrets or hashes).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GrantView {
    /// Grant id.
    pub id: String,
    /// Client id.
    pub client_id: String,
    /// Client display name at approval time.
    pub client_display: String,
    /// Client identity class at approval time.
    pub identity: ClientIdentity,
    /// Granted scopes.
    pub scopes: Vec<String>,
    /// Creation time.
    pub created_ms: i64,
    /// Last time a token of the grant was used or refreshed.
    pub last_used_ms: i64,
    /// Expiry of the grant.
    pub expires_ms: i64,
    /// Status.
    pub status: GrantStatus,
    /// Workspace binding.
    pub workspace: Option<WorkspaceBinding>,
}

/// Pagination for [`OAuthServer::list_grants`](crate::OAuthServer::list_grants).
#[derive(Debug, Clone, Copy)]
pub struct Page {
    /// Rows to skip.
    pub offset: usize,
    /// Maximum rows (capped at 200).
    pub limit: usize,
}

impl Default for Page {
    fn default() -> Self {
        Self {
            offset: 0,
            limit: 50,
        }
    }
}

/// An owner-created client (never carries the secret).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StaticClientView {
    /// Client identifier.
    pub client_id: String,
    /// Display name.
    pub name: String,
    /// Registered redirect URIs.
    pub redirect_uris: Vec<String>,
    /// Creation time.
    pub created_ms: i64,
}

/// A freshly created owner client; the only time the secret is available.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewStaticClient {
    /// The stored client.
    pub client: StaticClientView,
    /// Client secret, shown once.
    pub client_secret: String,
}

/// A grant that was revoked, with the principal id its tokens authenticate as (so the gateway can fence what it
/// controlled).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RevokedGrant {
    /// Grant id.
    pub grant_id: String,
    /// Client id.
    pub client_id: String,
    /// `oauth:` principal id of the grant.
    pub principal: String,
}
