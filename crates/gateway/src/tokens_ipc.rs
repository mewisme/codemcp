//! Owner methods `tokens.*`: managing bearer tokens from an editor window. They are never MCP tools.

use crate::calls::Worker;
use crate::http::{LOCAL_NONE_PRINCIPAL, LOCAL_PRINCIPAL};
use crate::hub::Hub;
use crate::tokens::{ALL_SCOPES, Change, Connection, PRINCIPAL_PREFIX, QUICK_PRINCIPAL, now_ms};
use codemcp_coordinator::State;
use codemcp_protocol::{Category, ErrorCode, ProtocolError};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;

const HOUR_MS: u64 = 3_600_000;

fn parse<'de, T: Deserialize<'de>>(
    p: &'de Value,
    slug: &str,
    what: &str,
) -> Result<T, ProtocolError> {
    T::deserialize(p)
        .map_err(|_| ProtocolError::new(ErrorCode::InvalidRequest, format!("{slug}: {what}")))
}

#[derive(Deserialize)]
struct Fields {
    name: Option<Value>,
    scopes: Option<Value>,
    connections: Option<Value>,
    expiry: Option<Value>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Expiry {
    preset: Option<String>,
    #[serde(rename = "atUnixMs")]
    at_unix_ms: Option<u64>,
}

/// The settable fields of a request; the second value is the lifetime a preset asks for.
fn change(p: &Value) -> Result<(Change, Option<u64>), ProtocolError> {
    let f: Fields = parse(p, "invalid_request", "an object is required")?;
    let mut c = Change {
        name: f
            .name
            .as_ref()
            .map(|v| parse(v, "invalid_name", "the name must be text"))
            .transpose()?,
        scopes: f
            .scopes
            .as_ref()
            .map(|v| parse::<Vec<Category>>(v, "invalid_scopes", "unknown scope"))
            .transpose()?,
        connections: f
            .connections
            .as_ref()
            .map(|v| parse::<Vec<Connection>>(v, "invalid_connections", "unknown connection"))
            .transpose()?,
        expires_at_unix_ms: None,
    };
    let mut lifetime = None;
    if let Some(v) = &f.expiry {
        const WHAT: &str = "give either preset 24h, 7d or 30d, or atUnixMs";
        let e: Expiry = parse(v, "invalid_expiry", WHAT)?;
        match (e.preset.as_deref(), e.at_unix_ms) {
            (Some("24h"), None) => lifetime = Some(24 * HOUR_MS),
            (Some("7d"), None) => lifetime = Some(7 * 24 * HOUR_MS),
            (Some("30d"), None) => lifetime = Some(30 * 24 * HOUR_MS),
            (None, Some(at)) => c.expires_at_unix_ms = Some(at),
            _ => {
                return Err(ProtocolError::new(
                    ErrorCode::InvalidRequest,
                    format!("invalid_expiry: {WHAT}"),
                ));
            }
        }
    }
    Ok((c, lifetime))
}

fn flag(p: &Value, key: &str) -> bool {
    p.get(key).and_then(Value::as_bool) == Some(true)
}

fn token_id(p: &Value) -> Result<&str, ProtocolError> {
    p.get("id").and_then(Value::as_str).ok_or_else(|| {
        ProtocolError::new(ErrorCode::InvalidRequest, "unknown_token: id is required")
    })
}

impl Hub {
    /// Whether the credential `ctx` was admitted with may, as of now, still run a call of `category`.
    pub(crate) fn authorize(
        &self,
        ctx: &codemcp_mcp::CallCtx,
        category: Category,
    ) -> Result<(), ProtocolError> {
        if ctx.caller == LOCAL_NONE_PRINCIPAL && self.local_auth_mode() != "none" {
            return Err(ProtocolError::new(
                ErrorCode::ApprovalDenied,
                "the local endpoint no longer accepts calls without a token",
            ));
        }
        if ctx.caller.starts_with(crate::auth::OAUTH_PREFIX)
            && !self.oauth_manager().is_some_and(|o| o.enabled())
        {
            return Err(ProtocolError::new(
                ErrorCode::ApprovalDenied,
                "OAuth was turned off",
            ));
        }
        self.tokens.authorize(&ctx.caller, &ctx.transport, category)
    }

    /// Ends what a principal of the bearer ingresses holds open: MCP sessions, its calls and what they left running, its
    /// tool-list record and the agents it controls.
    pub(crate) fn end_token_access(self: &Arc<Self>, principal: &str) {
        if let Ok(mcp) = self.mcp_server() {
            mcp.end_sessions_for(principal);
        }
        self.tickets.revoke(principal);
        self.catalogs.forget(principal);
        self.subagents.end_access(principal);
        self.end_work(Worker::Principal(principal.to_owned()));
    }

