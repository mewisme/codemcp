//! Streamable HTTP endpoint policy: scheme, address (SSRF) checks, DNS pinning and the request client.

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};

use codemcp_oauth::{Resolve, is_loopback_host, is_public_ip};
use reqwest::header::{HeaderName, HeaderValue};
use rmcp::transport::common::client_side_sse::FixedInterval;
use rmcp::transport::streamable_http_client::StreamableHttpClientTransportConfig;
use url::{Host, Url};

use crate::{Limits, Secretish, UpstreamError};

/// Headers the protocol or the HTTP stack owns.
const RESERVED: &[&str] = &[
    "accept",
    "connection",
    "content-length",
    "content-type",
    "host",
    "last-event-id",
    "transfer-encoding",
];

fn blocked(reason: &str) -> UpstreamError {
    UpstreamError::Blocked(reason.to_owned())
}

/// Ranges reachable only with `allow_private_network`. Link-local, unspecified, multicast, reserved and the cloud
/// metadata addresses inside these ranges are never reachable.
fn is_private(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(a) => {
            let [first, second, ..] = a.octets();
            let cgnat = first == 100 && (64..128).contains(&second);
            (a.is_private() || cgnat) && a.octets() != [100, 100, 100, 200]
        }
        IpAddr::V6(a) => {
            let s = a.segments();
            (s[0] & 0xfe00) == 0xfc00 && s != [0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254]
        }
    }
}

struct Policy {
    loopback: bool,
    private: bool,
}

impl Policy {
    fn allows(&self, ip: IpAddr) -> bool {
        let ip = ip.to_canonical();
        if ip.is_loopback() {
            return self.loopback;
        }
        is_public_ip(ip) || (self.private && is_private(ip))
    }
}

/// Validates the endpoint and resolves its host once; the returned addresses are the only ones ever connected to.
async fn pin(
    url: &str,
    allow_loopback_http: bool,
    allow_private_network: bool,
    dns: &dyn Resolve,
) -> Result<(Url, Vec<SocketAddr>), UpstreamError> {
    let url = Url::parse(url).map_err(|_| blocked("invalid URL"))?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err(blocked("credentials in URL"));
    }
    let loopback_name = url.host_str().is_some_and(is_loopback_host);
    match url.scheme() {
        "https" => {}
        "http" if allow_loopback_http && loopback_name => {}
        "http" => return Err(blocked("https is required")),
        _ => return Err(blocked("unsupported URL scheme")),
    }
    let port = url
        .port_or_known_default()
        .ok_or_else(|| blocked("missing port"))?;
    let ips: Vec<IpAddr> = match url.host().ok_or_else(|| blocked("missing host"))? {
        Host::Ipv4(a) => vec![a.into()],
        Host::Ipv6(a) => vec![a.into()],
        Host::Domain(d) => dns
            .lookup(d, port)
            .await
            .map_err(|_| UpstreamError::Unavailable("dns lookup failed".into()))?,
    };
    if ips.is_empty() {
        return Err(UpstreamError::Unavailable(
            "dns returned no addresses".into(),
        ));
    }
    let policy = Policy {
        // A public name must never be able to point at this machine.
        loopback: allow_loopback_http && loopback_name,
        private: allow_private_network,
    };
    let plain = url.scheme() == "http";
    if !ips
        .iter()
        .all(|ip| policy.allows(*ip) && (!plain || ip.to_canonical().is_loopback()))
    {
        return Err(blocked("address not allowed"));
    }
    Ok((
        url,
        ips.into_iter()
            .map(|ip| SocketAddr::new(ip, port))
            .collect(),
    ))
}

