//! Production CIMD resolver: SSRF-safe, redirect-free, size-capped, DNS-pinned fetches.

use serde_json::Value;
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;
use tokio::sync::Semaphore;
use url::{Host, Url};

use crate::client::{BoxFuture, ClientMeta, ClientResolver, ResolveError, parse_cimd_document};
use crate::clock::Clock;
use crate::config::IssuerConfig;
use crate::redirect::{is_loopback_host, validate_cimd_id};
use crate::util::RateLimiter;

/// Hard cap on a metadata document.
pub const MAX_DOCUMENT_BYTES: usize = 64 * 1024;
const MAX_CACHE_MS: i64 = 300_000;
const DEFAULT_CACHE_MS: i64 = 60_000;
const MAX_CACHE_ENTRIES: usize = 256;
const MAX_CONCURRENT: usize = 4;
const PER_HOST_PER_MINUTE: u32 = 20;

/// DNS lookup abstraction so the check-then-connect pinning is testable.
pub trait Resolve: Send + Sync {
    /// Resolves `host` to its addresses.
    fn lookup<'a>(
        &'a self,
        host: &'a str,
        port: u16,
    ) -> BoxFuture<'a, std::io::Result<Vec<IpAddr>>>;
}

/// The operating system resolver.
#[derive(Debug, Default, Clone, Copy)]
pub struct SystemDns;

impl Resolve for SystemDns {
    fn lookup<'a>(
        &'a self,
        host: &'a str,
        port: u16,
    ) -> BoxFuture<'a, std::io::Result<Vec<IpAddr>>> {
        Box::pin(async move {
            let it = tokio::net::lookup_host((host, port)).await?;
            Ok(it.map(|a| a.ip()).collect())
        })
    }
}

fn v4_public(a: Ipv4Addr) -> bool {
    let o = a.octets();
    !(o[0] == 0
        || o[0] == 10
        || (o[0] == 100 && (64..128).contains(&o[1]))
        || o[0] == 127
        || (o[0] == 169 && o[1] == 254)
        || (o[0] == 172 && (16..32).contains(&o[1]))
        || (o[0] == 192 && o[1] == 0 && o[2] == 0)
        || (o[0] == 192 && o[1] == 0 && o[2] == 2)
        || (o[0] == 192 && o[1] == 88 && o[2] == 99)
        || (o[0] == 192 && o[1] == 168)
        || (o[0] == 198 && (o[1] == 18 || o[1] == 19))
        || (o[0] == 198 && o[1] == 51 && o[2] == 100)
        || (o[0] == 203 && o[1] == 0 && o[2] == 113)
        || o[0] >= 224)
}

fn embedded_v4(s: &[u16; 8], hi: usize) -> Ipv4Addr {
    let a = s[hi].to_be_bytes();
    let b = s[hi + 1].to_be_bytes();
    Ipv4Addr::new(a[0], a[1], b[0], b[1])
}

fn v6_public(a: Ipv6Addr) -> bool {
    let s = a.segments();
    // IPv4-mapped (::ffff:0:0/96) and deprecated IPv4-compatible (::/96) forms.
    if s[..5] == [0; 5] && (s[5] == 0xffff || s[5] == 0) {
        return v4_public(embedded_v4(&s, 6));
    }
    // Only global unicast 2000::/3 can be public.
    if s[0] & 0xe000 != 0x2000 {
        return false;
    }
    if s[0] == 0x2002 {
        // 6to4 embeds an IPv4 address in bits 16..48.
        return v4_public(embedded_v4(&s, 1));
    }
    !(s[0] == 0x2001
        && (s[1] == 0 || s[1] == 0x0db8 || (0x0010..=0x002f).contains(&s[1]) || s[1] == 0x0002))
        && !(s[0] == 0x3fff && s[1] < 0x1000)
}

/// Whether an address is globally routable (not special-use per RFC 6890 and friends).
pub fn is_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(a) => v4_public(a),
        IpAddr::V6(a) => v6_public(a),
    }
}

struct Cached {
    meta: ClientMeta,
    expires_ms: i64,
}

/// Fetches CIMD documents over the network under the SSRF rules of the CIMD draft.
pub struct HttpClientResolver {
    allow_loopback_http: bool,
    dns: Arc<dyn Resolve>,
    clock: Arc<dyn Clock>,
    permits: Semaphore,
    host_limit: RateLimiter,
    cache: Mutex<HashMap<String, Cached>>,
}

impl HttpClientResolver {
    /// Resolver using the system DNS. Loopback http targets are allowed only when the
    /// configuration enables `allow_loopback_http` (which requires a loopback issuer).
    pub fn new(cfg: &IssuerConfig, clock: Arc<dyn Clock>) -> Self {
        Self::with_dns(cfg, clock, Arc::new(SystemDns))
    }

    /// Resolver with an injected DNS implementation.
    pub fn with_dns(cfg: &IssuerConfig, clock: Arc<dyn Clock>, dns: Arc<dyn Resolve>) -> Self {
        Self {
            allow_loopback_http: cfg.allow_loopback_http,
            dns,
            clock,
            permits: Semaphore::new(MAX_CONCURRENT),
            host_limit: RateLimiter::new(PER_HOST_PER_MINUTE, 60_000),
            cache: Mutex::new(HashMap::new()),
        }
    }

