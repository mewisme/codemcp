//! What a browser tool may navigate to.

use crate::adapter::BoxFut;
use crate::error::BrowserError;
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// Accepts only plain `http(s)` URLs without embedded credentials. Everything else (`file:`, `chrome:`, `devtools:`,
/// `javascript:`, `data:`, `view-source:` ...) can read local files or run code in privileged pages and is refused.
pub fn check_url(url: &str) -> Result<(), BrowserError> {
    let bad = |m: &str| Err(BrowserError::InvalidRequest(m.to_owned()));
    if url.is_empty() || url.len() > 2048 || url.chars().any(char::is_control) {
        return bad("url must be 1-2048 characters without control characters");
    }
    let lower = url.to_ascii_lowercase();
    let rest = if let Some(r) = lower.strip_prefix("https://") {
        r
    } else if let Some(r) = lower.strip_prefix("http://") {
        r
    } else {
        return bad("only http and https URLs are allowed");
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() {
        return bad("url has no host");
    }
    if authority.contains('@') {
        return bad("urls with embedded credentials are refused");
    }
    Ok(())
}

/// `scheme://host[:port]` of a plain http(s) URL, lower-cased, or `None`.
pub fn origin_of(url: &str) -> Option<String> {
    let lower = url.to_ascii_lowercase();
    let (scheme, rest) = lower
        .strip_prefix("https://")
        .map(|r| ("https", r))
        .or_else(|| lower.strip_prefix("http://").map(|r| ("http", r)))?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    Some(format!("{scheme}://{authority}"))
}

/// Whether `url` stays inside one of the allowed origins (exact scheme, host and port; `about:blank` is the
/// neutral start page and is always fine).
pub fn within_origins(url: &str, allowed: &[String]) -> bool {
    if url == "about:blank" {
        return true;
    }
    origin_of(url).is_some_and(|o| allowed.iter().any(|a| a.eq_ignore_ascii_case(&o)))
}

// ----- destination policy (SEC-01) -----

/// Host and port of a plain http(s) URL (the authority was already checked to hold no credentials): the host is
/// lower-cased, without brackets and without a trailing dot.
pub fn host_port(url: &str) -> Option<(String, u16)> {
    let lower = url.to_ascii_lowercase();
    let (default_port, rest) = lower
        .strip_prefix("https://")
        .map(|r| (443, r))
        .or_else(|| lower.strip_prefix("http://").map(|r| (80, r)))?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    let (host, port) = if let Some(inner) = authority.strip_prefix('[') {
        let (h, after) = inner.split_once(']')?;
        let port = match after.strip_prefix(':') {
            Some(p) => p.parse().ok()?,
            None if after.is_empty() => default_port,
            None => return None,
        };
        (h.to_owned(), port)
    } else {
        match authority.rsplit_once(':') {
            Some((h, p)) => (h.to_owned(), p.parse().ok()?),
            None => (authority.to_owned(), default_port),
        }
    };
    let host = host.trim_end_matches('.').to_owned();
    (!host.is_empty()).then_some((host, port))
}

/// Why an address is not a public one, or `None` when it is. Covers loopback, private (RFC 1918), link-local (the
/// cloud metadata address 169.254.169.254 among them), carrier-grade NAT, unique-local (`fc00::/7`, `fd00:ec2::254`),
/// multicast, unspecified, broadcast, benchmarking, documentation and reserved ranges, and any IPv6 form that embeds an
/// IPv4 address (mapped, compatible, NAT64, 6to4) whose IPv4 address is not public.
pub fn non_public(ip: IpAddr) -> Option<&'static str> {
    match ip {
        IpAddr::V4(v4) => non_public_v4(v4),
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return non_public_v4(v4).map(|_| "an IPv4-mapped non-public address");
            }
            let seg = v6.segments();
            let o = v6.octets();
            if v6.is_unspecified() {
                return Some("an unspecified address");
            }
            if v6.is_loopback() {
                return Some("a loopback address");
            }
            if v6.is_multicast() {
                return Some("a multicast address");
            }
            if seg[0] & 0xfe00 == 0xfc00 {
                return Some("a unique-local address");
            }
            if seg[0] & 0xffc0 == 0xfe80 {
                return Some("a link-local address");
            }
            if seg[0] & 0xffc0 == 0xfec0 {
                return Some("a site-local address");
            }
            // IPv4-compatible (::a.b.c.d), NAT64 (64:ff9b::/96) and 6to4 (2002::/16) embed an IPv4 address.
            let embedded = if seg[..6] == [0; 6] || seg[..6] == [0x64, 0xff9b, 0, 0, 0, 0] {
                Some(Ipv4Addr::new(o[12], o[13], o[14], o[15]))
            } else if seg[0] == 0x2002 {
                Some(Ipv4Addr::new(o[2], o[3], o[4], o[5]))
            } else {
                None
            };
            if let Some(v4) = embedded
                && non_public_v4(v4).is_some()
            {
                return Some("an address that embeds a non-public IPv4 address");
            }
            if seg[0] == 0x2001 && seg[1] == 0x0db8 {
                return Some("a documentation address");
            }
            None
        }
    }
}

