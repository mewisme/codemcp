//! The authentication policy: whether credentials are required, which credential types are accepted, what each way in
//! actually uses, and the previewed, atomic change between two policies (`auth.status`, `auth.preview`, `auth.apply`).
//!
//! Nothing is stored here. "Require authentication" is the loopback no-auth switch (runtime only), OAuth is the OAuth
//! origin's `enabled` setting and Bearer is a field of the token file, so upgrading keeps exactly what already worked.
//! A Named Tunnel accepts a managed token only when that token names the `named` connection.

use crate::http::{LOCAL_NONE_PRINCIPAL, LOCAL_PRINCIPAL};
use crate::hub::Hub;
use crate::tokens::{Connection, PRINCIPAL_PREFIX, QUICK_PRINCIPAL};
use codemcp_protocol::{ErrorCode, ProtocolError};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::atomic::Ordering;

/// Start of every OAuth principal.
pub(crate) const OAUTH_PREFIX: &str = "oauth:";

const METHOD_REQUIRED: &str =
    "keep at least one of OAuth and Bearer tokens while authentication is required";

/// What the owner asks for.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Policy {
    require_auth: bool,
    oauth: bool,
    bearer: bool,
}

/// What exists right now, independently of the policy.
struct Facts {
    local_running: bool,
    /// The Named Tunnel's hostname and `authMode`.
    named: Option<(String, String)>,
    quick: bool,
    openai: bool,
    oauth_enabled: bool,
    /// The host the OAuth origin serves to tunnels, while it runs.
    oauth_host: Option<String>,
    oauth_ingress: Option<String>,
    oauth_automatic: bool,
    /// A token (or the system token) can reach this connection if Bearer is on.
    local_grant: bool,
    named_grant: bool,
    remote_grant: bool,
}

fn error(code: ErrorCode, key: &str, text: &str) -> ProtocolError {
    ProtocolError::new(code, format!("{key}: {text}"))
}

fn policy(p: &Value) -> Result<Policy, ProtocolError> {
    Policy::deserialize(p).map_err(|_| {
        error(
            ErrorCode::InvalidRequest,
            "invalid_request",
            "requireAuth, oauth and bearer are required",
        )
    })
}

pub(crate) fn method_required() -> ProtocolError {
    error(
        ErrorCode::InvalidRequest,
        "method_required",
        METHOD_REQUIRED,
    )
}

fn issue(key: &str, params: Value) -> Value {
    json!({"key": key, "params": params})
}

/// Why anonymous access is not allowed now, in the order the owner should deal with it.
fn off_blockers(f: &Facts) -> Vec<(&'static str, &'static str)> {
    let mut out = Vec::new();
    if f.openai {
        out.push((
            "openai_tunnel_configured",
            "an OpenAI tunnel is configured; remove it first",
        ));
    }
    if f.named.is_some() {
        out.push((
            "named_tunnel_configured",
            "a Cloudflare Named Tunnel is configured; stop it first",
        ));
    }
    if f.quick {
        out.push((
            "quick_tunnel_configured",
            "a Cloudflare Quick Tunnel is running; stop it first",
        ));
    }
    if f.oauth_enabled {
        out.push(("oauth_enabled", "OAuth is on; turn it off first"));
    }
    out
}

/// One way in: what it supports and what a request can use under `p`.
struct Route {
    id: &'static str,
    configured: bool,
    access: bool,
    supported: &'static [&'static str],
    effective: Vec<&'static str>,
    issues: Vec<Value>,
}

impl Route {
    /// Adds what `method` contributes under the policy switch `on`; `missing` is why it is not usable although on.
    fn method(&mut self, method: &'static str, on: bool, missing: Option<&'static str>) {
        if !on {
            self.issues
                .push(issue("method_disabled", json!({"method": method})));
        } else if let Some(key) = missing {
            self.issues.push(issue(key, json!({})));
        } else {
            self.effective.push(method);
        }
    }

    fn view(mut self) -> Value {
        if self.configured
            && !self.access
            && !self.supported.is_empty()
            && self.effective.is_empty()
        {
            self.issues.push(issue("no_method", json!({})));
        }
        json!({
            "id": self.id,
            "configured": self.configured,
            "layer": self.access.then_some("access"),
            "supported": self.supported,
            "effective": self.effective,
            "issues": self.issues,
        })
    }
}

