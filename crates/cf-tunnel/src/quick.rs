//! Quick Tunnel provisioning: one POST to the public Quick Tunnel API returns throw-away credentials and a
//! `*.trycloudflare.com` hostname.

use crate::token::Credentials;
use serde::Deserialize;
use std::time::Duration;
use uuid::Uuid;

/// Public Quick Tunnel API.
pub(crate) const DEFAULT_QUICK_SERVICE: &str = "https://api.trycloudflare.com";
const MAX_RESPONSE: usize = 1 << 20;
const TIMEOUT: Duration = Duration::from_secs(15);
const USER_AGENT: &str = concat!("codemcp-cf-tunnel/", env!("CARGO_PKG_VERSION"));

/// A provisioned Quick Tunnel's public identity.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QuickTunnelInfo {
    /// `https://<name>.trycloudflare.com`.
    pub url: String,
    /// `<name>.trycloudflare.com`.
    pub hostname: String,
}

/// Why provisioning failed. Messages never include response bodies.
#[derive(Debug, thiserror::Error)]
pub enum QuickProvisionError {
    /// The API could not be reached or answered too slowly.
    #[error("failed to request a quick tunnel")]
    Request,
    /// Non-success status (optionally with the API's own numeric error codes).
    #[error("quick tunnel provisioning failed with status {0}")]
    Status(u16),
    /// The response was larger than allowed.
    #[error("quick tunnel response is too large")]
    TooLarge,
    /// The response was not the expected document.
    #[error("quick tunnel response is malformed")]
    Malformed,
    /// The API named a host that is not a `trycloudflare.com` quick tunnel name.
    #[error("quick tunnel response named an untrusted hostname")]
    UntrustedHostname,
    /// The configured API address is not acceptable.
    #[error("quick tunnel service address is not acceptable")]
    BadService,
}

#[derive(Deserialize)]
struct Response {
    #[serde(default)]
    success: bool,
    #[serde(default)]
    result: QuickResult,
    #[serde(default)]
    errors: Vec<serde_json::Value>,
}

#[derive(Deserialize, Default)]
struct QuickResult {
    #[serde(default)]
    id: String,
    #[serde(default)]
    hostname: String,
    #[serde(default)]
    account_tag: String,
    #[serde(default)]
    secret: String,
}

/// `<one label>.trycloudflare.com`, lowercase letters, digits and hyphens only.
pub(crate) fn trusted_hostname(host: &str) -> bool {
    host.strip_suffix(".trycloudflare.com")
        .is_some_and(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
}

pub(crate) fn parse_response(
    status: u16,
    body: &[u8],
) -> Result<(Credentials, QuickTunnelInfo), QuickProvisionError> {
    if !(200..300).contains(&status) {
        return Err(QuickProvisionError::Status(status));
    }
    use base64::Engine;
    let doc: Response = serde_json::from_slice(body).map_err(|_| QuickProvisionError::Malformed)?;
    if !doc.success || !doc.errors.is_empty() {
        return Err(QuickProvisionError::Malformed);
    }
    let tunnel_id = Uuid::parse_str(&doc.result.id).map_err(|_| QuickProvisionError::Malformed)?;
    let secret = base64::engine::general_purpose::STANDARD
        .decode(doc.result.secret.as_bytes())
        .map_err(|_| QuickProvisionError::Malformed)?;
    if secret.is_empty() || doc.result.account_tag.is_empty() || tunnel_id.is_nil() {
        return Err(QuickProvisionError::Malformed);
    }
    let hostname = doc.result.hostname.trim().to_ascii_lowercase();
    if !trusted_hostname(&hostname) {
        return Err(QuickProvisionError::UntrustedHostname);
    }
    Ok((
        Credentials {
            account_tag: doc.result.account_tag,
            secret,
            tunnel_id,
        },
        QuickTunnelInfo {
            url: format!("https://{hostname}"),
            hostname,
        },
    ))
}

/// Requests a Quick Tunnel from `service` (`None` = the public API). Redirects are never followed.
pub(crate) async fn provision(
    service: Option<&str>,
) -> Result<(Credentials, QuickTunnelInfo), QuickProvisionError> {
    let base = service
        .unwrap_or(DEFAULT_QUICK_SERVICE)
        .trim_end_matches('/');
    let url = url::Url::parse(base).map_err(|_| QuickProvisionError::BadService)?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
    {
        return Err(QuickProvisionError::BadService);
    }
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(TIMEOUT)
        .user_agent(USER_AGENT)
        .build()
        .map_err(|_| QuickProvisionError::Request)?;
    let mut resp = client
        .post(format!("{base}/tunnel"))
        .header("content-type", "application/json")
        .body(Vec::new())
        .send()
        .await
        .map_err(|_| QuickProvisionError::Request)?;
    let status = resp.status().as_u16();
    let mut body = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|_| QuickProvisionError::Request)?
    {
        if body.len() + chunk.len() > MAX_RESPONSE {
            return Err(QuickProvisionError::TooLarge);
        }
        body.extend_from_slice(&chunk);
    }
    parse_response(status, &body)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn doc(host: &str) -> String {
        use base64::Engine;
        let s = base64::engine::general_purpose::STANDARD.encode(b"secret");
        format!(
            r#"{{"success":true,"result":{{"id":"11111111-2222-3333-4444-555555555555","hostname":"{host}","account_tag":"acct","secret":"{s}"}},"errors":[]}}"#
        )
    }

    #[test]
    fn accepts_only_trycloudflare_single_label_hosts() {
        let (c, info) =
            parse_response(200, doc("Calm-Fox-1.trycloudflare.com").as_bytes()).unwrap();
        assert_eq!(info.url, "https://calm-fox-1.trycloudflare.com");
        assert_eq!(c.secret, b"secret");
        for host in [
            "evil.example.com",
            "a.b.trycloudflare.com",
            "trycloudflare.com",
            ".trycloudflare.com",
            "x.trycloudflare.com.evil.com",
            "evil.com/x.trycloudflare.com",
            "-a.trycloudflare.com",
            "a_b.trycloudflare.com",
            "",
        ] {
            assert!(
                matches!(
                    parse_response(200, doc(host).as_bytes()),
                    Err(QuickProvisionError::UntrustedHostname)
                ),
                "{host}"
            );
        }
    }

    #[test]
    fn rejects_bad_responses() {
        assert!(matches!(
            parse_response(500, b"{}"),
            Err(QuickProvisionError::Status(500))
        ));
        assert!(matches!(
            parse_response(200, b"nope"),
            Err(QuickProvisionError::Malformed)
        ));
        assert!(matches!(
            parse_response(200, br#"{"success":false,"result":{},"errors":[]}"#),
            Err(QuickProvisionError::Malformed)
        ));
        assert!(matches!(
            parse_response(200, br#"{"success":true,"result":{"id":"x"},"errors":[]}"#),
            Err(QuickProvisionError::Malformed)
        ));
    }
}