fn non_public_v4(ip: Ipv4Addr) -> Option<&'static str> {
    let o = ip.octets();
    Some(if ip.is_unspecified() || o[0] == 0 {
        "an unspecified address"
    } else if ip.is_loopback() {
        "a loopback address"
    } else if ip.is_private() {
        "a private-network address"
    } else if ip.is_link_local() {
        "a link-local address (this includes the cloud metadata service)"
    } else if o[0] == 100 && (o[1] & 0xc0) == 64 {
        "a carrier-grade NAT address"
    } else if ip.is_multicast() {
        "a multicast address"
    } else if ip.is_broadcast() {
        "a broadcast address"
    } else if (o[0] == 198 && (o[1] & 0xfe) == 18) || (o[0] == 192 && o[1] == 0 && o[2] == 0) {
        "a benchmarking or protocol-assignment address"
    } else if ip.is_documentation() {
        "a documentation address"
    } else if o[0] >= 240 {
        "a reserved address"
    } else {
        return None;
    })
}

/// Reads an IPv4 address the way a browser does (`inet_aton`): one to four parts, each decimal, octal (`0` prefix) or
/// hexadecimal (`0x`), the last part filling the remaining bytes. `2130706433`, `0x7f.1`, `017700000001` and `127.1` are all
/// 127.0.0.1. `Err(())` means "looks numeric but is not a valid address".
fn parse_ipv4_loose(host: &str) -> Option<Result<Ipv4Addr, ()>> {
    let parts: Vec<&str> = host.split('.').collect();
    let numeric = |p: &str| {
        !p.is_empty()
            && (p.bytes().all(|b| b.is_ascii_digit())
                || p.strip_prefix("0x")
                    .is_some_and(|h| h.bytes().all(|b| b.is_ascii_hexdigit())))
    };
    // A host name only counts as an address when its LAST label is numeric (WHATWG).
    if !numeric(parts.last()?) {
        return None;
    }
    if parts.len() > 4 || !parts.iter().all(|p| numeric(p) || p.is_empty()) {
        return Some(Err(()));
    }
    let mut values = Vec::new();
    for p in &parts {
        let v = if let Some(h) = p.strip_prefix("0x") {
            u64::from_str_radix(if h.is_empty() { "0" } else { h }, 16).ok()
        } else if p.len() > 1 && p.starts_with('0') {
            u64::from_str_radix(p, 8).ok()
        } else {
            p.parse().ok()
        };
        match v {
            Some(v) => values.push(v),
            None => return Some(Err(())),
        }
    }
    let last = values.pop()?;
    let mut ip: u64 = 0;
    for (i, v) in values.iter().enumerate() {
        if *v > 255 {
            return Some(Err(()));
        }
        ip |= v << (8 * (3 - i));
    }
    let room = 8 * (4 - values.len() as u32);
    if room < 64 && last >= 1u64 << room {
        return Some(Err(()));
    }
    ip |= last;
    Some(Ok(Ipv4Addr::from(u32::try_from(ip).ok()?)))
}

/// What a host name or literal says by itself, without DNS: `Err` with the reason when it is non-public, `Ok(Some)` for
/// an address literal that is public, `Ok(None)` for a name that needs resolving.
pub fn judge_host(host: &str) -> Result<Option<IpAddr>, String> {
    let blocked = |why: &str| {
        Err(format!(
            "{why} is not allowed: the browser does not reach private, loopback, link-local or internal destinations"
        ))
    };
    if let Ok(ip) = host.parse::<IpAddr>() {
        return match non_public(ip) {
            Some(why) => blocked(why),
            None => Ok(Some(ip)),
        };
    }
    match parse_ipv4_loose(host) {
        Some(Ok(ip)) => {
            return match non_public_v4(ip) {
                Some(why) => blocked(why),
                None => Ok(Some(IpAddr::V4(ip))),
            };
        }
        Some(Err(())) => return blocked("a malformed numeric address"),
        None => {}
    }
    let h = host.trim_end_matches('.');
    let internal = !h.contains('.')
        || h == "localhost"
        || [
            "localhost",
            "local",
            "internal",
            "localdomain",
            "lan",
            "home",
            "corp",
            "intranet",
            "home.arpa",
            "in-addr.arpa",
            "ip6.arpa",
        ]
        .iter()
        .any(|suffix| h.ends_with(&format!(".{suffix}")));
    if internal {
        return blocked("an internal host name");
    }
    Ok(None)
}