    /// Resolves the URL's host once and returns the addresses a connection may be pinned to.
    /// Fails if any address is non-public (loopback is accepted only for a loopback host in
    /// development mode, and then every address must be loopback).
    pub async fn validated_addrs(&self, url: &Url) -> Result<Vec<SocketAddr>, ResolveError> {
        let port = url.port_or_known_default().ok_or(ResolveError::Blocked)?;
        let host = url.host().ok_or(ResolveError::Blocked)?;
        let ips: Vec<IpAddr> = match &host {
            Host::Ipv4(a) => vec![IpAddr::V4(*a)],
            Host::Ipv6(a) => vec![IpAddr::V6(*a)],
            Host::Domain(d) => self
                .dns
                .lookup(d, port)
                .await
                .map_err(|_| ResolveError::Fetch("dns lookup failed".to_owned()))?,
        };
        if ips.is_empty() {
            return Err(ResolveError::Fetch("dns returned no addresses".to_owned()));
        }
        let loopback_ok = self.allow_loopback_http && url.host_str().is_some_and(is_loopback_host);
        let allowed = |ip: &IpAddr| {
            if loopback_ok {
                ip.is_loopback()
            } else {
                is_public_ip(*ip)
            }
        };
        if !ips.iter().all(allowed) {
            return Err(ResolveError::Blocked);
        }
        Ok(ips
            .into_iter()
            .map(|ip| SocketAddr::new(ip, port))
            .collect())
    }

    fn cached(&self, url: &str, now: i64) -> Option<ClientMeta> {
        let c = self.cache.lock().unwrap_or_else(PoisonError::into_inner);
        c.get(url)
            .filter(|e| e.expires_ms > now)
            .map(|e| e.meta.clone())
    }

    fn store(&self, url: &str, meta: &ClientMeta, ttl_ms: i64, now: i64) {
        if ttl_ms <= 0 {
            return;
        }
        let mut c = self.cache.lock().unwrap_or_else(PoisonError::into_inner);
        if c.len() >= MAX_CACHE_ENTRIES {
            c.retain(|_, e| e.expires_ms > now);
            if c.len() >= MAX_CACHE_ENTRIES {
                return;
            }
        }
        c.insert(
            url.to_owned(),
            Cached {
                meta: meta.clone(),
                expires_ms: now + ttl_ms,
            },
        );
    }

    async fn fetch(&self, url: &Url) -> Result<(Value, i64), ResolveError> {
        let fetch_err = |m: &str| ResolveError::Fetch(m.to_owned());
        let addrs = self.validated_addrs(url).await?;
        let host = url.host_str().ok_or(ResolveError::Blocked)?.to_owned();
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .timeout(Duration::from_secs(5))
            .connect_timeout(Duration::from_secs(3))
            .resolve_to_addrs(host.trim_matches(['[', ']']), &addrs)
            .build()
            .map_err(|_| fetch_err("http client setup failed"))?;
        let mut resp = client
            .get(url.as_str())
            .header("accept", "application/json")
            .send()
            .await
            .map_err(|_| fetch_err("request failed"))?;
        if resp.status().as_u16() != 200 {
            return Err(fetch_err("unexpected response status"));
        }
        let is_json = resp
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .map(|v| {
                v.split(';')
                    .next()
                    .unwrap_or("")
                    .trim()
                    .to_ascii_lowercase()
            })
            .is_some_and(|m| m == "application/json" || m.ends_with("+json"));
        if !is_json {
            return Err(fetch_err("response is not JSON"));
        }
        if resp
            .content_length()
            .is_some_and(|n| n > MAX_DOCUMENT_BYTES as u64)
        {
            return Err(fetch_err("document too large"));
        }
        let ttl = cache_ttl_ms(
            resp.headers()
                .get("cache-control")
                .and_then(|v| v.to_str().ok()),
        );
        let mut body = Vec::new();
        while let Some(chunk) = resp.chunk().await.map_err(|_| fetch_err("read failed"))? {
            if body.len() + chunk.len() > MAX_DOCUMENT_BYTES {
                return Err(fetch_err("document too large"));
            }
            body.extend_from_slice(&chunk);
        }
        let doc = serde_json::from_slice(&body)
            .map_err(|_| ResolveError::Invalid("document is not valid JSON".to_owned()))?;
        Ok((doc, ttl))
    }
}

/// Cache lifetime from `Cache-Control`: `max-age` capped at five minutes, 60 s without it,
/// none for `no-store`/`no-cache`.
fn cache_ttl_ms(cc: Option<&str>) -> i64 {
    let Some(cc) = cc else {
        return DEFAULT_CACHE_MS;
    };
    let mut ttl = DEFAULT_CACHE_MS;
    for d in cc.split(',').map(|d| d.trim().to_ascii_lowercase()) {
        if d == "no-store" || d == "no-cache" || d == "private" {
            return 0;
        }
        if let Some(n) = d
            .strip_prefix("max-age=")
            .and_then(|n| n.trim_matches('"').parse::<i64>().ok())
        {
            ttl = n.saturating_mul(1000).clamp(0, MAX_CACHE_MS);
        }
    }
    ttl
}

impl ClientResolver for HttpClientResolver {
    fn resolve_cimd<'a>(&'a self, url: &'a str) -> BoxFuture<'a, Result<ClientMeta, ResolveError>> {
        Box::pin(async move {
            let parsed = validate_cimd_id(url, self.allow_loopback_http)
                .map_err(|e| ResolveError::InvalidId(e.to_owned()))?;
            let now = self.clock.now_ms();
            if let Some(m) = self.cached(url, now) {
                return Ok(m);
            }
            let host = parsed.host_str().unwrap_or_default().to_owned();
            if !self.host_limit.allow(&host, now) {
                return Err(ResolveError::RateLimited);
            }
            let _permit = self
                .permits
                .try_acquire()
                .map_err(|_| ResolveError::RateLimited)?;
            let (doc, ttl) = self.fetch(&parsed).await?;
            let meta = parse_cimd_document(url, &doc)?;
            self.store(url, &meta, ttl, self.clock.now_ms());
            Ok(meta)
        })
    }
}