fn routes(f: &Facts, p: Policy) -> Vec<Route> {
    let route = |id, configured, supported| Route {
        id,
        configured,
        access: false,
        supported,
        effective: Vec::new(),
        issues: Vec::new(),
    };
    let mut local = route("local", f.local_running, &["bearer"][..]);
    let mut named = route("named", f.named.is_some(), &["oauth", "bearer"][..]);
    let mut quick = route("quick", f.quick, &["bearer"][..]);
    let oauth_elsewhere = f.oauth_enabled && f.oauth_ingress.as_deref() != Some("named");
    // A Quick Tunnel that carries OAuth also takes managed tokens granted the remote connection.
    let own_quick = f.oauth_ingress.as_deref() == Some("quick");
    let supported = if own_quick {
        &["oauth", "bearer"][..]
    } else {
        &["oauth"][..]
    };
    let mut own = route("oauth", p.oauth && oauth_elsewhere, supported);
    let access = f.named.as_ref().is_some_and(|(_, mode)| mode == "access");
    if access {
        named.access = true;
        named.supported = &[];
    }
    // Without required authentication there is nothing to show: the loopback endpoint takes anyone, and nothing else
    // can exist.
    if p.require_auth {
        let grant = |ok: bool| (!ok).then_some("bearer_no_grant");
        if local.configured {
            local.method("bearer", p.bearer, grant(f.local_grant));
        }
        if named.configured && !access {
            // Turning OAuth on publishes it on a Named Tunnel in OAuth mode.
            let running = !f.oauth_enabled
                || f.oauth_host
                    .as_ref()
                    .zip(f.named.as_ref())
                    .is_some_and(|(host, (name, _))| host == name);
            named.method("oauth", p.oauth, (!running).then_some("oauth_not_running"));
            named.method("bearer", p.bearer, grant(f.named_grant));
        }
        if quick.configured {
            quick.method("bearer", p.bearer, grant(f.remote_grant));
        }
        if own.configured {
            let running = !f.oauth_enabled || f.oauth_host.is_some() || !f.oauth_automatic;
            own.method("oauth", true, (!running).then_some("oauth_not_running"));
            if own_quick {
                own.method("bearer", p.bearer, grant(f.remote_grant));
            }
        }
    }
    vec![local, named, quick, own]
}

impl Hub {
    async fn auth_facts(&self) -> Facts {
        let cf = self.cloudflare_manager();
        let (named, quick) = match cf {
            Some(cf) => (
                cf.named_plan().await,
                cf.status().await["quick"]["configured"] == json!(true),
            ),
            None => (None, false),
        };
        let oauth = self.oauth_manager();
        let status = oauth.map(|o| o.status());
        Facts {
            local_running: self.local_http_service().is_some_and(|l| l.is_enabled()),
            named,
            quick,
            openai: self
                .tunnel_manager()
                .is_some_and(|t| t.status()["configured"] == json!(true)),
            oauth_enabled: oauth.is_some_and(|o| o.enabled()),
            oauth_host: oauth.and_then(|o| o.tunnel_host()),
            oauth_ingress: status
                .as_ref()
                .and_then(|s| s["ingress"].as_str().map(str::to_owned)),
            oauth_automatic: oauth.is_some_and(|o| o.automatic_address()),
            local_grant: self.tokens.has_grant(Connection::Local),
            named_grant: self.tokens.has_grant(Connection::Named),
            remote_grant: self.tokens.has_grant(Connection::Remote),
        }
    }

    fn current_policy(&self) -> Policy {
        Policy {
            require_auth: self.local_auth_mode() != "none",
            oauth: self.oauth_manager().is_some_and(|o| o.enabled()),
            bearer: self.tokens.bearer_enabled(),
        }
    }

    fn snapshot(&self, f: &Facts, p: Policy) -> Value {
        json!({
            "revision": self.auth_revision.load(Ordering::SeqCst),
            "requireAuth": p.require_auth,
            "methods": {"oauth": p.oauth, "bearer": p.bearer},
            "routes": routes(f, p).into_iter().map(Route::view).collect::<Vec<_>>(),
            "offBlockers": off_blockers(f).into_iter().map(|(k, _)| issue(k, json!({}))).collect::<Vec<_>>(),
            "storageError": self.tokens.storage_error(),
        })
    }

    /// `auth.status`.
    async fn auth_status(&self) -> Value {
        let facts = self.auth_facts().await;
        self.snapshot(&facts, self.current_policy())
    }