    /// The permission mode of the active workspace with the scopes it denies and asks for.
    fn token_policy(&self) -> (Option<&'static str>, Vec<Category>, Vec<Category>) {
        let workspace = self
            .lease()
            .ok()
            .filter(|l| l.state == State::Active)
            .and_then(|l| l.workspace_identity);
        let Some(workspace) = workspace else {
            return (None, Vec::new(), Vec::new());
        };
        let mode = self.policy.mode(&workspace);
        let with = |v: crate::policy::Verdict| {
            ALL_SCOPES
                .into_iter()
                .filter(|c| mode.verdict(*c) == v)
                .collect()
        };
        (
            Some(mode.id()),
            with(crate::policy::Verdict::Deny),
            with(crate::policy::Verdict::Ask),
        )
    }

    /// Handles one `tokens.*` request from `window`.
    pub(crate) async fn tokens_call(
        self: &Arc<Self>,
        window: &str,
        method: &str,
        p: &Value,
    ) -> Result<Value, ProtocolError> {
        let (mode, denied, ask) = self.token_policy();
        let audit = |id: &str| {
            self.audit_owner(method, window, id.trim_start_matches("tkn_"), "ok");
        };
        match method {
            "tokens.list" => {
                let local = self.local_http_service();
                Ok(json!({
                    "tokens": self.tokens.list(&denied),
                    "nowUnixMs": now_ms(),
                    "scopes": ALL_SCOPES,
                    "limits": {
                        "local": Connection::Local.limit(),
                        "remote": Connection::Remote.limit(),
                        "named": Connection::Named.limit(),
                    },
                    "workspace": {"active": mode.is_some(), "mode": mode, "denied": denied, "ask": ask},
                    "localHttp": {
                        "enabled": local.is_some_and(|l| l.is_enabled()),
                        "url": local.and_then(|l| l.url()),
                        "auth": self.local_auth_mode(),
                    },
                    "legacy": self.tokens.legacy_view(),
                    "storageError": self.tokens.storage_error(),
                }))
            }
            "tokens.create" => {
                let (change, lifetime) = change(p)?;
                let (token, secret) = self.tokens.create(change, lifetime, &denied)?;
                audit(token["id"].as_str().unwrap_or_default());
                Ok(json!({"token": token, "secret": secret}))
            }
            "tokens.update" => {
                let id = token_id(p)?;
                let (mut change, lifetime) = change(p)?;
                if let Some(ms) = lifetime {
                    change.expires_at_unix_ms = Some(now_ms() + ms);
                }
                let (token, narrowed) =
                    self.tokens
                        .update(id, change, flag(p, "confirmExpansion"), &denied)?;
                // Scopes are read on every call; what a cut back token had delegated ends too.
                if narrowed {
                    self.subagents
                        .end_access(&format!("{PRINCIPAL_PREFIX}{id}"));
                }
                audit(id);
                Ok(json!({"token": token}))
            }
            "tokens.revoke" => {
                let id = token_id(p)?;
                let token = self.tokens.revoke(id, &denied);
                // Also when the file could not be written: the revocation holds in memory.
                self.end_token_access(&format!("{PRINCIPAL_PREFIX}{id}"));
                let token = token?;
                audit(id);
                Ok(json!({"token": token}))
            }
            "tokens.delete" => {
                let id = token_id(p)?;
                self.tokens.delete(id)?;
                self.end_token_access(&format!("{PRINCIPAL_PREFIX}{id}"));
                audit(id);
                Ok(json!({}))
            }
            "tokens.legacy.configure" => {
                let accepted = p.get("accepted").and_then(Value::as_bool).ok_or_else(|| {
                    ProtocolError::new(
                        ErrorCode::InvalidRequest,
                        "invalid_request: accepted is required",
                    )
                })?;
                self.tokens.set_legacy(
                    accepted,
                    flag(p, "confirm"),
                    flag(p, "allowNoReplacement"),
                )?;
                // First, so that a descriptor that cannot be written keeps nothing alive.
                if !accepted {
                    self.end_token_access(QUICK_PRINCIPAL);
                    self.end_token_access(LOCAL_PRINCIPAL);
                }
                if let Some(local) = self.local_http_service() {
                    local.legacy_changed().await?;
                }
                audit(if accepted { "accept" } else { "refuse" });
                Ok(json!({"legacy": self.tokens.legacy_view()}))
            }
            "tokens.reset" => {
                if !flag(p, "confirm") {
                    return Err(ProtocolError::new(
                        ErrorCode::Conflict,
                        "confirmation_required: every managed token is discarded",
                    ));
                }
                self.tokens.reset()?;
                audit("reset");
                Ok(json!({}))
            }
            _ => Err(ProtocolError::new(
                ErrorCode::UnknownMethod,
                "unknown method",
            )),
        }
    }
}