/// When a destination was judged, and how.
type Verdict = (Instant, Result<(), String>);

/// Resolves a host name to its addresses.
pub type Resolver =
    Arc<dyn Fn(String, u16) -> BoxFut<'static, std::io::Result<Vec<IpAddr>>> + Send + Sync>;

/// How long a resolved verdict is reused. It keeps a page that loads fifty sub-resources from one host from resolving it
/// fifty times; it also bounds how stale a verdict can be.
const VERDICT_TTL: Duration = Duration::from_secs(5);

/// The destination policy of one manager: which hosts a navigation or a request may reach. Private, loopback,
/// link-local, carrier-grade-NAT, unique-local, multicast, unspecified and metadata addresses, `localhost` and internal
/// names are refused unless the owner turned `allow_private_network` on. A host name is resolved HERE and every address
/// it resolves to is checked.
///
/// Limit that remains: the browser resolves the name again when it connects, so a name that answers differently the
/// second time (DNS rebinding) can slip between this check and the connection. Requests are held and checked one by one
/// when the browser supports it, which narrows the window to the length of one lookup; it does not close it.
pub struct NetGuard {
    allow_private: AtomicBool,
    exceptions: Mutex<Vec<String>>,
    resolver: Resolver,
    verdicts: Mutex<HashMap<String, Verdict>>,
    ttl: Mutex<Duration>,
}

impl NetGuard {
    /// A guard that resolves with the system resolver.
    pub fn new(allow_private: bool) -> Self {
        Self::with_resolver(
            allow_private,
            Arc::new(|host: String, port: u16| {
                Box::pin(async move {
                    let found = tokio::time::timeout(
                        Duration::from_secs(5),
                        tokio::net::lookup_host((host.as_str(), port)),
                    )
                    .await
                    .map_err(|_| std::io::Error::other("lookup timed out"))??;
                    Ok(found.map(|a| a.ip()).collect())
                })
            }),
        )
    }

    /// A guard with its own resolver (tests).
    pub fn with_resolver(allow_private: bool, resolver: Resolver) -> Self {
        Self {
            allow_private: AtomicBool::new(allow_private),
            exceptions: Mutex::default(),
            resolver,
            verdicts: Mutex::default(),
            ttl: Mutex::new(VERDICT_TTL),
        }
    }

    /// How long a verdict is reused (tests).
    #[doc(hidden)]
    pub fn set_verdict_ttl(&self, ttl: Duration) {
        *self
            .ttl
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = ttl;
    }

    /// Turns the owner's `allow_private_network` on or off.
    pub fn set_allow_private(&self, on: bool) {
        self.allow_private.store(on, Ordering::SeqCst);
        self.verdicts
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clear();
    }

    /// Whether private destinations are allowed.
    pub fn allows_private(&self) -> bool {
        self.allow_private.load(Ordering::SeqCst)
    }

    /// Lets one `scheme://host:port` origin through although it is private (tests that need a local origin next to
    /// others that must stay refused).
    pub fn allow_origin(&self, origin: &str) {
        self.exceptions
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .push(origin.to_ascii_lowercase());
    }

    /// Checks one URL. `Ok` when allowed.
    pub async fn check(&self, url: &str) -> Result<(), BrowserError> {
        self.verdict(url).await.map_err(BrowserError::Denied)
    }