    /// Principals with a live session that the change from `now` to `next` cuts off, per kind.
    fn sessions_ended(&self, now: Policy, next: Policy) -> Value {
        let (mut oauth, mut bearer, mut anonymous) = (0_u32, 0_u32, 0_u32);
        for owner in self
            .mcp_server()
            .map(|m| m.session_owners())
            .unwrap_or_default()
        {
            if owner == LOCAL_NONE_PRINCIPAL {
                anonymous += u32::from(next.require_auth && !now.require_auth);
            } else if owner.starts_with(OAUTH_PREFIX) {
                oauth += u32::from(now.oauth && !next.oauth);
            } else if owner.starts_with(PRINCIPAL_PREFIX)
                || owner == LOCAL_PRINCIPAL
                || owner == QUICK_PRINCIPAL
            {
                bearer += u32::from(now.bearer && !next.bearer);
            }
        }
        json!({"oauth": oauth, "bearer": bearer, "anonymous": anonymous})
    }

    /// What the request would really change: without required authentication only the no-auth switch moves.
    fn requested(&self, p: &Value) -> Result<(Policy, Policy), ProtocolError> {
        let now = self.current_policy();
        let mut next = policy(p)?;
        if !next.require_auth {
            next.oauth = now.oauth;
            next.bearer = now.bearer;
        }
        Ok((now, next))
    }

    fn blockers(f: &Facts, now: Policy, next: Policy) -> Vec<(&'static str, &'static str)> {
        if !next.require_auth {
            // Already off: nothing new is opened.
            return if now.require_auth {
                off_blockers(f)
            } else {
                Vec::new()
            };
        }
        if !next.oauth && !next.bearer {
            return vec![("method_required", METHOD_REQUIRED)];
        }
        Vec::new()
    }

    /// `auth.preview`.
    async fn auth_preview(&self, p: &Value) -> Result<Value, ProtocolError> {
        let (now, next) = self.requested(p)?;
        let f = self.auth_facts().await;
        let mut warnings = Vec::new();
        let named_host = match self.oauth_manager() {
            Some(o) => o.planned_named_host().await,
            None => None,
        };
        if next.oauth && !now.oauth && f.oauth_automatic && named_host.is_none() {
            warnings.push(issue("starts_quick_tunnel", json!({})));
        }
        let lost = self.grants_lost(now, next).await;
        if lost > 0 {
            warnings.push(issue("issuer_changes", json!({"grants": lost})));
        }
        let before = routes(&f, now);
        let mut predicted = f;
        predicted.oauth_enabled = next.oauth;
        if next.oauth && !now.oauth {
            // The origin will run where the plan puts it: on the Named Tunnel in OAuth mode, else on its own address.
            if let Some(host) = named_host {
                predicted.oauth_host = Some(host);
                predicted.oauth_ingress = Some("named".to_owned());
            } else {
                predicted.oauth_host = Some(String::new());
                predicted.oauth_ingress = Some("quick".to_owned());
            }
        } else if !next.oauth {
            predicted.oauth_host = None;
        }
        for (old, new) in before.iter().zip(routes(&predicted, next)) {
            if old.configured && !old.effective.is_empty() && new.effective.is_empty() {
                warnings.push(issue("route_loses_all_methods", json!({"route": old.id})));
            }
        }
        Ok(json!({
            "revision": self.auth_revision.load(Ordering::SeqCst),
            "after": self.snapshot(&predicted, next),
            "reduces": (now.oauth && !next.oauth) || (now.bearer && !next.bearer),
            "sessions": self.sessions_ended(now, next),
            "blockers": Self::blockers(&predicted, now, next)
                .into_iter()
                .map(|(k, _)| issue(k, json!({})))
                .collect::<Vec<_>>(),
            "warnings": warnings,
        }))
    }

    /// How many authorized clients the change cuts off for good, because OAuth would come up at another address.
    async fn grants_lost(&self, now: Policy, next: Policy) -> usize {
        match self.oauth_manager() {
            Some(o) if next.oauth && !now.oauth => o.grants_lost_by_enabling().await,
            _ => 0,
        }
    }

    /// Switches OAuth through its manager, which restores the previous origin when the change fails.
    async fn switch_oauth(&self, enabled: bool, confirmed: bool) -> Result<(), ProtocolError> {
        let o = self.oauth_manager().ok_or_else(|| {
            error(
                ErrorCode::UnsupportedCapability,
                "oauth_failed",
                "OAuth is not available",
            )
        })?;
        o.configure(&json!({"enabled": enabled, "confirmIssuerChange": confirmed}))
            .await
            .map(|_| ())
            .map_err(|e| error(e.code, "oauth_failed", &e.message))
    }

