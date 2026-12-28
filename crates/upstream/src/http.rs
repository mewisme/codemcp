//! Streamable HTTP endpoint policy: scheme, address (SSRF) checks, DNS pinning and the request client.

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use codemcp_oauth::{Resolve, is_loopback_host, is_public_ip};
use futures::stream::BoxStream;
use reqwest::header::{HeaderName, HeaderValue};
use rmcp::model::ClientJsonRpcMessage;
use rmcp::transport::auth::AuthError;
use rmcp::transport::common::client_side_sse::FixedInterval;
use rmcp::transport::streamable_http_client::{
    SseError, StreamableHttpClient, StreamableHttpClientTransportConfig, StreamableHttpError,
    StreamableHttpPostResponse, StreamableHttpResponseLimits,
};
use sse_stream::Sse;
use url::{Host, Url};

use crate::error::Redactor;
use crate::oauth::TokenSource;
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

/// Validates the endpoint and resolves its host once; a client is only ever connected to the returned addresses.
pub(crate) async fn pin(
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

/// A client that connects only to the checked addresses, follows no redirect and uses no proxy.
pub(crate) fn builder(
    url: &Url,
    addrs: &[SocketAddr],
) -> Result<reqwest::ClientBuilder, UpstreamError> {
    let host = url.host_str().ok_or_else(|| blocked("missing host"))?;
    Ok(reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .referer(false)
        .no_proxy()
        .resolve_to_addrs(host.trim_matches(['[', ']']), addrs))
}

/// An endpoint and the client pinned to the addresses its host had.
pub(crate) struct Endpoint {
    url: String,
    allow_loopback_http: bool,
    allow_private_network: bool,
    dns: Arc<dyn Resolve>,
    connect_timeout: Duration,
    /// The client, and whether its addresses could not be reached.
    pinned: Mutex<(reqwest::Client, bool)>,
}

impl Endpoint {
    /// The client to send with. After a failed connection the host is resolved, and its addresses checked, again:
    /// a hosted server may have moved.
    async fn client(&self) -> Result<reqwest::Client, UpstreamError> {
        {
            let pinned = self.pinned.lock().unwrap_or_else(PoisonError::into_inner);
            if !pinned.1 {
                return Ok(pinned.0.clone());
            }
        }
        let pin = pin(
            &self.url,
            self.allow_loopback_http,
            self.allow_private_network,
            self.dns.as_ref(),
        );
        let (url, addrs) = tokio::time::timeout(self.connect_timeout, pin)
            .await
            .map_err(|_| UpstreamError::Unavailable("dns lookup timed out".into()))??;
        let client = connecting(&url, &addrs, self.connect_timeout)?;
        *self.pinned.lock().unwrap_or_else(PoisonError::into_inner) = (client.clone(), false);
        Ok(client)
    }

    fn unreachable(&self) {
        self.pinned.lock().unwrap_or_else(PoisonError::into_inner).1 = true;
    }
}

fn connecting(
    url: &Url,
    addrs: &[SocketAddr],
    timeout: Duration,
) -> Result<reqwest::Client, UpstreamError> {
    builder(url, addrs)?
        .connect_timeout(timeout)
        .build()
        .map_err(|_| UpstreamError::Unavailable("http client setup failed".into()))
}

/// Nothing was sent.
fn unsent(error: &UpstreamError) -> StreamableHttpError<reqwest::Error> {
    StreamableHttpError::Auth(AuthError::InternalError(error.to_string()))
}

/// The HTTP client of a transport: the pinned client, plus a bearer token asked for before every request.
#[derive(Clone)]
pub(crate) struct Client {
    endpoint: Arc<Endpoint>,
    tokens: Option<Arc<dyn TokenSource>>,
    redactor: Arc<Redactor>,
}

impl Client {
    pub(crate) fn new(
        endpoint: Endpoint,
        tokens: Option<Arc<dyn TokenSource>>,
        redactor: Arc<Redactor>,
    ) -> Self {
        Self {
            endpoint: Arc::new(endpoint),
            tokens,
            redactor,
        }
    }

    async fn token(&self) -> Result<Option<Secretish>, StreamableHttpError<reqwest::Error>> {
        let Some(source) = &self.tokens else {
            return Ok(None);
        };
        match source.access_token().await {
            Ok(token) => {
                self.redactor.remember(token.expose());
                Ok(Some(token))
            }
            Err(UpstreamError::AuthRequired { .. }) => {
                Err(StreamableHttpError::Auth(AuthError::AuthorizationRequired))
            }
            Err(error) => Err(unsent(&error)),
        }
    }

    async fn client(&self) -> Result<reqwest::Client, StreamableHttpError<reqwest::Error>> {
        self.endpoint.client().await.map_err(|e| unsent(&e))
    }

    /// Notes a refused token or an unreachable address for the next request. This one is not sent again.
    fn observe<T>(
        &self,
        token: Option<&Secretish>,
        result: Result<T, StreamableHttpError<reqwest::Error>>,
    ) -> Result<T, StreamableHttpError<reqwest::Error>> {
        if matches!(&result, Err(StreamableHttpError::Client(e)) if e.is_connect()) {
            self.endpoint.unreachable();
        }
        let refused = match &result {
            Err(StreamableHttpError::AuthRequired(_)) => true,
            Err(StreamableHttpError::UnexpectedServerResponse(m)) => m.starts_with("HTTP 401"),
            _ => false,
        };
        if refused && let (Some(source), Some(token)) = (&self.tokens, token) {
            source.rejected(token);
        }
        result
    }
}

fn expose(token: Option<&Secretish>) -> Option<String> {
    token.map(|t| t.expose().to_owned())
}

impl StreamableHttpClient for Client {
    type Error = reqwest::Error;

    async fn post_message(
        &self,
        uri: Arc<str>,
        message: ClientJsonRpcMessage,
        session_id: Option<Arc<str>>,
        _: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
    ) -> Result<StreamableHttpPostResponse, StreamableHttpError<Self::Error>> {
        self.post_message_with_response_limits(
            uri,
            message,
            session_id,
            None,
            custom_headers,
            StreamableHttpResponseLimits::default(),
        )
        .await
    }

    async fn post_message_with_response_limits(
        &self,
        uri: Arc<str>,
        message: ClientJsonRpcMessage,
        session_id: Option<Arc<str>>,
        _: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
        limits: StreamableHttpResponseLimits,
    ) -> Result<StreamableHttpPostResponse, StreamableHttpError<Self::Error>> {
        let token = self.token().await?;
        let result = self
            .client()
            .await?
            .post_message_with_response_limits(
                uri,
                message,
                session_id,
                expose(token.as_ref()),
                custom_headers,
                limits,
            )
            .await;
        self.observe(token.as_ref(), result)
    }

    async fn delete_session(
        &self,
        uri: Arc<str>,
        session_id: Arc<str>,
        _: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
    ) -> Result<(), StreamableHttpError<Self::Error>> {
        let token = self.token().await?;
        self.client()
            .await?
            .delete_session(uri, session_id, expose(token.as_ref()), custom_headers)
            .await
    }

    async fn get_stream(
        &self,
        uri: Arc<str>,
        session_id: Option<Arc<str>>,
        last_event_id: Option<String>,
        _: Option<String>,
        custom_headers: HashMap<HeaderName, HeaderValue>,
    ) -> Result<BoxStream<'static, Result<Sse, SseError>>, StreamableHttpError<Self::Error>> {
        let token = self.token().await?;
        self.client()
            .await?
            .get_stream(
                uri,
                session_id,
                last_event_id,
                expose(token.as_ref()),
                custom_headers,
            )
            .await
    }
}

