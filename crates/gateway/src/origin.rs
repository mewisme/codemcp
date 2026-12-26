//! Request policy of a Cloudflare tunnel: how a request that arrived through the tunnel is authenticated and which
//! tool categories it may use. It speaks the same MCP over HTTP as the local listener and calls the same dispatcher.
//!
//! The router is served *in memory* by the tunnel (no socket, no port): the connector token only authenticates the
//! tunnel to Cloudflare, so network position proves nothing. Every request must carry its own proof (a verified
//! Cloudflare Access assertion, or the Quick Tunnel bearer token), the `Host` must be the tunnel's public name
//! (misrouted or rebinding traffic is refused) and a browser `Origin` must be allow-listed.

use crate::endpoint::tokens_equal;
use crate::http::{
    Credential, Principal, credential, dispatch, hdr, insufficient_scope, invalid_request,
    json_error, unauthenticated,
};
use crate::hub::Hub;
use crate::tokens::{Connection, QUICK_PRINCIPAL, SECRET_PREFIX, TokenStore};
use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::Response;
use axum::routing::post;
use axum::{Router, extract::DefaultBodyLimit};
use codemcp_cloudflare::{AccessError, AccessVerifier};
use codemcp_mcp::{MAX_REQUEST_BYTES, McpServer};
use codemcp_protocol::Category;
use std::sync::{Arc, Weak};

/// How callers prove who they are.
pub enum OriginAuth {
    /// Cloudflare Access: a signed assertion in `Cf-Access-Jwt-Assertion`; `hostname` is the public name.
    Access {
        /// Verifier for the team's assertions.
        verifier: Arc<AccessVerifier>,
        /// Public hostname routed to this origin.
        hostname: String,
    },
    /// Quick Tunnel: a per-run bearer token; `hostname` is the `*.trycloudflare.com` name the tunnel was assigned
    /// (set once provisioning returns; requests arriving before that are refused).
    QuickToken {
        /// Per-run bearer token (the system token, refused once the owner switches it off).
        token: String,
        /// Managed tokens allowed on remote connections.
        tokens: Arc<TokenStore>,
        /// The assigned public name, filled in after provisioning.
        hostname: Arc<std::sync::OnceLock<String>>,
    },
    /// Named Tunnel: managed tokens that name the `named` connection; never the system token.
    NamedToken {
        /// The token store.
        tokens: Arc<TokenStore>,
        /// Public hostname routed to this origin.
        hostname: String,
        /// Where OAuth metadata comes from while OAuth is on for this hostname.
        hub: Weak<Hub>,
    },
}

/// Listener settings.
pub struct OriginConfig {
    /// Authentication scheme.
    pub auth: OriginAuth,
    /// Tool categories this origin may expose.
    pub scopes: Vec<Category>,
    /// Browser origins allowed in addition to the tunnel's own hostname.
    pub allowed_origins: Vec<String>,
    /// Transport label shown to the dispatcher.
    pub transport: &'static str,
}

struct State_ {
    server: Arc<McpServer>,
    cfg: OriginConfig,
}

/// Builds the in-memory router for one tunnel route. Nothing is bound or spawned.
pub fn router(server: Arc<McpServer>, cfg: OriginConfig) -> Router {
    let st = Arc::new(State_ { server, cfg });
    Router::new()
        .route("/mcp", post(handle))
        .layer(DefaultBodyLimit::max(MAX_REQUEST_BYTES))
        .with_state(st)
}

fn host_only(h: &str) -> &str {
    h.rsplit_once(':')
        .filter(|(_, p)| p.chars().all(|c| c.is_ascii_digit()))
        .map_or(h, |(a, _)| a)
}

fn host_ok(auth: &OriginAuth, host: &str) -> bool {
    let h = host_only(host).to_ascii_lowercase();
    match auth {
        OriginAuth::Access { hostname, .. } | OriginAuth::NamedToken { hostname, .. } => {
            h == hostname.to_ascii_lowercase()
        }
        OriginAuth::QuickToken { hostname, .. } => hostname
            .get()
            .is_some_and(|assigned| h == assigned.to_ascii_lowercase()),
    }
}

