//! Managed remote ingress configuration: parsing, validation, matching and atomic replacement.
//!
//! Rules are matched against the request's host and (percent-decoded) path exactly like the reference connector:
//! first match wins, the last rule is the catch-all. A rule's `service` is validated as metadata and then used
//! only to decide *what kind* of response to give: an HTTP(S)/WebSocket service selects the injected in-memory
//! handler, `http_status:N` answers locally. The service address is never dialled.

use regex::{Regex, RegexBuilder};
use serde::Deserialize;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use tokio::sync::watch;

/// Largest accepted remote configuration document.
pub(crate) const MAX_CONFIG_BYTES: usize = 1 << 20;
/// Most ingress rules accepted in one configuration.
pub(crate) const MAX_RULES: usize = 256;
const MAX_PATTERN_LEN: usize = 1024;
const MAX_HOSTNAME_LEN: usize = 253;
const REGEX_SIZE_LIMIT: usize = 256 * 1024;

/// What a matched rule does with the request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RouteService {
    /// Served by the in-memory handler. Carries only `scheme://host[:port]` of the Dashboard service for display.
    Handler(String),
    /// Answered locally with this status and an empty body.
    Status(u16),
}

/// One sanitized ingress rule.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Route {
    /// Hostname pattern (empty = any).
    pub hostname: String,
    /// Path regular expression (empty = any).
    pub path: String,
    /// What the rule does.
    pub service: RouteService,
}

/// Versioned snapshot of the applied rules.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RoutesSnapshot {
    /// Configuration version the Edge assigned.
    pub version: i32,
    /// Rules in match order.
    pub routes: Vec<Route>,
}

/// Why a remote configuration was refused. Never contains rule contents beyond the rule index.
#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum ConfigRejection {
    /// Document too large.
    #[error("configuration is too large")]
    TooLarge,
    /// Not valid configuration JSON.
    #[error("configuration is not valid JSON")]
    Malformed,
    /// No rules at all.
    #[error("configuration has no ingress rules")]
    Empty,
    /// More than the supported number of rules.
    #[error("configuration has too many ingress rules")]
    TooManyRules,
    /// A rule's service is not HTTP(S)/WebSocket or `http_status`.
    #[error("rule {0} uses a service that cannot be served in memory")]
    UnsupportedService(usize),
    /// A rule's hostname is malformed.
    #[error("rule {0} has an invalid hostname")]
    BadHostname(usize),
    /// A rule's path pattern is invalid or too large.
    #[error("rule {0} has an invalid path pattern")]
    BadPath(usize),
    /// Last rule must be a catch-all and no other rule may be.
    #[error("rule {0} breaks the catch-all ordering")]
    CatchAll(usize),
}

#[derive(Debug, Clone)]
enum Target {
    Handler,
    Status(u16),
}

#[derive(Debug, Clone)]
struct Rule {
    hostname: String,
    path: Option<Regex>,
    target: Target,
    shown: Route,
}

impl Rule {
    fn matches(&self, host: &str, path: &str) -> bool {
        let host_ok =
            self.hostname.is_empty() || self.hostname == "*" || match_host(&self.hostname, host);
        host_ok && self.path.as_ref().is_none_or(|p| p.is_match(path))
    }
}

fn match_host(rule: &str, host: &str) -> bool {
    if rule == host {
        return true;
    }
    rule.strip_prefix('*')
        .filter(|suffix| suffix.starts_with('.'))
        .is_some_and(|suffix| host.ends_with(suffix))
}

/// The rule that applied to a request.
#[derive(Debug, Clone)]
pub(crate) struct Matched {
    pub(crate) index: usize,
    pub(crate) route: Route,
    pub(crate) status: Option<u16>,
}

/// An immutable, validated rule list.
#[derive(Debug, Clone)]
pub(crate) struct RouteTable {
    rules: Vec<Rule>,
}

#[derive(Deserialize)]
struct RawConfig {
    #[serde(default)]
    ingress: Vec<RawRule>,
}

#[derive(Deserialize)]
struct RawRule {
    #[serde(default)]
    hostname: Option<String>,
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    service: String,
}

fn valid_hostname(h: &str) -> bool {
    if h.is_empty() || h == "*" {
        return true;
    }
    if h.len() > MAX_HOSTNAME_LEN || h.contains(':') || h.rfind('*').is_some_and(|i| i > 0) {
        return false;
    }
    let body = h.strip_prefix("*.").unwrap_or(h);
    !body.is_empty()
        && body.split('.').all(|l| {
            !l.is_empty()
                && l.len() <= 63
                && !l.starts_with('-')
                && !l.ends_with('-')
                && l.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        })
}

