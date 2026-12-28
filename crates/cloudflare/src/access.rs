//! Cloudflare Access JWT verification at the origin.
//!
//! Edge authentication is not origin authorization: anything that can reach the origin port could replay or forge
//! headers, so the origin checks the signed assertion itself: RS256 signature against the team's published keys
//! (with rotation), issuer, audience tag, expiry and not-before; then maps it to an allow-listed caller.

use jsonwebtoken::{Algorithm, DecodingKey, Validation, decode, decode_header};
use serde::Deserialize;
use serde_json::Value;
use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

/// A published signing key (RSA only; Cloudflare Access signs with RS256).
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct Jwk {
    /// Key id referenced by the token header.
    pub kid: String,
    /// Key type; anything but `RSA` is ignored.
    pub kty: String,
    /// Modulus, base64url.
    #[serde(default)]
    pub n: String,
    /// Exponent, base64url.
    #[serde(default)]
    pub e: String,
}

/// Where signing keys come from (replaceable in tests).
pub trait JwksSource: Send + Sync {
    /// Fetches the current key set.
    fn fetch(&self) -> Pin<Box<dyn Future<Output = Result<Vec<Jwk>, String>> + Send + '_>>;
}

/// `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`.
pub struct HttpJwks {
    url: String,
    http: reqwest::Client,
}

impl HttpJwks {
    /// Creates a source for a validated team domain.
    pub fn new(team_domain: &str) -> Result<Self, AccessError> {
        validate_team_domain(team_domain)?;
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(10))
            .build()
            .map_err(|_| AccessError::Config("http client"))?;
        Ok(Self {
            url: format!("https://{team_domain}/cdn-cgi/access/certs"),
            http,
        })
    }
}

impl JwksSource for HttpJwks {
    fn fetch(&self) -> Pin<Box<dyn Future<Output = Result<Vec<Jwk>, String>> + Send + '_>> {
        Box::pin(async move {
            let r = self
                .http
                .get(&self.url)
                .send()
                .await
                .map_err(|_| "network".to_owned())?;
            if !r.status().is_success() {
                return Err(format!("status {}", r.status().as_u16()));
            }
            #[derive(Deserialize)]
            struct Set {
                keys: Vec<Jwk>,
            }
            r.json::<Set>()
                .await
                .map(|s| s.keys)
                .map_err(|_| "malformed key set".to_owned())
        })
    }
}

/// Only `<label>.cloudflareaccess.com`: the key fetch target is derived from user input, so it is pinned to the
/// Cloudflare Access domain (no arbitrary hosts, ports, paths or credentials).
pub fn validate_team_domain(d: &str) -> Result<(), AccessError> {
    let ok = d
        .strip_suffix(".cloudflareaccess.com")
        .is_some_and(|label| {
            !label.is_empty()
                && label.len() <= 63
                && label
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
                && !label.starts_with('-')
                && !label.ends_with('-')
        });
    if ok {
        Ok(())
    } else {
        Err(AccessError::Config(
            "team domain must be <team>.cloudflareaccess.com",
        ))
    }
}

/// Verifier settings.
#[derive(Debug, Clone)]
pub struct AccessConfig {
    /// `<team>.cloudflareaccess.com`.
    pub team_domain: String,
    /// Application audience (AUD) tag.
    pub audience: String,
    /// Callers allowed to use this origin: user emails, service-token client ids or subject ids. Empty denies all.
    pub allowed: Vec<String>,
    /// Clock skew tolerance for `exp` / `nbf`.
    pub leeway: Duration,
    /// How long fetched keys are trusted.
    pub key_ttl: Duration,
    /// Minimum spacing of key refetches (an unknown `kid` triggers a refetch for rotation, but not more than this).
    pub min_refetch: Duration,
}

impl AccessConfig {
    /// Defaults: 60 s skew, keys cached 10 min, refetch at most every 30 s.
    pub fn new(
        team_domain: impl Into<String>,
        audience: impl Into<String>,
        allowed: Vec<String>,
    ) -> Self {
        Self {
            team_domain: team_domain.into(),
            audience: audience.into(),
            allowed,
            leeway: Duration::from_secs(60),
            key_ttl: Duration::from_secs(600),
            min_refetch: Duration::from_secs(30),
        }
    }
}