/// The endpoint with its pinned client, and the hardened transport configuration.
pub(crate) async fn endpoint(
    url: &str,
    headers: &[(String, Secretish)],
    allow_loopback_http: bool,
    allow_private_network: bool,
    dns: Arc<dyn Resolve>,
    limits: &Limits,
) -> Result<(Endpoint, StreamableHttpClientTransportConfig), UpstreamError> {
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
    let (url, addrs) = pin(
        url,
        allow_loopback_http,
        allow_private_network,
        dns.as_ref(),
    )
    .await?;
    let client = connecting(&url, &addrs, limits.connect_timeout)?;

    let mut config = StreamableHttpClientTransportConfig::with_uri(url.as_str());
    // The SDK default resumes broken streams with a legacy `GET` + `Last-Event-ID`; a zero-retry policy never does.
    let mut never = FixedInterval::default();
    never.max_times = Some(0);
    config.retry_config = Arc::new(never);
    config.reinit_on_expired_session = false;
    config.custom_headers = custom;
    config.max_json_response_size = limits.max_response_bytes;
    config.max_sse_event_size = limits.max_response_bytes;
    config.max_error_response_size = 4 * 1024;
    let endpoint = Endpoint {
        url: url.into(),
        allow_loopback_http,
        allow_private_network,
        dns,
        connect_timeout: limits.connect_timeout,
        pinned: Mutex::new((client, false)),
    };
    Ok((endpoint, config))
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
