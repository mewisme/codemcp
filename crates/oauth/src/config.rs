//! Issuer configuration and the URL layout derived from it.

use url::Url;

use crate::error::ConfigError;
use crate::redirect::is_loopback_host;

/// Configuration of the authorization server / protected resource pair.
///
/// Canonical URL form (enforced by [`validate`](Self::validate)): scheme and host lowercase, no
/// default port, no query or fragment, no userinfo, and **no trailing slash** — `issuer` is
/// `https://host` or `https://host/path`, never `https://host/`. The same rule applies to
/// `resource`. Exactly one spelling is accepted so tokens' audience strings compare exactly.
#[derive(Debug, Clone)]
pub struct IssuerConfig {
    /// Canonical issuer identifier, e.g. `https://mcp.example.com`.
    pub issuer: String,
    /// Canonical MCP resource, e.g. `https://mcp.example.com/mcp`; same origin as the issuer.
    pub resource: String,
    /// Category scopes (`read`, `write`, `execute`, `network`, `control`).
    pub scopes_supported: Vec<String>,
    /// Development only: permits `http` for loopback hosts. Must be false otherwise.
    pub allow_loopback_http: bool,
    /// Authorization code lifetime (default 60 s).
    pub authorization_code_ttl_ms: i64,
    /// Access token lifetime (default 1 h).
    pub access_token_ttl_ms: i64,
    /// Refresh token lifetime (default 30 days, renewed on rotation).
    pub refresh_token_ttl_ms: i64,
    /// Pending consent lifetime (default 120 s).
    pub consent_ttl_ms: i64,
    /// Accept RFC 7591 dynamic registration.
    pub enable_dcr: bool,
    /// Accept OAuth Client ID Metadata Documents.
    pub enable_cimd: bool,
    /// Dynamic registrations allowed per remote address and hour (default 10).
    pub dcr_rate_per_hour: u32,
    /// Token endpoint requests per remote address, and per client and remote address, per minute (default 60).
    pub token_rate_per_minute: u32,
    /// Authorization requests per remote address, and per client and remote address, per minute (default 20).
    pub authorize_rate_per_minute: u32,
    /// Authorization requests that reach the owner per minute across all clients (default 6).
    pub authorize_global_per_minute: u32,
}

impl IssuerConfig {
    /// A configuration with the documented defaults and the five category scopes.
    pub fn new(issuer: impl Into<String>, resource: impl Into<String>) -> Self {
        Self {
            issuer: issuer.into(),
            resource: resource.into(),
            scopes_supported: ["read", "write", "execute", "network", "control"]
                .map(String::from)
                .to_vec(),
            allow_loopback_http: false,
            authorization_code_ttl_ms: 60_000,
            access_token_ttl_ms: 3_600_000,
            refresh_token_ttl_ms: 30 * 24 * 3_600_000,
            consent_ttl_ms: 120_000,
            enable_dcr: true,
            enable_cimd: true,
            dcr_rate_per_hour: 10,
            token_rate_per_minute: 60,
            authorize_rate_per_minute: 20,
            authorize_global_per_minute: 6,
        }
    }

    /// Checks every setting; see the type docs for the canonical URL rules.
    pub fn validate(&self) -> Result<(), ConfigError> {
        let issuer = canonical_url(&self.issuer, self.allow_loopback_http)?;
        let resource = canonical_url(&self.resource, self.allow_loopback_http)?;
        if issuer.origin() != resource.origin() {
            return Err(ConfigError::Invalid(
                "resource must share the issuer's origin",
            ));
        }
        if self.allow_loopback_http
            && !(issuer.host_str().is_some_and(is_loopback_host)
                && resource.host_str().is_some_and(is_loopback_host))
        {
            return Err(ConfigError::Invalid(
                "allow_loopback_http requires a loopback issuer and resource",
            ));
        }
        if self.scopes_supported.is_empty() {
            return Err(ConfigError::Invalid("scopes_supported must not be empty"));
        }
        for (i, s) in self.scopes_supported.iter().enumerate() {
            let ok = !s.is_empty()
                && s.len() <= 64
                && s.bytes()
                    .all(|b| (0x21..=0x7e).contains(&b) && b != b'"' && b != b'\\');
            if !ok {
                return Err(ConfigError::Invalid("scope names must be printable tokens"));
            }
            if self.scopes_supported[..i].contains(s) {
                return Err(ConfigError::Invalid("duplicate scope"));
            }
        }
        let ttls = [
            self.authorization_code_ttl_ms,
            self.access_token_ttl_ms,
            self.refresh_token_ttl_ms,
            self.consent_ttl_ms,
        ];
        if ttls.iter().any(|t| *t <= 0) {
            return Err(ConfigError::Invalid("lifetimes must be positive"));
        }
        if self.dcr_rate_per_hour == 0
            || self.token_rate_per_minute == 0
            || self.authorize_rate_per_minute == 0
            || self.authorize_global_per_minute == 0
        {
            return Err(ConfigError::Invalid("rate limits must be positive"));
        }
        Ok(())
    }

