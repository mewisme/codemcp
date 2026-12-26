//! Adapter configuration and its validation.

use std::collections::BTreeMap;
use std::net::IpAddr;
use std::time::Duration;

use url::{Host, Url};

use crate::error::ApiError;
use crate::secret::Secret;
use crate::sse::SseLimits;

/// Default `anthropic-version` header. `2023-06-01` is the long-lived stable version; newer
/// versions are documented to remove request parameters (for example `temperature`), so the
/// owner opts in through [`Config::api_version`]. UNVERIFIED: whether the newest models need a
/// newer version for features such as `thinking.display`.
pub const DEFAULT_ANTHROPIC_VERSION: &str = "2023-06-01";

/// Connection settings for one endpoint. Shared by the three adapters.
#[derive(Debug, Clone)]
pub struct Config {
    /// Base URL. `https`, or `http` only for loopback hosts (`localhost`, `127.0.0.0/8`, `::1`);
    /// no user info. OpenAI families: the API root including its version segment (for example
    /// `https://host/v1`). Anthropic: the host root or a root ending in `/v1`.
    pub base_url: String,
    /// Credential. OpenAI families and Anthropic OAuth tokens use `Authorization: Bearer`;
    /// ordinary Anthropic API keys use `x-api-key`.
    /// Empty means "no auth header" (local servers).
    pub api_key: Secret,
    /// Extra request headers (for example an organization header). Values are secret-wrapped
    /// because they often are. Auth, content negotiation and framing headers are refused.
    pub headers: BTreeMap<String, Secret>,
    /// Longest wait for the response headers; also the whole-request bound of non-streaming calls.
    pub timeout: Duration,
    /// Longest wait for the TCP/TLS connection.
    pub connect_timeout: Duration,
    /// `User-Agent` header.
    pub user_agent: String,
    /// Anthropic only: `anthropic-version` (default [`DEFAULT_ANTHROPIC_VERSION`]).
    pub api_version: Option<String>,
    /// Honour `HTTP(S)_PROXY` style environment proxies.
    pub use_system_proxy: bool,
    /// Longest SSE line.
    pub max_line_bytes: usize,
    /// Largest SSE event.
    pub max_event_bytes: usize,
    /// Most bytes read from one streamed response.
    pub max_response_bytes: u64,
    /// Most SSE events read from one streamed response.
    pub max_events: usize,
    /// Most bytes read from a non-streaming JSON response.
    pub max_json_bytes: usize,
    /// A stream that stays silent this long fails with a timeout.
    pub idle_timeout: Duration,
}

impl Config {
    /// A configuration with conservative defaults.
    pub fn new(base_url: impl Into<String>, api_key: impl Into<Secret>) -> Self {
        Self {
            base_url: base_url.into(),
            api_key: api_key.into(),
            headers: BTreeMap::new(),
            timeout: Duration::from_secs(60),
            connect_timeout: Duration::from_secs(10),
            user_agent: concat!("codemcp-llm-api/", env!("CARGO_PKG_VERSION")).to_owned(),
            api_version: None,
            use_system_proxy: true,
            max_line_bytes: crate::sse::DEFAULT_MAX_LINE_BYTES,
            max_event_bytes: crate::sse::DEFAULT_MAX_EVENT_BYTES,
            max_response_bytes: 64 * 1024 * 1024,
            max_events: 500_000,
            max_json_bytes: 8 * 1024 * 1024,
            idle_timeout: Duration::from_secs(120),
        }
    }

    pub(crate) fn sse_limits(&self) -> SseLimits {
        SseLimits {
            max_line_bytes: self.max_line_bytes,
            max_event_bytes: self.max_event_bytes,
        }
    }
}

/// Header names an owner may not set: the adapter owns authentication, content negotiation,
/// framing and routing.
const FORBIDDEN_HEADERS: &[&str] = &[
    "authorization",
    "proxy-authorization",
    "x-api-key",
    "api-key",
    "anthropic-version",
    "content-type",
    "content-length",
    "content-encoding",
    "accept",
    "accept-encoding",
    "host",
    "connection",
    "transfer-encoding",
    "te",
    "upgrade",
    "expect",
    "cookie",
    "user-agent",
];

