//! Client metadata, the resolver abstraction and CIMD document validation.

use serde_json::Value;
use std::future::Future;
use std::pin::Pin;

use crate::redirect::validate_redirect_uri;
use crate::util::sanitize_display;

/// Boxed `Send` future, so resolvers can be used as trait objects.
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Maximum redirect URIs accepted from a client document.
pub const MAX_REDIRECT_URIS: usize = 10;

/// Validated client metadata (public clients only).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClientMeta {
    /// The client identifier (the document URL for CIMD).
    pub client_id: String,
    /// Display name, already sanitised.
    pub name: String,
    /// Registered redirect URIs (each passes the redirect rules).
    pub redirect_uris: Vec<String>,
    /// Always `none`.
    pub token_endpoint_auth_method: String,
    /// Logo URL as text; never fetched.
    pub logo_uri: Option<String>,
    /// Home page URL as text; never fetched.
    pub client_uri: Option<String>,
    /// Space-separated scope the client asks for, if any.
    pub scope: Option<String>,
}

/// Failure to obtain valid client metadata.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ResolveError {
    /// The client identifier is not acceptable.
    #[error("invalid client identifier: {0}")]
    InvalidId(String),
    /// The target resolves to a non-public address.
    #[error("client metadata host is not allowed")]
    Blocked,
    /// The document could not be fetched.
    #[error("client metadata fetch failed: {0}")]
    Fetch(String),
    /// The document was fetched but is not valid.
    #[error("invalid client metadata: {0}")]
    Invalid(String),
    /// Too many fetches in flight or from one host.
    #[error("client metadata fetch rate limited")]
    RateLimited,
}

/// Resolves a CIMD client identifier URL to validated metadata.
pub trait ClientResolver: Send + Sync {
    /// Fetches and validates the metadata document at `url`.
    fn resolve_cimd<'a>(&'a self, url: &'a str) -> BoxFuture<'a, Result<ClientMeta, ResolveError>>;
}

fn text(v: &Value, key: &str, max: usize) -> Result<Option<String>, ResolveError> {
    match v.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) if s.len() <= max => Ok(Some(s.clone())),
        _ => Err(ResolveError::Invalid(format!("{key} is invalid"))),
    }
}

fn has_private_key(v: &Value) -> bool {
    match v {
        Value::Object(m) => m.contains_key("d") || m.values().any(has_private_key),
        Value::Array(a) => a.iter().any(has_private_key),
        _ => false,
    }
}

/// Validates a CIMD document fetched from `url` and converts it to [`ClientMeta`].
pub fn parse_cimd_document(url: &str, doc: &Value) -> Result<ClientMeta, ResolveError> {
    let bad = |m: &str| ResolveError::Invalid(m.to_owned());
    let obj = doc
        .as_object()
        .ok_or_else(|| bad("document is not an object"))?;
    if doc.get("client_id").and_then(Value::as_str) != Some(url) {
        return Err(bad("client_id does not equal the document URL"));
    }
    if obj.keys().any(|k| k.starts_with("client_secret")) {
        return Err(bad("client secrets are not allowed"));
    }
    if has_private_key(doc) {
        return Err(bad("private key material is not allowed"));
    }
    // ChatGPT declares private_key_jwt but also lists `none` in
    // token_endpoint_auth_methods_supported. The client is treated as public (PKCE is always
    // required and any client_assertion is ignored), so that is accepted.
    let none_listed = doc
        .get("token_endpoint_auth_methods_supported")
        .and_then(Value::as_array)
        .is_some_and(|a| a.iter().any(|m| m.as_str() == Some("none")));
    match doc.get("token_endpoint_auth_method") {
        None | Some(Value::Null) => {}
        Some(Value::String(s)) if s == "none" || (s == "private_key_jwt" && none_listed) => {}
        _ => return Err(bad("only token_endpoint_auth_method none is supported")),
    }
    if let Some(g) = doc.get("grant_types") {
        // Grant types this server does not issue (for example jwt-bearer, which Claude lists)
        // are simply never used; the client must still declare the authorization code grant.
        let ok = g.as_array().is_some_and(|a| {
            a.iter().all(Value::is_string)
                && a.iter().any(|x| x.as_str() == Some("authorization_code"))
        });
        if !ok {
            return Err(bad("unsupported grant_types"));
        }
    }
    if let Some(r) = doc.get("response_types")
        && !r
            .as_array()
            .is_some_and(|a| a.len() == 1 && a[0].as_str() == Some("code"))
    {
        return Err(bad("unsupported response_types"));
    }
    let uris = doc
        .get("redirect_uris")
        .and_then(Value::as_array)
        .ok_or_else(|| bad("redirect_uris is required"))?;
    if uris.is_empty() || uris.len() > MAX_REDIRECT_URIS {
        return Err(bad("redirect_uris must contain 1 to 10 entries"));
    }
    let mut redirect_uris = Vec::with_capacity(uris.len());
    for u in uris {
        let s = u
            .as_str()
            .ok_or_else(|| bad("redirect_uris must be strings"))?;
        validate_redirect_uri(s).map_err(|e| ResolveError::Invalid(e.to_owned()))?;
        redirect_uris.push(s.to_owned());
    }
    let host = url::Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(str::to_owned))
        .unwrap_or_default();
    let mut name = sanitize_display(&text(doc, "client_name", 1000)?.unwrap_or_default(), 100);
    if name.is_empty() {
        name = sanitize_display(&host, 100);
    }
    Ok(ClientMeta {
        client_id: url.to_owned(),
        name,
        redirect_uris,
        token_endpoint_auth_method: "none".to_owned(),
        logo_uri: text(doc, "logo_uri", 2048)?,
        client_uri: text(doc, "client_uri", 2048)?,
        scope: text(doc, "scope", 1024)?,
    })
}
