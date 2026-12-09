//! Redirect URI and client-identifier URL rules.

use url::{Host, Url};

/// `localhost`, `127.0.0.1` and `[::1]` (the hosts RFC 8252 allows over plain http).
pub fn is_loopback_host(host: &str) -> bool {
    matches!(host, "localhost" | "127.0.0.1" | "[::1]")
}

const MAX_URI: usize = 2048;

/// Validates a redirect URI: `https`, or `http` on a loopback host; no userinfo, fragment,
/// wildcard, backslash, whitespace or control characters. Returns the parsed URL.
pub fn validate_redirect_uri(s: &str) -> Result<Url, &'static str> {
    if s.is_empty() || s.len() > MAX_URI {
        return Err("redirect_uri has an invalid length");
    }
    if s.chars()
        .any(|c| c.is_control() || c.is_whitespace() || c == '\\' || c == '*')
    {
        return Err("redirect_uri contains forbidden characters");
    }
    let u = Url::parse(s).map_err(|_| "redirect_uri is not an absolute URI")?;
    if u.fragment().is_some() || s.contains('#') {
        return Err("redirect_uri must not contain a fragment");
    }
    if !u.username().is_empty() || u.password().is_some() {
        return Err("redirect_uri must not contain userinfo");
    }
    let host = u
        .host_str()
        .filter(|h| !h.is_empty())
        .ok_or("redirect_uri needs a host")?;
    match u.scheme() {
        "https" => Ok(u),
        "http" if is_loopback_host(host) => Ok(u),
        _ => Err("redirect_uri must be https or loopback http"),
    }
}

/// Whether the URL is a loopback http redirect.
pub(crate) fn is_loopback_redirect(u: &Url) -> bool {
    u.scheme() == "http" && u.host_str().is_some_and(is_loopback_host)
}

/// RFC 8252 matching: exact string match, or — only when both sides are loopback http URIs on
/// the same host, path and query — any port.
pub fn redirect_matches(registered: &[String], requested: &str) -> bool {
    if registered.iter().any(|r| r == requested) {
        return true;
    }
    let Ok(req) = validate_redirect_uri(requested) else {
        return false;
    };
    if !is_loopback_redirect(&req) {
        return false;
    }
    registered.iter().any(|r| {
        validate_redirect_uri(r).is_ok_and(|reg| {
            is_loopback_redirect(&reg)
                && reg.host_str() == req.host_str()
                && reg.path() == req.path()
                && reg.query() == req.query()
        })
    })
}

/// Why a string is not a usable CIMD client identifier.
pub(crate) fn validate_cimd_id(s: &str, allow_loopback_http: bool) -> Result<Url, &'static str> {
    if s.len() > MAX_URI
        || s.chars()
            .any(|c| c.is_control() || c.is_whitespace() || c == '\\')
    {
        return Err("client_id has forbidden characters");
    }
    let u = Url::parse(s).map_err(|_| "client_id is not a URL")?;
    let host = u
        .host_str()
        .filter(|h| !h.is_empty())
        .ok_or("client_id needs a host")?;
    match u.scheme() {
        "https" => {}
        "http" if allow_loopback_http && is_loopback_host(host) => {}
        _ => return Err("client_id must be https"),
    }
    if !u.username().is_empty() || u.password().is_some() {
        return Err("client_id must not contain userinfo");
    }
    if u.fragment().is_some() || s.contains('#') {
        return Err("client_id must not contain a fragment");
    }
    if u.query().is_some() || s.contains('?') {
        return Err("client_id must not contain a query");
    }
    if matches!(u.host(), Some(Host::Domain(d)) if d.is_empty()) {
        return Err("client_id needs a host");
    }
    let path = u.path();
    if path.is_empty() || path == "/" {
        return Err("client_id needs a path");
    }
    let dot = |seg: &str| {
        let l = seg.to_ascii_lowercase();
        matches!(l.as_str(), "." | ".." | "%2e" | "%2e%2e" | ".%2e" | "%2e.")
    };
    if path.split('/').any(dot) {
        return Err("client_id must not contain dot segments");
    }
    if u.as_str() != s {
        return Err("client_id must be in canonical form");
    }
    Ok(u)
}