/// The canonical text of a base URL under the client's own rules (`https`, or `http` for a loopback host; no user
/// info, query or fragment): lowercase scheme and host, no default port, no trailing slash. Two spellings of one
/// destination give the same text.
pub fn normalize_base_url(raw: &str) -> Result<String, ApiError> {
    validate_base_url(raw).map(|u| u.as_str().trim_end_matches('/').to_owned())
}

/// Validate `cfg.base_url`; returns the URL with its path normalised (no trailing slash).
pub(crate) fn validate_base_url(raw: &str) -> Result<Url, ApiError> {
    let mut url = Url::parse(raw.trim())
        .map_err(|e| ApiError::invalid(format!("base_url is not a valid URL: {e}")))?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err(ApiError::invalid("base_url must not contain user info"));
    }
    if url.query().is_some() || url.fragment().is_some() {
        return Err(ApiError::invalid(
            "base_url must not contain a query or fragment",
        ));
    }
    match url.scheme() {
        "https" => {}
        "http" => {
            if !is_loopback(url.host()) {
                return Err(ApiError::invalid(
                    "plain http base_url is only allowed for loopback hosts",
                ));
            }
        }
        other => {
            return Err(ApiError::invalid(format!(
                "base_url scheme `{other}` is not supported"
            )));
        }
    }
    if url.host().is_none() {
        return Err(ApiError::invalid("base_url has no host"));
    }
    let path = url.path().trim_end_matches('/').to_owned();
    url.set_path(&path);
    Ok(url)
}

fn is_loopback(host: Option<Host<&str>>) -> bool {
    match host {
        Some(Host::Domain(d)) => d.eq_ignore_ascii_case("localhost"),
        Some(Host::Ipv4(ip)) => IpAddr::V4(ip).is_loopback(),
        Some(Host::Ipv6(ip)) => IpAddr::V6(ip).is_loopback(),
        None => false,
    }
}

/// Validate the owner's extra headers.
pub(crate) fn validate_headers(
    headers: &BTreeMap<String, Secret>,
) -> Result<Vec<(reqwest::header::HeaderName, reqwest::header::HeaderValue)>, ApiError> {
    let mut out = Vec::with_capacity(headers.len());
    for (name, value) in headers {
        let lower = name.to_ascii_lowercase();
        if FORBIDDEN_HEADERS.contains(&lower.as_str()) {
            return Err(ApiError::invalid(format!(
                "header `{lower}` is managed by the adapter and cannot be set"
            )));
        }
        let n = reqwest::header::HeaderName::from_bytes(lower.as_bytes())
            .map_err(|_| ApiError::invalid(format!("invalid header name `{name}`")))?;
        let mut v = reqwest::header::HeaderValue::from_str(value.expose())
            .map_err(|_| ApiError::invalid(format!("invalid value for header `{lower}`")))?;
        v.set_sensitive(true);
        out.push((n, v));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn url_rules() {
        assert!(validate_base_url("https://api.example.com/v1/").is_ok());
        assert_eq!(validate_base_url("https://h/v1/").unwrap().path(), "/v1");
        for ok in [
            "http://localhost:8080/v1",
            "http://127.0.0.1/v1",
            "http://127.9.9.9",
            "http://[::1]:1/v1",
        ] {
            assert!(validate_base_url(ok).is_ok(), "{ok}");
        }
        for bad in [
            "http://example.com/v1",
            "http://10.0.0.5/v1",
            "http://localhost.evil.com/v1",
            "https://user:pw@example.com/v1",
            "https://user@example.com",
            "ftp://example.com",
            "https://example.com/v1?x=1",
            "not a url",
        ] {
            assert!(validate_base_url(bad).is_err(), "{bad}");
        }
    }
}