/// `scheme://host[:port]` of a Dashboard service, or `None` when it is not an HTTP(S)/WebSocket URL. The result
/// drops userinfo, path and query: nothing the Dashboard supplied is ever echoed except the authority.
fn service_authority(service: &str) -> Option<String> {
    let url = url::Url::parse(service).ok()?;
    if !matches!(url.scheme(), "http" | "https" | "ws" | "wss") {
        return None;
    }
    let host = url.host_str()?;
    Some(match url.port() {
        Some(p) => format!("{}://{host}:{p}", url.scheme()),
        None => format!("{}://{host}", url.scheme()),
    })
}

impl RouteTable {
    /// Used before the first valid configuration (managed tunnels): every request gets 503.
    pub(crate) fn unconfigured() -> Self {
        Self::catch_all(Target::Status(503), RouteService::Status(503))
    }

    /// Used by Quick Tunnels: every request goes to the handler.
    pub(crate) fn handler_only() -> Self {
        Self::catch_all(
            Target::Handler,
            RouteService::Handler("in-memory".to_owned()),
        )
    }

    fn catch_all(target: Target, service: RouteService) -> Self {
        Self {
            rules: vec![Rule {
                hostname: String::new(),
                path: None,
                target,
                shown: Route {
                    hostname: String::new(),
                    path: String::new(),
                    service,
                },
            }],
        }
    }

    /// Parses and validates a remote configuration document.
    pub(crate) fn parse_remote(json: &[u8]) -> Result<Self, ConfigRejection> {
        if json.len() > MAX_CONFIG_BYTES {
            return Err(ConfigRejection::TooLarge);
        }
        let raw: RawConfig =
            serde_json::from_slice(json).map_err(|_| ConfigRejection::Malformed)?;
        if raw.ingress.is_empty() {
            return Err(ConfigRejection::Empty);
        }
        if raw.ingress.len() > MAX_RULES {
            return Err(ConfigRejection::TooManyRules);
        }
        let total = raw.ingress.len();
        let mut rules = Vec::with_capacity(total);
        for (i, r) in raw.ingress.into_iter().enumerate() {
            let hostname = r.hostname.unwrap_or_default().to_ascii_lowercase();
            if !valid_hostname(&hostname) {
                return Err(ConfigRejection::BadHostname(i));
            }
            let path_src = r.path.unwrap_or_default();
            if path_src.len() > MAX_PATTERN_LEN {
                return Err(ConfigRejection::BadPath(i));
            }
            let path = if path_src.is_empty() {
                None
            } else {
                Some(
                    RegexBuilder::new(&path_src)
                        .size_limit(REGEX_SIZE_LIMIT)
                        .nest_limit(64)
                        .build()
                        .map_err(|_| ConfigRejection::BadPath(i))?,
                )
            };
            let catch_all = (hostname.is_empty() || hostname == "*") && path_src.is_empty();
            if (i == total - 1) != catch_all {
                return Err(ConfigRejection::CatchAll(i));
            }
            let (target, service) = if let Some(code) = r.service.strip_prefix("http_status:") {
                let code: u16 = code
                    .parse()
                    .ok()
                    .filter(|c| (100..=999).contains(c))
                    .ok_or(ConfigRejection::UnsupportedService(i))?;
                (Target::Status(code), RouteService::Status(code))
            } else {
                let authority =
                    service_authority(&r.service).ok_or(ConfigRejection::UnsupportedService(i))?;
                (Target::Handler, RouteService::Handler(authority))
            };
            rules.push(Rule {
                shown: Route {
                    hostname: hostname.clone(),
                    path: path_src,
                    service,
                },
                hostname,
                path,
                target,
            });
        }
        Ok(Self { rules })
    }

    /// First matching rule for `host` (port stripped by the caller) and decoded `path`; the catch-all otherwise.
    pub(crate) fn find(&self, host: &str, path: &str) -> Matched {
        let host = host.to_ascii_lowercase();
        let index = self
            .rules
            .iter()
            .position(|r| r.matches(&host, path))
            .unwrap_or(self.rules.len() - 1);
        let rule = &self.rules[index];
        Matched {
            index,
            route: rule.shown.clone(),
            status: match rule.target {
                Target::Status(c) => Some(c),
                Target::Handler => None,
            },
        }
    }

    pub(crate) fn routes(&self) -> Vec<Route> {
        self.rules.iter().map(|r| r.shown.clone()).collect()
    }
}