/// The pinned client and hardened transport configuration for one endpoint.
pub(crate) async fn endpoint(
    url: &str,
    headers: &[(String, Secretish)],
    allow_loopback_http: bool,
    allow_private_network: bool,
    dns: &dyn Resolve,
    limits: &Limits,
) -> Result<(reqwest::Client, StreamableHttpClientTransportConfig), UpstreamError> {
    let mut custom = HashMap::with_capacity(headers.len());
    for (name, value) in headers {
        let name =
            HeaderName::from_bytes(name.as_bytes()).map_err(|_| blocked("invalid header name"))?;
        if RESERVED.contains(&name.as_str()) || name.as_str().starts_with("mcp-") {
            return Err(blocked("header is reserved by the protocol"));
        }
        let mut value =
            HeaderValue::from_str(value.expose()).map_err(|_| blocked("invalid header value"))?;
        value.set_sensitive(true);
        if custom.insert(name, value).is_some() {
            return Err(blocked("duplicate header"));
        }
    }
    let (url, addrs) = pin(url, allow_loopback_http, allow_private_network, dns).await?;
    let host = url.host_str().ok_or_else(|| blocked("missing host"))?;
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .referer(false)
        .no_proxy()
        .connect_timeout(limits.connect_timeout)
        .resolve_to_addrs(host.trim_matches(['[', ']']), &addrs)
        .build()
        .map_err(|_| UpstreamError::Unavailable("http client setup failed".into()))?;

    let mut config = StreamableHttpClientTransportConfig::with_uri(url.as_str());
    // The SDK default resumes broken streams with a legacy `GET` + `Last-Event-ID`; a zero-retry policy never does.
    let mut never = FixedInterval::default();
    never.max_times = Some(0);
    config.retry_config = std::sync::Arc::new(never);
    config.reinit_on_expired_session = false;
    config.custom_headers = custom;
    config.max_json_response_size = limits.max_response_bytes;
    config.max_sse_event_size = limits.max_response_bytes;
    config.max_error_response_size = 4 * 1024;
    Ok((client, config))
}

#[cfg(test)]
mod tests {
    use super::*;
    use codemcp_oauth::BoxFuture;

    struct Fixed(Vec<IpAddr>);
    impl Resolve for Fixed {
        fn lookup<'a>(
            &'a self,
            _host: &'a str,
            _port: u16,
        ) -> BoxFuture<'a, std::io::Result<Vec<IpAddr>>> {
            Box::pin(async move { Ok(self.0.clone()) })
        }
    }

    async fn check(url: &str, ips: &[&str], loopback: bool, private: bool) -> bool {
        let dns = Fixed(ips.iter().map(|ip| ip.parse().unwrap()).collect());
        pin(url, loopback, private, &dns).await.is_ok()
    }

    #[tokio::test]
    async fn scheme_and_userinfo() {
        assert!(check("https://a.example/mcp", &["93.184.215.14"], false, false).await);
        for url in [
            "http://a.example/mcp",
            "ftp://a.example/mcp",
            "file:///etc/passwd",
            "https://u:p@a.example/mcp",
            "not a url",
        ] {
            assert!(!check(url, &["93.184.215.14"], true, true).await, "{url}");
        }
    }

    #[tokio::test]
    async fn loopback_needs_the_flag_and_a_loopback_name() {
        assert!(check("http://127.0.0.1:1/", &[], true, false).await);
        assert!(check("http://[::1]:1/", &[], true, false).await);
        assert!(check("http://localhost:1/", &["127.0.0.1", "::1"], true, false).await);
        assert!(!check("http://127.0.0.1:1/", &[], false, false).await);
        assert!(!check("https://127.0.0.1:1/", &[], false, true).await);
        // Rebinding: a public name resolving to loopback, and `localhost` resolving elsewhere.
        assert!(!check("https://evil.example/", &["127.0.0.1"], true, true).await);
        assert!(!check("http://localhost:1/", &["10.0.0.1"], true, true).await);
    }

    #[tokio::test]
    async fn special_addresses() {
        for ip in [
            "10.0.0.1",
            "192.168.1.1",
            "100.64.0.1",
            "fd12::1",
            "::ffff:10.0.0.1",
        ] {
            assert!(
                !check("https://a.example/", &[ip], true, false).await,
                "{ip}"
            );
            assert!(
                check("https://a.example/", &[ip], false, true).await,
                "{ip}"
            );
        }
        for ip in [
            "169.254.169.254",
            "100.100.100.200",
            "fd00:ec2::254",
            "fe80::1",
            "0.0.0.0",
            "::",
            "224.0.0.1",
            "::ffff:169.254.169.254",
        ] {
            assert!(
                !check("https://a.example/", &[ip], true, true).await,
                "{ip}"
            );
        }
        // One bad address among good ones refuses the whole endpoint.
        assert!(
            !check(
                "https://a.example/",
                &["93.184.215.14", "10.0.0.1"],
                false,
                false
            )
            .await
        );
    }
}