fn origin_ok(cfg: &OriginConfig, headers: &HeaderMap, host: &str) -> bool {
    let Some(o) = headers.get(header::ORIGIN) else {
        return true;
    };
    let Ok(o) = o.to_str() else { return false };
    o == format!("https://{}", host_only(host)) || cfg.allowed_origins.iter().any(|a| a == o)
}

async fn handle(State(st): State<Arc<State_>>, headers: HeaderMap, body: Bytes) -> Response {
    let Some(host) = hdr(&headers, "host") else {
        return json_error(StatusCode::FORBIDDEN, -32600, "forbidden host");
    };
    if !host_ok(&st.cfg.auth, host) {
        return json_error(StatusCode::FORBIDDEN, -32600, "forbidden host");
    }
    if !origin_ok(&st.cfg, &headers, host) {
        return json_error(StatusCode::FORBIDDEN, -32600, "forbidden origin");
    }
    // A managed token is narrowed to what both it and this origin allow.
    let mut managed_scopes = None;
    let principal = match &st.cfg.auth {
        OriginAuth::Access { verifier, .. } => {
            let token = hdr(&headers, "cf-access-jwt-assertion").unwrap_or("");
            match verifier.verify(token).await {
                Ok(id) => id.principal,
                Err(AccessError::NotAllowed) => {
                    return json_error(StatusCode::FORBIDDEN, -32600, "caller is not authorized");
                }
                Err(AccessError::KeysUnavailable) => {
                    return json_error(
                        StatusCode::SERVICE_UNAVAILABLE,
                        -32603,
                        "authentication is temporarily unavailable",
                    );
                }
                Err(_) => return unauthenticated(None, None),
            }
        }
        OriginAuth::QuickToken {
            token: expected,
            tokens,
            ..
        } => match credential(&headers) {
            Credential::Bearer(p) if p.starts_with(SECRET_PREFIX) => {
                let Some(mut grant) = tokens.authenticate(p, Connection::Remote) else {
                    return unauthenticated(Some("invalid_token"), None);
                };
                grant.scopes.retain(|c| st.cfg.scopes.contains(c));
                if grant.scopes.is_empty() {
                    return insufficient_scope();
                }
                managed_scopes = Some(grant.scopes);
                grant.principal
            }
            Credential::Bearer(p) if tokens_equal(p, expected) && tokens.legacy_accepted() => {
                tokens.legacy_used();
                QUICK_PRINCIPAL.to_owned()
            }
            Credential::Bearer(_) => return unauthenticated(Some("invalid_token"), None),
            Credential::Missing => return unauthenticated(None, None),
            Credential::Invalid => return invalid_request(None),
        },
        OriginAuth::NamedToken {
            tokens,
            hostname,
            hub,
        } => {
            let metadata = hub
                .upgrade()
                .and_then(|h| h.oauth_manager()?.resource_metadata_url(hostname));
            let metadata = metadata.as_deref();
            match credential(&headers) {
                Credential::Bearer(p) => {
                    let Some(mut grant) = tokens.authenticate(p, Connection::Named) else {
                        return unauthenticated(Some("invalid_token"), metadata);
                    };
                    grant.scopes.retain(|c| st.cfg.scopes.contains(c));
                    if grant.scopes.is_empty() {
                        return insufficient_scope();
                    }
                    managed_scopes = Some(grant.scopes);
                    grant.principal
                }
                Credential::Missing => return unauthenticated(None, metadata),
                Credential::Invalid => return invalid_request(metadata),
            }
        }
    };
    dispatch(
        &st.server,
        &Principal {
            id: &principal,
            transport: st.cfg.transport,
            scopes: Some(managed_scopes.as_deref().unwrap_or(&st.cfg.scopes)),
        },
        &headers,
        &body,
    )
    .await
}