    /// `auth.apply`: nothing changes unless every part of it did.
    async fn auth_apply(self: &Arc<Self>, p: &Value) -> Result<Value, ProtocolError> {
        let _gate = self.auth_gate.lock().await;
        if p.get("revision").and_then(Value::as_u64)
            != Some(self.auth_revision.load(Ordering::SeqCst))
        {
            return Err(error(
                ErrorCode::Conflict,
                "stale_revision",
                "the authentication settings changed meanwhile; review them again",
            ));
        }
        let (now, next) = self.requested(p)?;
        let facts = self.auth_facts().await;
        if let Some((key, text)) = Self::blockers(&facts, now, next).first() {
            return Err(error(ErrorCode::InvalidRequest, key, text));
        }
        if !next.require_auth
            && now.require_auth
            && p.get("acknowledge").and_then(Value::as_bool) != Some(true)
        {
            return Err(error(
                ErrorCode::Conflict,
                "confirmation_required",
                "any program on this machine could then use your workspace tools without a token",
            ));
        }
        let confirmed = p.get("confirmIssuerChange").and_then(Value::as_bool) == Some(true);
        if !confirmed && self.grants_lost(now, next).await > 0 {
            return Err(error(
                ErrorCode::Conflict,
                "issuer_changes",
                "OAuth would come up at another address and every authorized client would stop working",
            ));
        }
        // Additions first, then reductions, so that a failure can always be undone without leaving less than before.
        let bearer_added = next.bearer && !now.bearer;
        if bearer_added {
            self.tokens.set_bearer(true)?;
        }
        if next.oauth != now.oauth
            && let Err(e) = self.switch_oauth(next.oauth, confirmed).await
        {
            if bearer_added {
                self.tokens.set_bearer(false)?;
            }
            return Err(e);
        }
        if now.bearer
            && !next.bearer
            && let Err(e) = self.tokens.set_bearer(false)
        {
            if next.oauth != now.oauth {
                self.switch_oauth(now.oauth, false).await?;
            }
            return Err(e);
        }
        self.local_none.store(!next.require_auth, Ordering::SeqCst);
        self.auth_revision.fetch_add(1, Ordering::SeqCst);
        if next.require_auth && !now.require_auth {
            self.end_token_access(LOCAL_NONE_PRINCIPAL);
        }
        if now.oauth && !next.oauth {
            self.end_oauth_access();
        }
        if now.bearer != next.bearer {
            if !next.bearer {
                self.end_bearer_access();
            }
            // The descriptor carries the system token only while it is accepted. The policy is already in force, so a
            // failed rewrite must not report the change as failed; it removes the stale file itself.
            if let Some(local) = self.local_http_service()
                && local.legacy_changed().await.is_err()
            {
                eprintln!("the local MCP endpoint file could not be written");
            }
        }
        Ok(self.auth_status().await)
    }

    /// Ends what every OAuth client holds open. Grants are kept: they work again when OAuth is turned back on.
    pub(crate) fn end_oauth_access(self: &Arc<Self>) {
        self.on_principal_revoked(OAUTH_PREFIX);
    }

    fn end_bearer_access(self: &Arc<Self>) {
        for t in self.tokens.list(&[]) {
            if let Some(id) = t["id"].as_str() {
                self.end_token_access(&format!("{PRINCIPAL_PREFIX}{id}"));
            }
        }
        self.end_token_access(LOCAL_PRINCIPAL);
        self.end_token_access(QUICK_PRINCIPAL);
    }

    /// Dispatches the `auth.*` methods (window only, never MCP tools).
    pub(crate) async fn auth_call(
        self: &Arc<Self>,
        window: &str,
        method: &str,
        p: &Value,
    ) -> Result<Value, ProtocolError> {
        match method {
            "auth.status" => Ok(self.auth_status().await),
            "auth.preview" => self.auth_preview(p).await,
            "auth.apply" => {
                let r = self.auth_apply(p).await;
                if r.is_ok() {
                    self.audit_owner(method, window, "policy", "ok");
                }
                r
            }
            _ => Err(ProtocolError::new(
                ErrorCode::UnknownMethod,
                "unknown method",
            )),
        }
    }
}