/// A verified caller.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Identity {
    /// Stable principal id for the MCP layer, e.g. `access:alice@example.com`.
    pub principal: String,
}

/// Why a token was refused. Variants are safe to log; they never contain token content.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AccessError {
    /// Invalid verifier configuration.
    Config(&'static str),
    /// No assertion header.
    Missing,
    /// Not a JWT, wrong algorithm, or no `kid`.
    Malformed,
    /// Signature, issuer, audience or time checks failed.
    Invalid,
    /// `kid` not in the published key set (even after a permitted refetch).
    UnknownKey,
    /// Keys could not be fetched and none are cached.
    KeysUnavailable,
    /// Valid assertion for a caller that is not on the allow-list.
    NotAllowed,
}

impl std::fmt::Display for AccessError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Config(m) => m,
            Self::Missing => "missing access assertion",
            Self::Malformed => "malformed access assertion",
            Self::Invalid => "invalid access assertion",
            Self::UnknownKey => "unknown signing key",
            Self::KeysUnavailable => "signing keys unavailable",
            Self::NotAllowed => "caller is not authorized",
        })
    }
}

impl std::error::Error for AccessError {}

#[derive(Default)]
struct Cache {
    keys: HashMap<String, DecodingKey>,
    fetched_at: Option<Instant>,
    /// When the last fetch ended, well or not.
    last_attempt: Option<Instant>,
}

/// The published keys, shared with the task that fetches them.
struct Keys {
    source: Box<dyn JwksSource>,
    cache: Mutex<Cache>,
}

impl Keys {
    fn cache(&self) -> MutexGuard<'_, Cache> {
        self.cache.lock().unwrap_or_else(PoisonError::into_inner)
    }

    async fn fetch(&self) {
        let fetched = self.source.fetch().await;
        let mut c = self.cache();
        c.last_attempt = Some(Instant::now());
        // A failed fetch keeps the old set, which is used until its time is up.
        let Ok(keys) = fetched else { return };
        c.keys = keys
            .into_iter()
            .filter(|k| k.kty == "RSA")
            .filter_map(|k| {
                DecodingKey::from_rsa_components(&k.n, &k.e)
                    .ok()
                    .map(|d| (k.kid, d))
            })
            .collect();
        c.fetched_at = Some(Instant::now());
    }
}

/// Verifies `Cf-Access-Jwt-Assertion` values.
pub struct AccessVerifier {
    cfg: AccessConfig,
    keys: Arc<Keys>,
    /// Held by the one fetch that runs; whoever needs its result waits for it.
    turn: Arc<tokio::sync::Mutex<()>>,
}

impl AccessVerifier {
    /// Creates a verifier. The team domain must be a Cloudflare Access domain.
    pub fn new(cfg: AccessConfig, source: Box<dyn JwksSource>) -> Result<Self, AccessError> {
        validate_team_domain(&cfg.team_domain)?;
        if cfg.audience.is_empty() || cfg.audience.len() > 128 {
            return Err(AccessError::Config("audience tag is required"));
        }
        Ok(Self {
            cfg,
            keys: Arc::new(Keys {
                source,
                cache: Mutex::default(),
            }),
            turn: Arc::default(),
        })
    }

    /// Creates a verifier that fetches keys over HTTPS from the team domain.
    pub fn with_http(cfg: AccessConfig) -> Result<Self, AccessError> {
        let src = HttpJwks::new(&cfg.team_domain)?;
        Self::new(cfg, Box::new(src))
    }

    /// A cached key, only while the key set is fresh: past the TTL, tokens fail closed until a refetch succeeds.
    fn lookup(&self, kid: &str) -> Option<DecodingKey> {
        let c = self.keys.cache();
        if self.fresh(&c) {
            c.keys.get(kid).cloned()
        } else {
            None
        }
    }