    fn issuer_path(&self) -> String {
        Url::parse(&self.issuer).map_or_else(
            |_| String::new(),
            |u| {
                let p = u.path();
                if p == "/" {
                    String::new()
                } else {
                    p.to_owned()
                }
            },
        )
    }

    /// Origin of the resource (scheme, host, port).
    pub(crate) fn origin(&self) -> String {
        Url::parse(&self.resource)
            .map_or_else(|_| String::new(), |u| u.origin().ascii_serialization())
    }

    /// Path-aware protected resource metadata URL (RFC 9728 §3.1).
    pub fn prm_url(&self) -> String {
        format!("{}{}", self.origin(), self.prm_paths().remove(0))
    }

    /// Paths to serve the protected resource metadata on: the path-aware one first, then the
    /// root alias.
    pub fn prm_paths(&self) -> Vec<String> {
        const ROOT: &str = "/.well-known/oauth-protected-resource";
        let path = Url::parse(&self.resource)
            .map(|u| u.path().to_owned())
            .unwrap_or_default();
        if path.is_empty() || path == "/" {
            vec![ROOT.to_owned()]
        } else {
            vec![format!("{ROOT}{path}"), ROOT.to_owned()]
        }
    }

    /// Paths to serve the authorization server metadata on: RFC 8414 path insertion first,
    /// then the OpenID Connect discovery fallbacks.
    pub fn as_metadata_paths(&self) -> Vec<String> {
        let p = self.issuer_path();
        if p.is_empty() {
            vec![
                "/.well-known/oauth-authorization-server".to_owned(),
                "/.well-known/openid-configuration".to_owned(),
            ]
        } else {
            vec![
                format!("/.well-known/oauth-authorization-server{p}"),
                format!("/.well-known/openid-configuration{p}"),
                format!("{p}/.well-known/openid-configuration"),
            ]
        }
    }

    /// An endpoint URL below the issuer.
    pub(crate) fn endpoint(&self, name: &str) -> String {
        format!("{}/{name}", self.issuer)
    }
}

fn canonical_url(s: &str, allow_loopback_http: bool) -> Result<Url, ConfigError> {
    let bad = |m: &'static str| ConfigError::Invalid(m);
    let u = Url::parse(s).map_err(|_| bad("issuer and resource must be URLs"))?;
    let host = u.host_str().ok_or(bad("URL needs a host"))?;
    match u.scheme() {
        "https" => {}
        "http" if allow_loopback_http && is_loopback_host(host) => {}
        _ => {
            return Err(bad(
                "URLs must be https (http only for loopback in development)",
            ));
        }
    }
    if u.query().is_some() || u.fragment().is_some() {
        return Err(bad("URLs must not carry a query or fragment"));
    }
    if !u.username().is_empty() || u.password().is_some() {
        return Err(bad("URLs must not carry userinfo"));
    }
    if s.ends_with('/') {
        return Err(bad("URLs must not end with a slash"));
    }
    let ser = u.as_str();
    let ser = if u.path() == "/" {
        ser.strip_suffix('/').unwrap_or(ser)
    } else {
        ser
    };
    if ser != s {
        return Err(bad("URLs must be in canonical form"));
    }
    Ok(u)
}
