//! Connector token parsing and secret handling.

use base64::Engine;
use serde::Deserialize;
use std::fmt;
use uuid::Uuid;

/// Largest accepted token text, matching the reference implementation.
const MAX_TOKEN_LEN: usize = 16 * 1024;

/// A secret string. Its `Debug` and `Display` output never contain the value and it is not serializable.
#[derive(Clone, PartialEq, Eq)]
pub struct SecretString(String);

impl SecretString {
    /// Wraps a secret.
    pub fn new(value: impl Into<String>) -> Self {
        Self(value.into())
    }

    /// The secret text. Callers must not log or format it.
    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for SecretString {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("SecretString(<redacted>)")
    }
}

impl fmt::Display for SecretString {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("<redacted>")
    }
}

/// Why a token was rejected. Messages never echo token content.
#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum TokenError {
    /// Not valid (or too long) standard base64.
    #[error("invalid tunnel token encoding")]
    Encoding,
    /// Not the expected JSON document.
    #[error("invalid tunnel token format")]
    Format,
    /// A required credential field is missing or empty.
    #[error("incomplete tunnel token credentials")]
    Incomplete,
}

/// Public, non-secret metadata of a connector token.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TokenInfo {
    /// Cloudflare account tag.
    pub account_id: String,
    /// Tunnel UUID.
    pub tunnel_id: Uuid,
    /// Optional endpoint hint carried by the token (informational; not used to pick an Edge).
    pub endpoint: Option<String>,
}

/// Parsed credentials. The secret is held only here and in the registration request.
pub(crate) struct Credentials {
    pub(crate) account_tag: String,
    pub(crate) secret: Vec<u8>,
    pub(crate) tunnel_id: Uuid,
}

impl fmt::Debug for Credentials {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Credentials")
            .field("tunnel_id", &self.tunnel_id)
            .finish_non_exhaustive()
    }
}

impl Drop for Credentials {
    fn drop(&mut self) {
        self.secret.iter_mut().for_each(|b| *b = 0);
    }
}

#[derive(Deserialize)]
struct RawToken {
    #[serde(rename = "a", default)]
    account: String,
    #[serde(rename = "s", default)]
    secret: String,
    #[serde(rename = "t", default)]
    tunnel: String,
    #[serde(rename = "e", default)]
    endpoint: Option<String>,
}

pub(crate) fn parse_credentials(raw: &str) -> Result<(Credentials, TokenInfo), TokenError> {
    let raw = raw.trim();
    if raw.len() > MAX_TOKEN_LEN {
        return Err(TokenError::Encoding);
    }
    let engine = base64::engine::general_purpose::STANDARD;
    let content = engine.decode(raw).map_err(|_| TokenError::Encoding)?;
    let token: RawToken = serde_json::from_slice(&content).map_err(|_| TokenError::Format)?;
    let tunnel_id = Uuid::parse_str(&token.tunnel).map_err(|_| TokenError::Format)?;
    let secret = engine
        .decode(token.secret.as_bytes())
        .map_err(|_| TokenError::Format)?;
    if token.account.is_empty() || tunnel_id.is_nil() || secret.is_empty() {
        return Err(TokenError::Incomplete);
    }
    let info = TokenInfo {
        account_id: token.account.clone(),
        tunnel_id,
        endpoint: token.endpoint.filter(|e| !e.is_empty()),
    };
    Ok((
        Credentials {
            account_tag: token.account,
            secret,
            tunnel_id,
        },
        info,
    ))
}

/// Validates a connector token's structure offline and returns its public metadata. A parsed token can still be
/// revoked or wrong; only an Edge registration proves it.
pub fn parse_token(raw: &str) -> Result<TokenInfo, TokenError> {
    parse_credentials(raw).map(|(_, info)| info)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn token(json: &str) -> String {
        base64::engine::general_purpose::STANDARD.encode(json)
    }

    const ID: &str = "11111111-2222-3333-4444-555555555555";

    #[test]
    fn parses_a_valid_token_and_hides_the_secret() {
        let secret = base64::engine::general_purpose::STANDARD.encode(b"super-secret-bytes");
        let t = token(&format!(r#"{{"a":"acct","s":"{secret}","t":"{ID}","e":"x"}}"#));
        let (creds, info) = parse_credentials(&t).unwrap();
        assert_eq!(info.account_id, "acct");
        assert_eq!(info.tunnel_id.to_string(), ID);
        assert_eq!(info.endpoint.as_deref(), Some("x"));
        assert_eq!(creds.secret, b"super-secret-bytes");
        let shown = format!("{creds:?} {info:?}");
        assert!(!shown.contains("super-secret"));
        assert!(!shown.contains(&secret));
        assert_eq!(format!("{:?}", SecretString::new("abc")), "SecretString(<redacted>)");
        assert_eq!(SecretString::new("abc").to_string(), "<redacted>");
    }

    #[test]
    fn rejects_malformed_tokens_without_echoing_them() {
        assert_eq!(parse_token("%%%not base64").unwrap_err(), TokenError::Encoding);
        assert_eq!(parse_token(&token("not json")).unwrap_err(), TokenError::Format);
        assert_eq!(parse_token(&token("{}")).unwrap_err(), TokenError::Format);
        let s = base64::engine::general_purpose::STANDARD.encode(b"k");
        assert_eq!(
            parse_token(&token(&format!(r#"{{"a":"","s":"{s}","t":"{ID}"}}"#))).unwrap_err(),
            TokenError::Incomplete
        );
        assert_eq!(
            parse_token(&token(&format!(
                r#"{{"a":"a","s":"{s}","t":"00000000-0000-0000-0000-000000000000"}}"#
            )))
            .unwrap_err(),
            TokenError::Incomplete
        );
        assert_eq!(
            parse_token(&token(&format!(r#"{{"a":"a","s":"","t":"{ID}"}}"#))).unwrap_err(),
            TokenError::Incomplete
        );
        assert_eq!(
            parse_token(&token(&format!(r#"{{"a":"a","s":"@@","t":"{ID}"}}"#))).unwrap_err(),
            TokenError::Format
        );
        assert_eq!(parse_token(&"A".repeat(MAX_TOKEN_LEN + 1)).unwrap_err(), TokenError::Encoding);
    }
}