    fn fresh(&self, c: &Cache) -> bool {
        c.fetched_at.is_some_and(|t| t.elapsed() < self.cfg.key_ttl)
    }

    /// Whether another fetch may start now.
    fn may_fetch(&self) -> bool {
        self.keys
            .cache()
            .last_attempt
            .is_none_or(|t| t.elapsed() >= self.cfg.min_refetch)
    }

    /// Fetches in a task of its own: a request that is abandoned meanwhile neither ends the fetch nor costs the
    /// others its result.
    fn fetch(&self, turn: tokio::sync::OwnedMutexGuard<()>) -> tokio::task::JoinHandle<()> {
        let keys = Arc::clone(&self.keys);
        tokio::spawn(async move {
            keys.fetch().await;
            drop(turn);
        })
    }

    /// The key `kid` after a refetch of the set, which runs once for everyone who waits for it and at most once per
    /// `min_refetch` (an unknown `kid` is how rotation shows up, so it may trigger this, but a flood of bogus kids
    /// cannot turn into a flood of fetches).
    async fn refetched(&self, kid: &str) -> Result<DecodingKey, AccessError> {
        let turn = Arc::clone(&self.turn).lock_owned().await;
        // The fetch waited for may have brought it.
        if let Some(key) = self.lookup(kid) {
            return Ok(key);
        }
        if self.may_fetch() {
            let _ = self.fetch(turn).await;
        }
        self.lookup(kid).ok_or_else(|| {
            let c = self.keys.cache();
            if self.fresh(&c) && !c.keys.is_empty() {
                AccessError::UnknownKey
            } else {
                AccessError::KeysUnavailable
            }
        })
    }

    /// Fetches the set shortly before its time is up, while the old one still answers, so that nobody has to wait.
    fn renew(&self) {
        let due = self
            .keys
            .cache()
            .fetched_at
            .is_some_and(|t| t.elapsed() >= self.cfg.key_ttl - self.cfg.key_ttl / 10);
        if due
            && let Ok(turn) = Arc::clone(&self.turn).try_lock_owned()
            && self.may_fetch()
        {
            drop(self.fetch(turn));
        }
    }

    /// Verifies a token and authorizes the caller.
    pub async fn verify(&self, token: &str) -> Result<Identity, AccessError> {
        if token.is_empty() {
            return Err(AccessError::Missing);
        }
        if token.len() > 16 * 1024 {
            return Err(AccessError::Malformed);
        }
        let header = decode_header(token).map_err(|_| AccessError::Malformed)?;
        if header.alg != Algorithm::RS256 {
            return Err(AccessError::Malformed); // never honour `none`, HS256 key confusion, or any other algorithm
        }
        let kid = header.kid.ok_or(AccessError::Malformed)?;
        let key = if let Some(key) = self.lookup(&kid) {
            self.renew();
            key
        } else {
            self.refetched(&kid).await?
        };
        let mut v = Validation::new(Algorithm::RS256);
        v.set_audience(&[self.cfg.audience.as_str()]);
        v.set_issuer(&[format!("https://{}", self.cfg.team_domain)]);
        v.leeway = self.cfg.leeway.as_secs();
        v.validate_exp = true;
        v.validate_nbf = true;
        v.set_required_spec_claims(&["exp", "iss", "aud"]);
        let data = decode::<Value>(token, &key, &v).map_err(|_| AccessError::Invalid)?;
        let claims = data.claims;
        let text = |k: &str| {
            claims
                .get(k)
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
        };
        // Users carry `email`; service tokens carry `common_name` (the client id); `sub` is the fallback.
        let candidates: Vec<&str> = ["email", "common_name", "sub"]
            .iter()
            .filter_map(|k| text(k))
            .collect();
        let who = candidates
            .iter()
            .find(|c| self.cfg.allowed.iter().any(|a| a.eq_ignore_ascii_case(c)));
        match who {
            Some(w) => Ok(Identity {
                principal: format!("access:{}", w.to_ascii_lowercase()),
            }),
            None => Err(AccessError::NotAllowed),
        }
    }
}
