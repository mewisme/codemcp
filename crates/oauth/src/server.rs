//! The authorization server and resource-server verification.

use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use url::Url;

use crate::client::{ClientResolver, MAX_REDIRECT_URIS};
use crate::clock::Clock;
use crate::config::IssuerConfig;
use crate::error::{ConfigError, OAuthError, StoreError};
use crate::redirect::{
    is_loopback_redirect, redirect_matches, validate_cimd_id, validate_redirect_uri,
};
use crate::store::{
    ClientRow, GrantSeed, NewTokens, RevokedRow, RotateOutcome, RotateReq, StaticClientRow, Store,
};
use crate::types::{
    AuthorizeError, AuthorizeParams, BrowserBinding, BrowserPoll, ClientIdentity, Decision,
    GrantView, NewStaticClient, Page, PendingConsent, PendingView, RevokedGrant, StaticClientView,
    TokenResult, VerifiedToken, VerifyError,
};
use crate::util::{
    RateLimiter, b64url, consent_code, ct_eq, enc, hex, pkce_challenge, rand_bytes, remote_key,
    sanitize_display, sha256_hex, valid_pkce_string,
};

const MAX_PENDING: usize = 8;

type RevocationHook = Arc<dyn Fn(&RevokedGrant) + Send + Sync>;
const MAX_DCR_CLIENTS: usize = 200;
const DCR_BODY_LIMIT: usize = 8 * 1024;
const DCR_MAX_REDIRECTS: usize = 5;
const DCR_UNUSED_TTL_MS: i64 = 3_600_000;
const USED_CODE_RETENTION_MS: i64 = 10 * 60_000;
// Opaque to the server and only echoed back; Gemini sends about 2,400 characters.
const MAX_STATE_LEN: usize = 8192;
const SUBJECT: &str = "owner";
const ACCESS_PREFIX: &str = "cm_at_";
const REFRESH_PREFIX: &str = "cm_rt_";
const TOKEN_LEN: usize = 6 + 43;

enum PStatus {
    Waiting,
    Approved(String),
    Denied(String),
}

struct Pending {
    view: PendingView,
    decision_hash: String,
    binding: BrowserBinding,
    code_challenge: String,
    state: Option<String>,
    deadline: i64,
    status: PStatus,
}

struct CodeEntry {
    client_id: String,
    redirect_uri: String,
    challenge: String,
    resource: String,
    expires_ms: i64,
    seed: GrantSeed,
}

#[derive(Default)]
struct State {
    pending: HashMap<String, Pending>,
    codes: HashMap<String, CodeEntry>,
    used: HashMap<String, (String, String, i64)>,
}

struct Resolved {
    name: String,
    redirect_uris: Vec<String>,
    identity: ClientIdentity,
}

/// Single-owner OAuth 2.1 authorization server plus access-token verifier.
///
/// Pure library: the HTTP layer maps requests to these calls. Authorization codes and pending
/// consents are held in memory only (see [`Store`]).
pub struct OAuthServer {
    cfg: IssuerConfig,
    store: Store,
    clock: Arc<dyn Clock>,
    resolver: Arc<dyn ClientResolver>,
    state: Mutex<State>,
    dcr_limit: RateLimiter,
    token_limit: RateLimiter,
    token_remote_limit: RateLimiter,
    authz_limit: RateLimiter,
    authz_remote_limit: RateLimiter,
    authz_global_limit: RateLimiter,
    revoked_hook: Mutex<Option<RevocationHook>>,
}

fn page(error: &str, description: &str) -> AuthorizeError {
    AuthorizeError::Page {
        error: error.to_owned(),
        description: description.to_owned(),
    }
}

fn token_err(status: u16, error: &str, description: &str) -> TokenResult {
    TokenResult::Err {
        status,
        body: json!({ "error": error, "error_description": description }),
    }
}

fn add_query(base: &str, params: &[(&str, &str)]) -> String {
    let Ok(mut u) = Url::parse(base) else {
        return base.to_owned();
    };
    let mut q = u.query().map(str::to_owned).unwrap_or_default();
    for (k, v) in params {
        if !q.is_empty() {
            q.push('&');
        }
        q.push_str(k);
        q.push('=');
        q.push_str(&enc(v));
    }
    u.set_query(Some(&q));
    u.into()
}

fn new_token(prefix: &str) -> Result<String, OAuthError> {
    Ok(format!("{prefix}{}", b64url(&rand_bytes::<32>()?)))
}

fn token_shape_ok(t: &str, prefix: &str) -> bool {
    t.len() == TOKEN_LEN
        && t.starts_with(prefix)
        && t.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn form_get<'a>(form: &'a [(String, String)], key: &str) -> Result<Option<&'a str>, ()> {
    let mut it = form.iter().filter(|(k, _)| k == key);
    let first = it.next().map(|(_, v)| v.as_str());
    if it.next().is_some() {
        Err(())
    } else {
        Ok(first)
    }
}

fn dedupe_scopes(scope: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for s in scope.split_ascii_whitespace() {
        if !out.iter().any(|x| x == s) {
            out.push(s.to_owned());
        }
    }
    out
}

impl OAuthServer {
    /// Validates the configuration and binds the store to the issuer. A store created for a
    /// different issuer string is flagged ([`Store::issuer_changed`]) and its tokens never verify.
    pub fn new(
        cfg: IssuerConfig,
        store: Store,
        clock: Arc<dyn Clock>,
        resolver: Arc<dyn ClientResolver>,
    ) -> Result<Self, ConfigError> {
        cfg.validate()?;
        store.bind_issuer(&cfg.issuer)?;
        Ok(Self {
            dcr_limit: RateLimiter::new(cfg.dcr_rate_per_hour, 3_600_000),
            token_limit: RateLimiter::new(cfg.token_rate_per_minute, 60_000),
            token_remote_limit: RateLimiter::new(cfg.token_rate_per_minute, 60_000),
            authz_limit: RateLimiter::new(cfg.authorize_rate_per_minute, 60_000),
            authz_remote_limit: RateLimiter::new(cfg.authorize_rate_per_minute, 60_000),
            authz_global_limit: RateLimiter::new(cfg.authorize_global_per_minute, 60_000),
            revoked_hook: Mutex::new(None),
            cfg,
            store,
            clock,
            resolver,
            state: Mutex::new(State::default()),
        })
    }

