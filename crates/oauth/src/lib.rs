//! Minimal single-owner OAuth 2.1 authorization server and resource-server token verification
//! for the CodeMCP gateway.
//!
//! This crate is a pure library: no web server, no UI. HTTP routing and the owner consent
//! surface call into [`OAuthServer`]. Time is injected through [`Clock`].

mod client;
mod clock;
mod config;
mod error;
mod redirect;
mod resolver;
mod server;
mod store;
mod types;
mod util;

pub use client::{BoxFuture, ClientMeta, ClientResolver, ResolveError, parse_cimd_document};
pub use clock::{Clock, ManualClock, SystemClock};
pub use config::IssuerConfig;
pub use error::{ConfigError, OAuthError, StoreError};
pub use redirect::{is_loopback_host, redirect_matches, validate_redirect_uri};
pub use resolver::{HttpClientResolver, MAX_DOCUMENT_BYTES, Resolve, SystemDns, is_public_ip};
pub use server::OAuthServer;
pub use store::{IssuedFor, SCHEMA_VERSION, Store};
pub use types::{
    AuthorizeError, AuthorizeParams, BrowserBinding, BrowserPoll, ClientIdentity, Decision,
    GrantStatus, GrantView, NewStaticClient, Page, PendingConsent, PendingView, RevokedGrant,
    StaticClientView, TokenResult, VerifiedToken, VerifyError, WorkspaceBinding,
};
pub use util::{consent_code, pkce_challenge, sanitize_display};