/// Result of applying a configuration, in the shape the Edge expects back.
pub(crate) struct Applied {
    pub(crate) latest_version: i32,
    pub(crate) error: Option<String>,
}

struct State {
    version: i32,
    table: Arc<RouteTable>,
}

/// The atomically replaceable rule set shared by all streams of a tunnel.
pub(crate) struct RouteStore {
    state: Mutex<State>,
    configured: watch::Sender<Option<i32>>,
    rejected: AtomicU64,
}

impl RouteStore {
    /// `managed`: start closed (503) and wait for the Edge to push rules; otherwise start with handler-only.
    pub(crate) fn new(managed: bool) -> Self {
        let (table, version, configured) = if managed {
            (RouteTable::unconfigured(), -1, None)
        } else {
            (RouteTable::handler_only(), 0, Some(0))
        };
        Self {
            state: Mutex::new(State {
                version,
                table: Arc::new(table),
            }),
            configured: watch::channel(configured).0,
            rejected: AtomicU64::new(0),
        }
    }

    pub(crate) fn current(&self) -> Arc<RouteTable> {
        Arc::clone(&self.lock().table)
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(crate) fn subscribe(&self) -> watch::Receiver<Option<i32>> {
        self.configured.subscribe()
    }

    pub(crate) fn snapshot(&self) -> Option<RoutesSnapshot> {
        let s = self.lock();
        (s.version >= 0).then(|| RoutesSnapshot {
            version: s.version,
            routes: s.table.routes(),
        })
    }

    /// Number of configurations refused since start.
    pub(crate) fn rejected(&self) -> u64 {
        self.rejected.load(Ordering::Relaxed)
    }

    /// Applies `json` if `version` is newer than the current one. Invalid documents leave the last good rule set
    /// in force (fail closed: unsupported rules never partially apply).
    pub(crate) fn apply(&self, version: i32, json: &[u8]) -> Applied {
        let mut s = self.lock();
        if s.version >= version {
            return Applied {
                latest_version: s.version,
                error: None,
            };
        }
        match RouteTable::parse_remote(json) {
            Ok(table) => {
                s.table = Arc::new(table);
                s.version = version;
                self.configured.send_replace(Some(version));
                Applied {
                    latest_version: version,
                    error: None,
                }
            }
            Err(e) => {
                self.rejected.fetch_add(1, Ordering::Relaxed);
                Applied {
                    latest_version: s.version,
                    error: Some(e.to_string()),
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg(rules: &str) -> Vec<u8> {
        format!(r#"{{"ingress":{rules},"warp-routing":{{"enabled":false}}}}"#).into_bytes()
    }

    fn table(rules: &str) -> RouteTable {
        RouteTable::parse_remote(&cfg(rules)).unwrap()
    }

    #[test]
    fn matches_first_rule_then_catch_all() {
        let t = table(
            r#"[{"hostname":"mcp.example.com","path":"^/mcp$","service":"http://localhost:1"},
                {"hostname":"*.example.com","service":"https://other"},
                {"service":"http_status:404"}]"#,
        );
        assert_eq!(t.find("mcp.example.com", "/mcp").index, 0);
        assert_eq!(t.find("mcp.example.com", "/other").index, 1);
        assert_eq!(t.find("a.b.example.com", "/").index, 1);
        assert_eq!(t.find("MCP.EXAMPLE.COM", "/mcp").index, 0);
        let m = t.find("evil.test", "/mcp");
        assert_eq!((m.index, m.status), (2, Some(404)));
        // The wildcard needs a label: the bare domain falls through.
        assert_eq!(t.find("example.com", "/").index, 2);
        // Path patterns are unanchored regexes like the reference.
        let t2 = table(r#"[{"path":"mcp","service":"http://x"},{"service":"http_status:404"}]"#);
        assert_eq!(t2.find("h", "/a/mcp/b").index, 0);
    }

    #[test]
    fn service_authority_is_all_that_survives() {
        let t = table(
            r#"[{"hostname":"h.example.com","service":"https://user:pw@127.0.0.1:8443/secret/path?token=1"},
                {"service":"http_status:503"}]"#,
        );
        let routes = t.routes();
        assert_eq!(
            routes[0].service,
            RouteService::Handler("https://127.0.0.1:8443".into())
        );
        let dump = format!("{routes:?}");
        assert!(!dump.contains("pw") && !dump.contains("secret") && !dump.contains("token"));
    }

    #[test]
    fn rejects_unsafe_and_malformed_rules() {
        let bad = |rules: &str| RouteTable::parse_remote(&cfg(rules)).unwrap_err();
        for svc in [
            "ssh://localhost:22",
            "tcp://localhost:3389",
            "rdp://x",
            "unix:/var/run/x.sock",
            "unix+tls:/x",
            "bastion",
            "socks-proxy",
            "hello_world",
            "http://",
            "localhost:8080",
            "file:///etc/passwd",
            "",
        ] {
            let r = format!(
                r#"[{{"hostname":"a.example.com","service":"{svc}"}},{{"service":"http_status:404"}}]"#
            );
            assert_eq!(bad(&r), ConfigRejection::UnsupportedService(0), "{svc}");
        }
        assert_eq!(
            bad(
                r#"[{"hostname":"a.example.com","service":"http_status:99"},{"service":"http_status:404"}]"#
            ),
            ConfigRejection::UnsupportedService(0)
        );
        assert_eq!(bad("[]"), ConfigRejection::Empty);
        // No catch-all at the end.
        assert_eq!(
            bad(r#"[{"hostname":"a.example.com","service":"http://x"}]"#),
            ConfigRejection::CatchAll(0)
        );
        // Catch-all not last.
        assert_eq!(
            bad(
                r#"[{"service":"http://x"},{"hostname":"a.example.com","service":"http://y"},{"service":"http_status:404"}]"#
            ),
            ConfigRejection::CatchAll(0)
        );
        for h in [
            "a.example.com:8080",
            "a*.example.com",
            "exa mple.com",
            "-bad.com",
            "a..b.com",
        ] {
            let r = format!(
                r#"[{{"hostname":"{h}","service":"http://x"}},{{"service":"http_status:404"}}]"#
            );
            assert_eq!(bad(&r), ConfigRejection::BadHostname(0), "{h}");
        }
        assert_eq!(
            bad(r#"[{"path":"(unclosed","service":"http://x"},{"service":"http_status:404"}]"#),
            ConfigRejection::BadPath(0)
        );
        assert_eq!(
            RouteTable::parse_remote(b"not json").unwrap_err(),
            ConfigRejection::Malformed
        );
        assert_eq!(
            RouteTable::parse_remote(&vec![b' '; MAX_CONFIG_BYTES + 1]).unwrap_err(),
            ConfigRejection::TooLarge
        );
        let many: Vec<String> = (0..=MAX_RULES)
            .map(|i| format!(r#"{{"hostname":"h{i}.example.com","service":"http://x"}}"#))
            .chain(std::iter::once(
                r#"{"service":"http_status:404"}"#.to_owned(),
            ))
            .collect();
        assert_eq!(
            bad(&format!("[{}]", many.join(","))),
            ConfigRejection::TooManyRules
        );
    }

    #[test]
    fn store_is_closed_until_configured_and_replaces_atomically() {
        let s = RouteStore::new(true);
        let rx = s.subscribe();
        assert_eq!(*rx.borrow(), None);
        assert!(s.snapshot().is_none());
        let m = s.current().find("any.example.com", "/");
        assert_eq!(m.status, Some(503));

        let good = cfg(
            r#"[{"hostname":"mcp.example.com","service":"http://x"},{"service":"http_status:404"}]"#,
        );
        let a = s.apply(3, &good);
        assert_eq!((a.latest_version, a.error), (3, None));
        assert_eq!(*rx.borrow(), Some(3));
        assert_eq!(s.current().find("mcp.example.com", "/").status, None);

        // Stale or equal versions are ignored.
        let a = s.apply(3, &cfg(r#"[{"service":"http_status:500"}]"#));
        assert_eq!((a.latest_version, a.error), (3, None));
        let a = s.apply(2, &cfg(r#"[{"service":"http_status:500"}]"#));
        assert_eq!(a.latest_version, 3);
        assert_eq!(s.current().find("mcp.example.com", "/").status, None);

        // An invalid newer update is refused and the last good rules stay.
        let a = s.apply(4, &cfg(r#"[{"hostname":"mcp.example.com","service":"ssh://x:22"},{"service":"http_status:404"}]"#));
        assert_eq!(a.latest_version, 3);
        assert!(a.error.is_some());
        assert_eq!(s.rejected(), 1);
        assert_eq!(s.snapshot().unwrap().version, 3);
        assert_eq!(s.current().find("mcp.example.com", "/").status, None);
    }

    #[test]
    fn quick_store_routes_everything_to_the_handler() {
        let s = RouteStore::new(false);
        assert_eq!(s.current().find("x.trycloudflare.com", "/mcp").status, None);
    }
}