    /// Like [`Self::check`], as the plain reason (for request interception).
    pub async fn verdict(&self, url: &str) -> Result<(), String> {
        if self.allows_private() {
            return Ok(());
        }
        let lower = url.to_ascii_lowercase();
        if !(lower.starts_with("http://") || lower.starts_with("https://")) {
            // about:, data:, blob: and the like do not leave the browser; check_url refuses what a tool may navigate to.
            return Ok(());
        }
        let Some((host, port)) = host_port(url) else {
            return Err("that address could not be read".to_owned());
        };
        if let Some(o) = origin_of(url)
            && self
                .exceptions
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .contains(&o)
        {
            return Ok(());
        }
        let key = format!("{host}:{port}");
        if let Some((at, v)) = self
            .verdicts
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(&key)
            && at.elapsed()
                < *self
                    .ttl
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
        {
            return v.clone();
        }
        let v = self.resolve_verdict(&host, port).await;
        let mut g = self
            .verdicts
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if g.len() > 512 {
            g.clear();
        }
        g.insert(key, (Instant::now(), v.clone()));
        v
    }

    /// The addresses a connection to `host:port` may use: every address the name resolves to was judged, and the caller
    /// connects to one of THESE (never to a name), which is what closes DNS rebinding for the proxy.
    pub async fn connect_addrs(&self, host: &str, port: u16) -> Result<Vec<IpAddr>, String> {
        let excepted = self
            .exceptions
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .iter()
            .any(|e| host_port(&format!("{e}/")).is_some_and(|(h, p)| h == host && p == port));
        let free = self.allows_private() || excepted;
        if !free {
            judge_host(host)?;
        }
        let addrs = if let Ok(ip) = host.parse::<IpAddr>() {
            vec![ip]
        } else if let Some(Ok(v4)) = parse_ipv4_loose(host) {
            vec![IpAddr::V4(v4)]
        } else {
            (self.resolver)(host.to_owned(), port)
                .await
                .map_err(|_| "the host name could not be resolved".to_owned())?
        };
        if addrs.is_empty() {
            return Err("the host name resolved to no address".to_owned());
        }
        if !free {
            for ip in &addrs {
                if let Some(why) = non_public(*ip) {
                    return Err(format!(
                        "the destination is {why}, which is not allowed: the browser does not reach private, loopback, link-local or internal destinations"
                    ));
                }
            }
        }
        Ok(addrs)
    }