    /// The configuration in force.
    pub fn config(&self) -> &IssuerConfig {
        &self.cfg
    }

    /// The backing store.
    pub fn store(&self) -> &Store {
        &self.store
    }

    fn st(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    // ---- discovery ------------------------------------------------------------------------

    /// RFC 9728 protected resource metadata.
    pub fn protected_resource_metadata(&self) -> Value {
        json!({
            "resource": self.cfg.resource,
            "authorization_servers": [self.cfg.issuer],
            "scopes_supported": self.cfg.scopes_supported,
            "bearer_methods_supported": ["header"],
            "resource_name": "CodeMCP",
        })
    }

    /// RFC 8414 authorization server metadata.
    pub fn authorization_server_metadata(&self) -> Value {
        let mut m = Map::new();
        let mut put = |k: &str, v: Value| {
            m.insert(k.to_owned(), v);
        };
        put("issuer", json!(self.cfg.issuer));
        put(
            "authorization_endpoint",
            json!(self.cfg.endpoint("authorize")),
        );
        put("token_endpoint", json!(self.cfg.endpoint("token")));
        if self.cfg.enable_dcr {
            put(
                "registration_endpoint",
                json!(self.cfg.endpoint("register")),
            );
        }
        put("revocation_endpoint", json!(self.cfg.endpoint("revoke")));
        put("scopes_supported", json!(self.cfg.scopes_supported));
        put("response_types_supported", json!(["code"]));
        put(
            "grant_types_supported",
            json!(["authorization_code", "refresh_token"]),
        );
        put(
            "token_endpoint_auth_methods_supported",
            json!(["none", "client_secret_basic", "client_secret_post"]),
        );
        put(
            "revocation_endpoint_auth_methods_supported",
            json!(["none"]),
        );
        put("code_challenge_methods_supported", json!(["S256"]));
        put(
            "authorization_response_iss_parameter_supported",
            json!(true),
        );
        if self.cfg.enable_cimd {
            put("client_id_metadata_document_supported", json!(true));
        }
        Value::Object(m)
    }

    /// Path-aware protected resource metadata URL.
    pub fn prm_url(&self) -> String {
        self.cfg.prm_url()
    }

    /// Paths for the protected resource metadata route.
    pub fn prm_paths(&self) -> Vec<String> {
        self.cfg.prm_paths()
    }

    /// Paths for the authorization server metadata route.
    pub fn as_metadata_paths(&self) -> Vec<String> {
        self.cfg.as_metadata_paths()
    }

    /// `WWW-Authenticate` value for a 401.
    pub fn www_authenticate_unauthorized(&self, error: Option<&str>) -> String {
        let prm = self.prm_url();
        match error {
            Some(e) => {
                let e: String = e
                    .chars()
                    .filter(|c| c.is_ascii_alphanumeric() || *c == '_')
                    .collect();
                format!("Bearer error=\"{e}\", resource_metadata=\"{prm}\"")
            }
            None => format!("Bearer resource_metadata=\"{prm}\""),
        }
    }

    /// `WWW-Authenticate` value for a 403 `insufficient_scope`.
    pub fn www_authenticate_insufficient_scope(&self, scopes: &[&str]) -> String {
        let s: String = scopes
            .join(" ")
            .chars()
            .filter(|c| *c != '"' && *c != '\\')
            .collect();
        format!(
            "Bearer error=\"insufficient_scope\", scope=\"{s}\", resource_metadata=\"{}\"",
            self.prm_url()
        )
    }

    // ---- registration ---------------------------------------------------------------------

    /// RFC 7591 dynamic client registration for public clients, strictly bounded.
    pub async fn register_client(&self, doc: Value, remote: &str) -> Result<Value, OAuthError> {
        if !self.cfg.enable_dcr {
            return Err(OAuthError::Disabled);
        }
        let now = self.clock.now_ms();
        if !self.dcr_limit.allow(&remote_key(remote), now) {
            return Err(OAuthError::RateLimited);
        }
        let meta_err = |m: &str| OAuthError::InvalidClientMetadata(m.to_owned());
        if serde_json::to_vec(&doc).map_or(usize::MAX, |b| b.len()) > DCR_BODY_LIMIT {
            return Err(meta_err("request body too large"));
        }
        let obj = doc
            .as_object()
            .ok_or_else(|| meta_err("body must be a JSON object"))?;
        let uris = obj
            .get("redirect_uris")
            .and_then(Value::as_array)
            .filter(|a| !a.is_empty() && a.len() <= DCR_MAX_REDIRECTS)
            .ok_or_else(|| {
                OAuthError::InvalidRedirectUri("redirect_uris needs 1 to 5 entries".into())
            })?;
        let mut redirect_uris: Vec<String> = Vec::new();
        for u in uris {
            let s = u.as_str().ok_or_else(|| {
                OAuthError::InvalidRedirectUri("redirect_uris must be strings".into())
            })?;
            validate_redirect_uri(s).map_err(|e| OAuthError::InvalidRedirectUri(e.to_owned()))?;
            if !redirect_uris.iter().any(|r| r == s) {
                redirect_uris.push(s.to_owned());
            }
        }
        // RFC 7591 §3.2.1: the server may answer with the values it actually supports. Every client is issued a
        // public client (PKCE, no secret), whatever authentication method it asked for.
        match obj.get("token_endpoint_auth_method") {
            None | Some(Value::Null | Value::String(_)) => {}
            _ => return Err(meta_err("token_endpoint_auth_method must be a string")),
        }
        let grant_types = match obj.get("grant_types") {
            None | Some(Value::Null) => Vec::new(),
            Some(Value::Array(a)) if a.len() <= 20 => {
                let mut g: Vec<String> = Vec::new();
                for v in a {
                    if let Some(s @ ("authorization_code" | "refresh_token")) = v.as_str()
                        && !g.iter().any(|x| x == s)
                    {
                        g.push(s.to_owned());
                    }
                }
                g
            }
            _ => return Err(meta_err("grant_types must be an array")),
        };
        let grant_types = if grant_types.is_empty() {
            vec!["authorization_code".to_owned(), "refresh_token".to_owned()]
        } else {
            grant_types
        };
        let raw_name = match obj.get("client_name") {
            None | Some(Value::Null) => String::new(),
            Some(Value::String(s)) if s.len() <= 1000 => s.clone(),
            _ => return Err(meta_err("client_name is invalid")),
        };
        let mut name = sanitize_display(&raw_name, 100);
        if name.is_empty() {
            name = "Unnamed client".to_owned();
        }
        let scope = match obj.get("scope") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) if s.len() <= 1024 => {
                let list: Vec<String> = dedupe_scopes(s)
                    .into_iter()
                    .filter(|x| self.cfg.scopes_supported.contains(x))
                    .collect();
                (!list.is_empty()).then(|| list.join(" "))
            }
            _ => return Err(meta_err("scope is invalid")),
        };
        let client_id = format!("cm_dcr_{}", hex(&rand_bytes::<16>()?));
        let row = ClientRow {
            client_id: client_id.clone(),
            name: name.clone(),
            redirect_uris: redirect_uris.clone(),
            scope: scope.clone(),
        };
        if !self
            .store
            .insert_client(&row, now, now + DCR_UNUSED_TTL_MS, MAX_DCR_CLIENTS)?
        {
            return Err(OAuthError::Capacity);
        }
        let mut out = json!({
            "client_id": client_id,
            "client_id_issued_at": now / 1000,
            "client_name": name,
            "redirect_uris": redirect_uris,
            "grant_types": grant_types,
            "response_types": ["code"],
            "token_endpoint_auth_method": "none",
        });
        if let (Some(s), Some(o)) = (scope, out.as_object_mut()) {
            o.insert("scope".to_owned(), json!(s));
        }
        Ok(out)
    }

    // ---- authorization ----------------------------------------------------------------------

    async fn resolve_client(&self, client_id: &str, now: i64) -> Result<Resolved, AuthorizeError> {
        let bad = || page("invalid_client", "unknown or unusable client");
        if client_id.starts_with("https://") || client_id.starts_with("http://") {
            if !self.cfg.enable_cimd {
                return Err(bad());
            }
            let url =
                validate_cimd_id(client_id, self.cfg.allow_loopback_http).map_err(|_| bad())?;
            let meta = self
                .resolver
                .resolve_cimd(client_id)
                .await
                .map_err(|_| bad())?;
            if meta.client_id != client_id
                || meta.token_endpoint_auth_method != "none"
                || meta.redirect_uris.is_empty()
                || meta.redirect_uris.len() > MAX_REDIRECT_URIS
                || meta
                    .redirect_uris
                    .iter()
                    .any(|u| validate_redirect_uri(u).is_err())
            {
                return Err(bad());
            }
            let host = url.host_str().unwrap_or_default().to_owned();
            let mut name = sanitize_display(&meta.name, 100);
            if name.is_empty() {
                name = sanitize_display(&host, 100);
            }
            return Ok(Resolved {
                name,
                redirect_uris: meta.redirect_uris,
                identity: ClientIdentity::CimdVerifiedDocument { host },
            });
        }
        if let Some(row) = self.store.get_static_client(client_id).map_err(|_| bad())? {
            return Ok(Resolved {
                name: sanitize_display(&row.name, 100),
                redirect_uris: row.redirect_uris,
                identity: ClientIdentity::Known(sanitize_display(&row.name, 100)),
            });
        }
        // A deleted owner-created client never degrades into a public or dynamic one.
        if client_id.starts_with(crate::store::STATIC_CLIENT_PREFIX) {
            return Err(bad());
        }
        let row = self
            .store
            .get_client(client_id, now)
            .map_err(|_| bad())?
            .ok_or_else(bad)?;
        Ok(Resolved {
            name: sanitize_display(&row.name, 100),
            redirect_uris: row.redirect_uris,
            identity: ClientIdentity::DynamicUnverified,
        })
    }

    /// Validates an authorization request and parks it as a pending consent.
    ///
    /// Errors raised before the redirect URI is validated are [`AuthorizeError::Page`]; later
    /// ones are [`AuthorizeError::Redirect`] to the validated URI with `state` and `iss`.
    pub async fn begin_authorization(
        &self,
        req: AuthorizeParams,
        binding: BrowserBinding,
    ) -> Result<PendingConsent, AuthorizeError> {
        let now = self.clock.now_ms();
        let client_id = req
            .client_id
            .as_deref()
            .filter(|c| !c.is_empty() && c.len() <= 2048)
            .ok_or_else(|| page("invalid_request", "client_id is required"))?;
        let rkey = remote_key(req.remote.as_deref().unwrap_or(""));
        let ckey = format!("{rkey}|{}", client_id.chars().take(256).collect::<String>());
        if !self.authz_remote_limit.allow(&rkey, now) || !self.authz_limit.allow(&ckey, now) {
            return Err(page(
                "temporarily_unavailable",
                "too many authorization requests",
            ));
        }
        let client = self.resolve_client(client_id, now).await?;
        let redirect_uri = req
            .redirect_uri
            .as_deref()
            .ok_or_else(|| page("invalid_request", "redirect_uri is required"))?;
        let parsed = validate_redirect_uri(redirect_uri)
            .map_err(|e| page("invalid_request", e))
            .and_then(|u| {
                redirect_matches(&client.redirect_uris, redirect_uri)
                    .then_some(u)
                    .ok_or_else(|| {
                        page(
                            "invalid_request",
                            "redirect_uri is not registered for this client",
                        )
                    })
            })?;
        // From here on the redirect URI is trusted; failures go back to it.
        let state_ok = req
            .state
            .as_deref()
            .is_none_or(|s| s.chars().count() <= MAX_STATE_LEN && !s.chars().any(char::is_control));
        let state = if state_ok { req.state.clone() } else { None };
        let fail = |error: &str, desc: &str| {
            let mut p = vec![("error", error), ("error_description", desc)];
            if let Some(s) = &state {
                p.push(("state", s));
            }
            p.push(("iss", &self.cfg.issuer));
            AuthorizeError::Redirect {
                error: error.to_owned(),
                url: add_query(redirect_uri, &p),
            }
        };
        if !state_ok {
            return Err(fail("invalid_request", "invalid state"));
        }
        if req.response_type.as_deref() != Some("code") {
            return Err(fail(
                "unsupported_response_type",
                "only response_type=code is supported",
            ));
        }
        let challenge = req.code_challenge.clone().filter(|c| valid_pkce_string(c));
        let Some(challenge) = challenge else {
            return Err(fail(
                "invalid_request",
                "a valid code_challenge is required",
            ));
        };
        if req.code_challenge_method.as_deref() != Some("S256") {
            return Err(fail(
                "invalid_request",
                "code_challenge_method must be S256",
            ));
        }
        let requested = match req.scope.as_deref() {
            None => vec!["read".to_owned()],
            Some(s) => dedupe_scopes(s),
        };
        if requested.is_empty()
            || requested
                .iter()
                .any(|s| !self.cfg.scopes_supported.contains(s))
        {
            return Err(fail("invalid_scope", "unknown or empty scope"));
        }
        if req
            .resource
            .as_deref()
            .is_some_and(|r| r != self.cfg.resource)
        {
            return Err(fail("invalid_target", "unknown resource"));
        }
        let id = hex(&rand_bytes::<16>().map_err(|_| fail("server_error", "internal error"))?);
        let decision_token =
            b64url(&rand_bytes::<32>().map_err(|_| fail("server_error", "internal error"))?);
        let expires_ms = now + self.cfg.consent_ttl_ms;
        let view = PendingView {
            id: id.clone(),
            code: consent_code(&id),
            client_display: client.name,
            client_id: client_id.to_owned(),
            identity: client.identity,
            redirect_uri: redirect_uri.to_owned(),
            redirect_host: parsed.host_str().unwrap_or_default().to_owned(),
            redirect_loopback: is_loopback_redirect(&parsed),
            // The owner picks from everything this server offers; what the client asked for is only the preselection.
            scopes_allowed: self.cfg.scopes_supported.clone(),
            scopes_requested: requested,
            resource: self.cfg.resource.clone(),
            resource_omitted: req.resource.is_none(),
            issuer: self.cfg.issuer.clone(),
            request_origin: req
                .request_origin
                .as_deref()
                .map(|o| sanitize_display(o, 200)),
            created_ms: now,
            expires_ms,
        };
        let mut st = self.st();
        st.pending.retain(|_, p| now < p.deadline);
        let waiting = st
            .pending
            .values()
            .filter(|p| matches!(p.status, PStatus::Waiting))
            .count();
        if waiting >= MAX_PENDING {
            drop(st);
            return Err(fail(
                "temporarily_unavailable",
                "too many pending authorizations",
            ));
        }
        if st
            .pending
            .values()
            .any(|p| matches!(p.status, PStatus::Waiting) && p.view.client_id == client_id)
        {
            drop(st);
            return Err(fail(
                "temporarily_unavailable",
                "an authorization for this client is already waiting for the owner",
            ));
        }
        if !self.authz_global_limit.allow("", now) {
            drop(st);
            return Err(fail(
                "temporarily_unavailable",
                "too many authorization requests; try again in a minute",
            ));
        }
        st.pending.insert(
            id.clone(),
            Pending {
                view,
                decision_hash: sha256_hex(&decision_token),
                binding,
                code_challenge: challenge,
                state,
                deadline: expires_ms,
                status: PStatus::Waiting,
            },
        );
        Ok(PendingConsent {
            id,
            decision_token,
            expires_ms,
        })
    }

    /// Pending consents awaiting the owner, oldest first.
    pub fn pending(&self) -> Vec<PendingView> {
        let now = self.clock.now_ms();
        let st = self.st();
        let mut v: Vec<PendingView> = st
            .pending
            .values()
            .filter(|p| matches!(p.status, PStatus::Waiting) && now < p.deadline)
            .map(|p| p.view.clone())
            .collect();
        v.sort_by(|a, b| {
            a.created_ms
                .cmp(&b.created_ms)
                .then_with(|| a.id.cmp(&b.id))
        });
        v
    }

    /// Owner decision. Requires the decision token handed out by `begin_authorization`.
    pub fn decide(&self, id: &str, decision_token: &str, d: Decision) -> Result<(), OAuthError> {
        let now = self.clock.now_ms();
        let mut st = self.st();
        let p = st.pending.get_mut(id).ok_or(OAuthError::NotFound)?;
        if !ct_eq(&p.decision_hash, &sha256_hex(decision_token)) {
            return Err(OAuthError::Unauthorized);
        }
        if !matches!(p.status, PStatus::Waiting) {
            return Err(OAuthError::AlreadyDecided);
        }
        if now >= p.deadline {
            return Err(OAuthError::Expired);
        }
        let iss = self.cfg.issuer.clone();
        let with_state = |base: &str, extra: &[(&str, &str)], state: &Option<String>| {
            let mut params: Vec<(&str, &str)> = extra.to_vec();
            if let Some(s) = state {
                params.push(("state", s));
            }
            params.push(("iss", &iss));
            add_query(base, &params)
        };
        if !d.approve {
            let url = with_state(
                &p.view.redirect_uri,
                &[
                    ("error", "access_denied"),
                    ("error_description", "the owner denied the request"),
                ],
                &p.state,
            );
            p.status = PStatus::Denied(url);
            return Ok(());
        }
        // The client may have been deleted while the owner was deciding; delete purges under the same lock.
        if p.view
            .client_id
            .starts_with(crate::store::STATIC_CLIENT_PREFIX)
            && !matches!(self.store.get_static_client(&p.view.client_id), Ok(Some(_)))
        {
            st.pending.remove(id);
            return Err(OAuthError::NotFound);
        }
        let p = st.pending.get_mut(id).ok_or(OAuthError::NotFound)?;
        let mut granted: Vec<String> = Vec::new();
        for s in &d.scopes_granted {
            if !p.view.scopes_allowed.contains(s) {
                return Err(OAuthError::InvalidScope);
            }
            if !granted.contains(s) {
                granted.push(s.clone());
            }
        }
        if granted.is_empty() {
            return Err(OAuthError::InvalidScope);
        }
        let code = new_token("cm_ac_")?;
        let code_exp = now + self.cfg.authorization_code_ttl_ms;
        let url = with_state(&p.view.redirect_uri, &[("code", &code)], &p.state);
        let entry = CodeEntry {
            client_id: p.view.client_id.clone(),
            redirect_uri: p.view.redirect_uri.clone(),
            challenge: p.code_challenge.clone(),
            resource: p.view.resource.clone(),
            expires_ms: code_exp,
            seed: GrantSeed {
                id: hex(&rand_bytes::<16>()?),
                client_id: p.view.client_id.clone(),
                client_display: p.view.client_display.clone(),
                identity: p.view.identity.clone(),
                subject: SUBJECT.to_owned(),
                scopes: granted,
                resource: p.view.resource.clone(),
                issuer: iss.clone(),
                workspace: d.workspace,
            },
        };
        p.status = PStatus::Approved(url);
        p.deadline = code_exp;
        st.codes.insert(sha256_hex(&code), entry);
        Ok(())
    }

    /// Lets the browser that started the flow fetch its final redirect, exactly once.
    pub fn poll_browser(&self, id: &str, binding_secret: &str) -> BrowserPoll {
        let now = self.clock.now_ms();
        let mut st = self.st();
        let Some(p) = st.pending.get(id) else {
            return BrowserPoll::Unknown;
        };
        if !p.binding.matches(binding_secret) {
            return BrowserPoll::Unknown;
        }
        let expired_url = |p: &Pending| {
            let mut params = vec![
                ("error", "access_denied"),
                ("error_description", "the request expired"),
            ];
            if let Some(s) = &p.state {
                params.push(("state", s));
            }
            params.push(("iss", &self.cfg.issuer));
            add_query(&p.view.redirect_uri, &params)
        };
        if now >= p.deadline {
            let url = expired_url(p);
            st.pending.remove(id);
            return BrowserPoll::Expired(url);
        }
        match &p.status {
            PStatus::Waiting => BrowserPoll::Waiting,
            PStatus::Approved(url) => {
                let url = url.clone();
                st.pending.remove(id);
                BrowserPoll::Redirect(url)
            }
            PStatus::Denied(url) => {
                let url = url.clone();
                st.pending.remove(id);
                BrowserPoll::Denied(url)
            }
        }
    }

    // ---- token endpoint -------------------------------------------------------------------

    /// Token endpoint without remote-address rate limiting (all callers share one bucket per
    /// client). Prefer [`token_with_remote`](Self::token_with_remote).
    pub fn token(&self, form: &[(String, String)]) -> TokenResult {
        self.token_with_remote(form, "")
    }

    /// Token endpoint for `authorization_code` and `refresh_token` grants.
    pub fn token_with_remote(&self, form: &[(String, String)], remote: &str) -> TokenResult {
        let now = self.clock.now_ms();
        let bad = |d: &str| token_err(400, "invalid_request", d);
        let get = |k: &str| form_get(form, k);
        let Ok(grant_type) = get("grant_type") else {
            return bad("repeated parameter");
        };
        let Ok(client_id) = get("client_id") else {
            return bad("repeated parameter");
        };
        let Some(client_id) = client_id.filter(|c| !c.is_empty() && c.len() <= 2048) else {
            return bad("client_id is required");
        };
        // The remote address limit comes first (it cannot be dodged with fresh client ids), then the client's own.
        let rkey = remote_key(remote);
        let key = format!(
            "{}|{}",
            rkey,
            client_id.chars().take(256).collect::<String>()
        );
        if (!self.token_remote_limit.allow(&rkey, now) || !self.token_limit.allow(&key, now))
            && !self.holds_live_refresh(form, client_id, now)
        {
            return token_err(429, "slow_down", "too many requests");
        }
        // An owner-created client must prove its secret on every grant; every other client is public.
        match self.store.get_static_client(client_id) {
            Ok(None) if client_id.starts_with(crate::store::STATIC_CLIENT_PREFIX) => {
                return token_err(401, "invalid_client", "client authentication failed");
            }
            Ok(None) => {}
            Ok(Some(row)) => {
                let Ok(secret) = get("client_secret") else {
                    return bad("repeated parameter");
                };
                if !secret.is_some_and(|s| ct_eq(&row.secret_hash, &sha256_hex(s))) {
                    return token_err(401, "invalid_client", "client authentication failed");
                }
            }
            Err(_) => return token_err(500, "server_error", "internal error"),
        }
        match grant_type {
            Some("authorization_code") => self.grant_code(form, client_id, now),
            Some("refresh_token") => self.grant_refresh(form, client_id, now),
            Some(_) => token_err(400, "unsupported_grant_type", "unsupported grant_type"),
            None => bad("grant_type is required"),
        }
    }

    /// Whether this is a refresh by a client that holds a live refresh token. Such a request passes a used-up
    /// limit: behind one proxy every caller shares the address, and a flood must not lock a real client out.
    fn holds_live_refresh(&self, form: &[(String, String)], client_id: &str, now: i64) -> bool {
        let (Ok(Some("refresh_token")), Ok(Some(token))) = (
            form_get(form, "grant_type"),
            form_get(form, "refresh_token"),
        ) else {
            return false;
        };
        if !token_shape_ok(token, REFRESH_PREFIX) {
            return false;
        }
        let Ok(Some(row)) = self.store.lookup_token(&sha256_hex(token), now) else {
            return false;
        };
        let g = &row.grant;
        row.kind == "refresh"
            && !row.revoked
            && row.expires_ms > now
            && g.revoked_ms.is_none()
            && g.expires_ms > now
            && g.client_id == client_id
            && g.issuer == self.cfg.issuer
            && g.resource == self.cfg.resource
    }

    fn token_body(&self, access: &str, refresh: &str, scopes: &[String]) -> TokenResult {
        TokenResult::Ok(json!({
            "access_token": access,
            "token_type": "Bearer",
            "expires_in": self.cfg.access_token_ttl_ms / 1000,
            "refresh_token": refresh,
            "scope": scopes.join(" "),
        }))
    }

    fn fresh_pair(&self, now: i64) -> Result<(String, String, NewTokens), OAuthError> {
        let access = new_token(ACCESS_PREFIX)?;
        let refresh = new_token(REFRESH_PREFIX)?;
        let t = NewTokens {
            access_hash: sha256_hex(&access),
            refresh_hash: sha256_hex(&refresh),
            access_exp: now + self.cfg.access_token_ttl_ms,
            refresh_exp: now + self.cfg.refresh_token_ttl_ms,
        };
        Ok((access, refresh, t))
    }

    fn grant_code(&self, form: &[(String, String)], client_id: &str, now: i64) -> TokenResult {
        let invalid_grant = || token_err(400, "invalid_grant", "the authorization code is invalid");
        let bad = |d: &str| token_err(400, "invalid_request", d);
        let (Ok(code), Ok(verifier), Ok(redirect_uri), Ok(resource)) = (
            form_get(form, "code"),
            form_get(form, "code_verifier"),
            form_get(form, "redirect_uri"),
            form_get(form, "resource"),
        ) else {
            return bad("repeated parameter");
        };
        let (Some(code), Some(verifier), Some(redirect_uri)) = (code, verifier, redirect_uri)
        else {
            return bad("code, code_verifier and redirect_uri are required");
        };
        if !valid_pkce_string(verifier) {
            return token_err(400, "invalid_grant", "invalid code_verifier");
        }
        if !token_shape_ok_code(code) {
            return invalid_grant();
        }
        let hash = sha256_hex(code);
        // The codes lock is held through minting: redemption is atomic, and a concurrent second
        // redemption sees the tombstone and revokes the grant (code reuse).
        let mut st = self.st();
        st.used.retain(|_, (_, _, until)| *until > now);
        if let Some((grant_id, grant_client, _)) = st.used.get(&hash) {
            let (gid, gclient) = (grant_id.clone(), grant_client.clone());
            // A revocation that could not be recorded is in force too.
            let revoked = self.store.revoke_grant(&gid, now).unwrap_or(true);
            drop(st);
            if revoked {
                self.notify_revoked((gid, gclient, self.cfg.issuer.clone()));
            }
            return invalid_grant();
        }
        let Some(entry) = st.codes.remove(&hash) else {
            return invalid_grant();
        };
        st.used.insert(
            hash,
            (
                entry.seed.id.clone(),
                entry.client_id.clone(),
                entry.expires_ms + USED_CODE_RETENTION_MS,
            ),
        );
        if entry.expires_ms <= now
            || entry.client_id != client_id
            || entry.redirect_uri != redirect_uri
            || !ct_eq(&entry.challenge, &pkce_challenge(verifier))
        {
            return invalid_grant();
        }
        if resource.is_some_and(|r| r != entry.resource) {
            return token_err(400, "invalid_target", "unknown resource");
        }
        let Ok((access, refresh, tokens)) = self.fresh_pair(now) else {
            return token_err(500, "server_error", "internal error");
        };
        match self.store.mint_initial(&entry.seed, &tokens, now) {
            Ok(true) => {}
            Ok(false) => return invalid_grant(),
            Err(_) => return token_err(500, "server_error", "internal error"),
        }
        self.token_body(&access, &refresh, &entry.seed.scopes)
    }

    fn grant_refresh(&self, form: &[(String, String)], client_id: &str, now: i64) -> TokenResult {
        let bad = |d: &str| token_err(400, "invalid_request", d);
        let (Ok(rt), Ok(scope), Ok(resource)) = (
            form_get(form, "refresh_token"),
            form_get(form, "scope"),
            form_get(form, "resource"),
        ) else {
            return bad("repeated parameter");
        };
        let Some(rt) = rt else {
            return bad("refresh_token is required");
        };
        if !token_shape_ok(rt, REFRESH_PREFIX) {
            return token_err(400, "invalid_grant", "the refresh token is invalid");
        }
        let requested = scope.map(dedupe_scopes);
        let Ok((access, refresh, tokens)) = self.fresh_pair(now) else {
            return token_err(500, "server_error", "internal error");
        };
        let req = RotateReq {
            presented_hash: &sha256_hex(rt),
            client_id,
            issuer: &self.cfg.issuer,
            resource: &self.cfg.resource,
            requested_resource: resource,
            requested_scopes: requested.as_deref(),
            offered: &self.cfg.scopes_supported,
            new: &tokens,
            now,
        };
        match self.store.rotate(&req) {
            Ok(RotateOutcome::Ok(scopes)) => self.token_body(&access, &refresh, &scopes),
            Ok(RotateOutcome::InvalidGrant) => {
                token_err(400, "invalid_grant", "the refresh token is invalid")
            }
            Ok(RotateOutcome::Replayed(row)) => {
                self.notify_revoked(row);
                token_err(400, "invalid_grant", "the refresh token is invalid")
            }
            Ok(RotateOutcome::InvalidTarget) => {
                token_err(400, "invalid_target", "unknown resource")
            }
            Ok(RotateOutcome::InvalidScope) => {
                token_err(400, "invalid_scope", "scope exceeds the grant")
            }
            Err(_) => token_err(500, "server_error", "internal error"),
        }
    }

    /// RFC 7009 revocation. Unknown tokens are not an error. Returns the grant that was revoked (a refresh token
    /// revokes its whole grant), so the caller can fence what it controlled.
    pub fn revoke(&self, form: &[(String, String)]) -> Result<Option<RevokedGrant>, OAuthError> {
        let now = self.clock.now_ms();
        let invalid = || OAuthError::InvalidRequest("token is required".to_owned());
        let token = form_get(form, "token")
            .ok()
            .flatten()
            .filter(|t| !t.is_empty() && t.len() <= 256)
            .ok_or_else(invalid)?;
        let client = form_get(form, "client_id").map_err(|()| invalid())?;
        let revoked = self.store.revoke_token(&sha256_hex(token), client, now)?;
        Ok(self
            .revoked_grants(revoked.into_iter().collect())
            .into_iter()
            .next())
    }

    // ---- owner-created clients --------------------------------------------------------------

    /// Creates a client the owner pastes into a connector that cannot register itself. The secret is returned once;
    /// only its hash is stored.
    pub fn create_static_client(
        &self,
        name: &str,
        redirect_uris: &[String],
    ) -> Result<NewStaticClient, OAuthError> {
        let invalid = |m: &str| OAuthError::InvalidRequest(m.to_owned());
        let mut name = sanitize_display(name, 100);
        if name.is_empty() {
            "Unnamed client".clone_into(&mut name);
        }
        if redirect_uris.is_empty() || redirect_uris.len() > MAX_REDIRECT_URIS {
            return Err(invalid("redirect_uris needs 1 to 10 entries"));
        }
        let mut uris: Vec<String> = Vec::new();
        for u in redirect_uris {
            validate_redirect_uri(u).map_err(|e| OAuthError::InvalidRedirectUri(e.to_owned()))?;
            if !uris.contains(u) {
                uris.push(u.clone());
            }
        }
        let secret = b64url(&rand_bytes::<32>()?);
        let row = StaticClientRow {
            client_id: format!(
                "{}{}",
                crate::store::STATIC_CLIENT_PREFIX,
                hex(&rand_bytes::<16>()?)
            ),
            name,
            redirect_uris: uris,
            secret_hash: sha256_hex(&secret),
            created_ms: self.clock.now_ms(),
        };
        if !self.store.insert_static_client(&row)? {
            return Err(OAuthError::Capacity);
        }
        Ok(NewStaticClient {
            client: static_view(row),
            client_secret: secret,
        })
    }

    /// Owner-created clients, oldest first (no secrets).
    pub fn list_static_clients(&self) -> Vec<StaticClientView> {
        self.store
            .list_static_clients()
            .unwrap_or_default()
            .into_iter()
            .map(static_view)
            .collect()
    }

    /// Deletes an owner-created client, revokes its grants and drops its unredeemed codes. `None` when unknown.
    ///
    /// # Errors
    ///
    /// When the store could not record it. The client is refused all the same until the process ends.
    pub fn delete_static_client(
        &self,
        client_id: &str,
    ) -> Result<Option<Vec<RevokedGrant>>, StoreError> {
        // The state lock spans the delete and the purge: decide and code redemption (which also hold it) either
        // finish before the row disappears (and are revoked with it) or see it gone.
        let mut st = self.st();
        let rows = self
            .store
            .delete_static_client(client_id, self.clock.now_ms());
        st.codes.retain(|_, c| c.client_id != client_id);
        st.pending.retain(|_, p| p.view.client_id != client_id);
        drop(st);
        Ok(rows?.map(|r| self.revoked_grants(r)))
    }

    // ---- resource server --------------------------------------------------------------------

    /// Verifies a bearer token for this resource, optionally requiring a scope.
    pub fn verify_access_token(
        &self,
        bearer: &str,
        required_scope: Option<&str>,
    ) -> Result<VerifiedToken, VerifyError> {
        let now = self.clock.now_ms();
        if bearer.is_empty() {
            return Err(VerifyError::Missing);
        }
        if !token_shape_ok(bearer, ACCESS_PREFIX) {
            return Err(VerifyError::Invalid);
        }
        let row = self
            .store
            .lookup_token(&sha256_hex(bearer), now)
            .map_err(|_| VerifyError::Unavailable)?
            .ok_or(VerifyError::Invalid)?;
        if row.kind != "access" {
            return Err(VerifyError::Invalid);
        }
        let g = &row.grant;
        if row.revoked || g.revoked_ms.is_some() {
            return Err(VerifyError::Revoked);
        }
        if g.issuer != self.cfg.issuer || g.resource != self.cfg.resource {
            return Err(VerifyError::WrongAudience);
        }
        if row.expires_ms <= now || g.expires_ms <= now {
            return Err(VerifyError::Expired);
        }
        // A grant never keeps a scope the owner has stopped offering.
        let scopes: Vec<String> = row
            .scopes
            .iter()
            .filter(|s| self.cfg.scopes_supported.contains(s))
            .cloned()
            .collect();
        if scopes.is_empty() {
            return Err(VerifyError::Invalid);
        }
        if let Some(need) = required_scope
            && !scopes.iter().any(|s| s == need)
        {
            return Err(VerifyError::InsufficientScope {
                needed: need.to_owned(),
            });
        }
        let principal = self.principal_id(&g.client_id, &g.id);
        Ok(VerifiedToken {
            grant_id: g.id.clone(),
            client_id: g.client_id.clone(),
            subject: g.subject.clone(),
            scopes,
            resource: g.resource.clone(),
            expires_ms: row.expires_ms,
            workspace: g.workspace.clone(),
            principal,
        })
    }

    /// The principal id of a grant: `oauth:` + 16 hex of sha256(issuer|client_id|grant_id).
    pub fn principal_id(&self, client_id: &str, grant_id: &str) -> String {
        principal_for(&self.cfg.issuer, client_id, grant_id)
    }

    // ---- administration ---------------------------------------------------------------------

    /// Grants, newest first (no secrets).
    pub fn list_grants(&self, page: Page) -> Vec<GrantView> {
        self.store
            .list_grants(page.offset, page.limit.min(200), self.clock.now_ms())
            .unwrap_or_default()
    }

    /// Binds a live grant to another workspace after the owner approved the switch. Scopes, tokens and expiry do not
    /// change. False when the grant is unknown, revoked or expired.
    pub fn rebind_grant(&self, grant_id: &str, workspace: &crate::WorkspaceBinding) -> bool {
        self.store
            .rebind_grant(grant_id, workspace, self.clock.now_ms())
            .unwrap_or(false)
    }

    /// Revokes a grant and all its tokens immediately. False when unknown or already revoked.
    ///
    /// # Errors
    ///
    /// When the store could not record it. The tokens are refused all the same until the process ends.
    pub fn revoke_grant(&self, grant_id: &str) -> Result<bool, StoreError> {
        let revoked = self.store.revoke_grant(grant_id, self.clock.now_ms());
        // A code approved for a grant that was never redeemed must die with it.
        self.st().codes.retain(|_, c| c.seed.id != grant_id);
        revoked
    }

    /// Permanently removes an already revoked grant from history. Does not
    /// alter active grants or restore a revoked token's access.
    pub fn delete_revoked_grant(&self, grant_id: &str) -> bool {
        self.store.delete_revoked_grant(grant_id).unwrap_or(false)
    }

    /// Revokes every grant and drops all unredeemed codes; returns grants revoked.
    ///
    /// # Errors
    ///
    /// When the store could not record it. Every token is refused all the same until the process ends.
    pub fn revoke_all(&self) -> Result<usize, StoreError> {
        let revoked = self.store.revoke_all(self.clock.now_ms());
        self.st().codes.clear();
        Ok(revoked?.len())
    }

    /// After an issuer change (see [`Store::issuer_changed`]): revokes everything and adopts the
    /// configured issuer. Returns the grants revoked, so the caller can fence what they controlled.
    pub fn invalidate_all_for_issuer_change(&self) -> Vec<RevokedGrant> {
        let revoked = self
            .store
            .adopt_issuer(&self.cfg.issuer, self.clock.now_ms())
            .unwrap_or_default();
        self.st().codes.clear();
        self.revoked_grants(revoked)
    }

    fn revoked_grants(&self, rows: Vec<RevokedRow>) -> Vec<RevokedGrant> {
        rows.into_iter()
            .map(|(grant_id, client_id, issuer)| RevokedGrant {
                principal: principal_for(&issuer, &client_id, &grant_id),
                grant_id,
                client_id,
            })
            .collect()
    }

    /// Registers the function called when the server itself revokes a grant after detecting theft (a replayed
    /// authorization code or refresh token). Revocations the caller asked for are reported by their return values.
    pub fn on_grant_revoked(&self, hook: impl Fn(&RevokedGrant) + Send + Sync + 'static) {
        *self
            .revoked_hook
            .lock()
            .unwrap_or_else(PoisonError::into_inner) = Some(Arc::new(hook));
    }

    fn notify_revoked(&self, (grant_id, client_id, issuer): RevokedRow) {
        let hook = self
            .revoked_hook
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone();
        if let Some(hook) = hook {
            hook(&RevokedGrant {
                principal: principal_for(&issuer, &client_id, &grant_id),
                grant_id,
                client_id,
            });
        }
    }

    /// Drops expired in-memory state and (bounded) expired persistent rows.
    pub fn sweep(&self) {
        let now = self.clock.now_ms();
        {
            let mut st = self.st();
            st.pending.retain(|_, p| now < p.deadline);
            st.codes.retain(|_, c| c.expires_ms > now);
            st.used.retain(|_, (_, _, until)| *until > now);
        }
        self.dcr_limit.prune(now);
        self.token_limit.prune(now);
        self.authz_limit.prune(now);
        self.token_remote_limit.prune(now);
        self.authz_remote_limit.prune(now);
        self.authz_global_limit.prune(now);
        let _ = self.store.sweep(now);
    }
}

fn static_view(r: StaticClientRow) -> StaticClientView {
    StaticClientView {
        client_id: r.client_id,
        name: r.name,
        redirect_uris: r.redirect_uris,
        created_ms: r.created_ms,
    }
}

fn token_shape_ok_code(c: &str) -> bool {
    token_shape_ok(c, "cm_ac_")
}

/// `oauth:` + 16 hex of sha256(issuer|client_id|grant_id): the principal id of a grant issued under `issuer`.
fn principal_for(issuer: &str, client_id: &str, grant_id: &str) -> String {
    format!(
        "oauth:{}",
        &sha256_hex(&format!("{issuer}|{client_id}|{grant_id}"))[..16]
    )
}