    async fn resolve_verdict(&self, host: &str, port: u16) -> Result<(), String> {
        if judge_host(host)?.is_some() {
            return Ok(());
        }
        let addrs = (self.resolver)(host.to_owned(), port)
            .await
            .map_err(|_| "the host name could not be resolved".to_owned())?;
        if addrs.is_empty() {
            return Err("the host name resolved to no address".to_owned());
        }
        // EVERY address counts: a name that also answers with a private address is refused.
        for ip in addrs {
            if let Some(why) = non_public(ip) {
                return Err(format!(
                    "the host name resolves to {why}, which is not allowed: the browser does not reach private, loopback, link-local or internal destinations"
                ));
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn origins_are_compared_exactly() {
        let allowed = vec!["https://chatgpt.com".to_owned()];
        for ok in [
            "https://chatgpt.com/",
            "https://ChatGPT.com/c/1?x=1#y",
            "about:blank",
        ] {
            assert!(within_origins(ok, &allowed), "{ok}");
        }
        for bad in [
            "https://chatgpt.com.evil.test/",
            "https://evil.test/https://chatgpt.com",
            "http://chatgpt.com/",
            "https://chatgpt.com:8443/",
            "https://user@chatgpt.com/",
            "https://auth.chatgpt.com/",
            "chrome://settings",
            "",
        ] {
            assert!(!within_origins(bad, &allowed), "{bad}");
        }
    }

    #[test]
    fn only_plain_http_urls_pass() {
        for ok in [
            "http://localhost:3000/x?y=1",
            "https://example.com",
            "HTTPS://Example.com/a#b",
        ] {
            assert!(check_url(ok).is_ok(), "{ok}");
        }
        for bad in [
            "",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "chrome://settings",
            "devtools://x",
            "data:text/html,hi",
            "view-source:https://a.b",
            "https://user:pw@example.com/",
            "http://",
            "https:///path",
            "ftp://a.b",
            "http://a.b/\n",
            "about:blank",
        ] {
            assert!(check_url(bad).is_err(), "{bad:?}");
        }
        assert!(check_url(&format!("https://a.b/{}", "x".repeat(3000))).is_err());
    }

    fn refused(host: &str) -> bool {
        judge_host(host).is_err()
    }

    #[test]
    fn every_way_to_write_a_private_address_is_refused() {
        for h in [
            "127.0.0.1",
            "127.1",
            "127.0.1",
            "2130706433",
            "0x7f000001",
            "0x7f.1",
            "017700000001",
            "0177.0.0.1",
            "10.0.0.1",
            "172.16.0.1",
            "172.31.255.255",
            "192.168.1.1",
            "169.254.169.254",
            "100.64.0.1",
            "100.127.255.255",
            "0.0.0.0",
            "0",
            "224.0.0.1",
            "255.255.255.255",
            "198.18.0.1",
            "240.0.0.1",
            "::1",
            "::",
            "fd00::1",
            "fd00:ec2::254",
            "fe80::1",
            "fc00::1",
            "ff02::1",
            "::ffff:127.0.0.1",
            "::ffff:10.1.2.3",
            "::127.0.0.1",
            "64:ff9b::7f00:1",
            "2002:7f00:1::1",
            "localhost",
            "foo.localhost",
            "LOCALHOST",
            "printer.local",
            "metadata.internal",
            "intranet",
            "router.lan",
            "app.home.arpa",
            "localhost.",
            "1.2.3.4.5",
            "1.2.3.999",
        ] {
            assert!(refused(h), "{h} should be refused");
        }
    }

    #[test]
    fn public_addresses_and_ordinary_names_pass_the_static_check() {
        for h in [
            "8.8.8.8",
            "93.184.216.34",
            "2606:4700:4700::1111",
            "example.com",
            "chatgpt.com",
            "a.b.example.org",
            "100.128.0.1",
            "172.32.0.1",
        ] {
            assert!(judge_host(h).is_ok(), "{h}");
        }
        assert_eq!(judge_host("example.com"), Ok(None));
    }

    #[test]
    fn urls_are_split_into_host_and_port() {
        assert_eq!(host_port("http://[::1]:8080/x"), Some(("::1".into(), 8080)));
        assert_eq!(
            host_port("https://Example.com./a"),
            Some(("example.com".into(), 443))
        );
        assert_eq!(host_port("http://a.b:81?x"), Some(("a.b".into(), 81)));
        assert_eq!(host_port("http://a@b/"), None);
    }

    fn fake_resolver(answers: Arc<Mutex<Vec<Vec<IpAddr>>>>) -> Resolver {
        Arc::new(move |_h, _p| {
            let next = answers.lock().unwrap().remove(0);
            Box::pin(async move { Ok(next) })
        })
    }

    #[tokio::test]
    async fn a_name_is_refused_when_any_of_its_addresses_is_private() {
        let public: IpAddr = "93.184.216.34".parse().unwrap();
        let private: IpAddr = "10.0.0.5".parse().unwrap();
        let g = NetGuard::with_resolver(
            false,
            fake_resolver(Arc::new(Mutex::new(vec![
                vec![public, private],
                vec![public],
            ]))),
        );
        assert!(
            g.check("https://mixed.example/").await.is_err(),
            "one private address is enough"
        );
        assert!(g.check("https://clean.example/").await.is_ok());
        // The owner's switch lifts every check; turning it off again restores them.
        g.set_allow_private(true);
        assert!(g.check("http://127.0.0.1/").await.is_ok());
        g.set_allow_private(false);
        assert!(g.check("http://127.0.0.1/").await.is_err());
        assert!(g.check("http://[::ffff:7f00:1]/").await.is_err());
    }

    #[tokio::test]
    async fn a_rebinding_name_is_caught_once_the_short_verdict_expires() {
        let public: IpAddr = "93.184.216.34".parse().unwrap();
        let private: IpAddr = "127.0.0.1".parse().unwrap();
        let g = NetGuard::with_resolver(
            false,
            fake_resolver(Arc::new(Mutex::new(vec![vec![public], vec![private]]))),
        );
        g.set_verdict_ttl(Duration::from_millis(200));
        assert!(g.check("http://rebind.example/").await.is_ok());
        // Inside the verdict window the first answer stands (this is the limit documented for DNS rebinding) ...
        assert!(g.check("http://rebind.example/").await.is_ok());
        // ... and once it expires the next lookup is judged afresh.
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(g.check("http://rebind.example/").await.is_err());
    }

    #[tokio::test]
    async fn an_unresolvable_name_and_non_web_schemes() {
        let g = NetGuard::with_resolver(
            false,
            Arc::new(|_h, _p| Box::pin(async { Err(std::io::Error::other("nx")) })),
        );
        assert!(g.check("http://nope.example/").await.is_err());
        assert!(g.check("about:blank").await.is_ok());
        g.allow_origin("http://127.0.0.1:9");
        assert!(g.check("http://127.0.0.1:9/x").await.is_ok());
        assert!(g.check("http://127.0.0.1:10/x").await.is_err());
    }
}
