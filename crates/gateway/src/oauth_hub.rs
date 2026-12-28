//! Hub entry points of the OAuth feature: the `oauth.*` IPC methods, the no-auth switch of the local endpoint and the
//! per-grant workspace rule. The heavy lifting lives in [`crate::oauth_manager`].

use crate::calls::Worker;
use crate::hub::Hub;
use crate::oauth_manager::OAuthManager;
use codemcp_protocol::{ErrorCode, ProtocolError};
use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::atomic::Ordering;

fn bad(m: &str) -> ProtocolError {
    ProtocolError::new(ErrorCode::InvalidRequest, m)
}

impl Hub {
    /// Installs the OAuth manager (once, at startup).
    pub fn set_oauth(&self, m: Arc<OAuthManager>) {
        let _ = self.oauth.set(m);
    }

    /// The OAuth manager, when installed.
    pub fn oauth_manager(&self) -> Option<&Arc<OAuthManager>> {
        self.oauth.get()
    }

    fn oauth(&self) -> Result<&Arc<OAuthManager>, ProtocolError> {
        self.oauth_manager().ok_or_else(|| {
            ProtocolError::new(ErrorCode::UnsupportedCapability, "OAuth is not available")
        })
    }

    /// `"bearer"` (default) or `"none"` (runtime-only, loopback `/mcp` without a token).
    pub fn local_auth_mode(&self) -> &'static str {
        if self.local_none.load(Ordering::SeqCst) {
            "none"
        } else {
            "bearer"
        }
    }

    /// Public ingresses and the no-auth loopback endpoint exclude each other.
    pub(crate) fn refuse_while_local_none(&self, what: &str) -> Result<(), ProtocolError> {
        if self.local_none.load(Ordering::SeqCst) {
            return Err(bad(&format!(
                "{what} cannot be started while the local endpoint accepts requests without a token; switch it back to token authentication first"
            )));
        }
        Ok(())
    }

    /// `ingress.setLocalAuth {mode, acknowledge?}`.
    pub(crate) async fn set_local_auth(
        self: &Arc<Self>,
        p: &Value,
    ) -> Result<Value, ProtocolError> {
        let _gate = self.auth_gate.lock().await;
        match p.get("mode").and_then(Value::as_str) {
            Some("bearer") => {
                if self.local_none.swap(false, Ordering::SeqCst) {
                    self.auth_revision.fetch_add(1, Ordering::SeqCst);
                    self.end_token_access(crate::http::LOCAL_NONE_PRINCIPAL);
                }
            }
            Some("none") => {
                if p.get("acknowledge").and_then(Value::as_bool) != Some(true) {
                    return Err(bad(
                        "acknowledge is required: any program on this machine could then use your workspace tools without a token",
                    ));
                }
                if self
                    .tunnel_manager()
                    .is_some_and(|t| t.status()["configured"] == json!(true))
                {
                    return Err(bad(
                        "refused: an OpenAI tunnel is configured; remove it before disabling local authentication",
                    ));
                }
                if let Some(cf) = self.cloudflare_manager() {
                    let s = cf.status().await;
                    if s["named"]["configured"] == json!(true)
                        || s["quick"]["configured"] == json!(true)
                    {
                        return Err(bad(
                            "refused: a Cloudflare tunnel is configured; stop it before disabling local authentication",
                        ));
                    }
                }
                if self.oauth_manager().is_some_and(|o| o.enabled()) {
                    return Err(bad(
                        "refused: the OAuth origin is enabled; disable it before disabling local authentication",
                    ));
                }
                self.local_none.store(true, Ordering::SeqCst);
                self.auth_revision.fetch_add(1, Ordering::SeqCst);
            }
            _ => return Err(bad("mode must be bearer or none")),
        }
        Ok(json!({"mode": self.local_auth_mode()}))
    }

    /// `oauth.status` plus the state of the tunnel that carries the origin (`named` or `quick` ingress).
    async fn oauth_status(&self, o: &OAuthManager) -> Value {
        let mut v = o.status();
        if let Some(cf) = self.cloudflare_manager() {
            let s = cf.status().await;
            let slot = match v["ingress"].as_str() {
                Some("named") => Some(&s["named"]),
                Some("quick") => Some(&s["oauthQuick"]),
                _ => None,
            };
            if let Some(slot) = slot {
                // "Ready" is said only of an address that can answer.
                let ready = v["state"] == "ready";
                match slot["state"].as_str() {
                    Some(state) => {
                        v["tunnel"] = json!({"state": state, "lastError": slot["lastError"]});
                        if ready
                            && matches!(state, "failed" | "auth_failed" | "stopping" | "stopped")
                        {
                            v["state"] = json!("unreachable");
                        }
                    }
                    None if ready && cf.named_connecting() => v["state"] = json!("starting"),
                    None if ready => v["state"] = json!("unreachable"),
                    None => {}
                }
            }
        }
        // The tunnels OAuth could use now: a Named Tunnel in OAuth mode, and a Quick Tunnel (started when chosen).
        if let Some(cf) = self.cloudflare_manager() {
            let named = cf
                .named_plan()
                .await
                .is_some_and(|(_, mode)| mode == "oauth");
            v["available"] = if named {
                json!(["named", "quick"])
            } else {
                json!(["quick"])
            };
        }
        v
    }

    /// Dispatches the `oauth.*` methods.
    pub(crate) async fn oauth_call(
        self: &Arc<Self>,
        method: &str,
        p: &Value,
    ) -> Result<Value, ProtocolError> {
        let o = self.oauth()?;
        match method {
            "oauth.status" => Ok(self.oauth_status(o).await),
            "oauth.configure" => {
                let _gate = self.auth_gate.lock().await;
                let enabled = p.get("enabled").and_then(Value::as_bool);
                if enabled == Some(true) {
                    self.refuse_while_local_none("the OAuth origin")?;
                }
                if enabled == Some(false)
                    && o.enabled()
                    && !self.tokens.bearer_enabled()
                    && self.local_auth_mode() != "none"
                {
                    return Err(crate::auth::method_required());
                }
                let r = o.configure(p).await;
                self.auth_revision.fetch_add(1, Ordering::SeqCst);
                if r.is_ok() && enabled == Some(false) {
                    self.end_oauth_access();
                }
                r
            }
            "oauth.test" => o.test().await,
            "oauth.ensure" => {
                o.ensure().await;
                Ok(self.oauth_status(o).await)
            }
            "oauth.grants" => o.grants(p),
            "oauth.revoke" => o.revoke(p),
            "oauth.revokeAll" => o.revoke_all(),
            "oauth.deleteRevoked" => o.delete_revoked(p),
            "oauth.clients" => o.clients(),
            "oauth.clientCreate" => o.client_create(p),
            "oauth.clientDelete" => o.client_delete(p),
            _ => Err(ProtocolError::new(
                ErrorCode::UnknownMethod,
                "unknown method",
            )),
        }
    }

    /// Called after OAuth grants were revoked: everything owned by principals starting with `principal_prefix`
    /// (`oauth:` for all grants, the full id for one) must not outlive them.
    pub fn on_principal_revoked(self: &Arc<Self>, principal_prefix: &str) {
        self.end_access(Worker::Prefix(principal_prefix.to_owned()));
        self.catalogs.forget(principal_prefix);
    }

    /// The same check for a call that waited after it was bound: the owner may have revoked the grant, or moved it to
    /// another workspace, while the approval was open.
    pub(crate) fn recheck_oauth_grant(
        &self,
        principal: &str,
        workspace: &str,
    ) -> Result<(), ProtocolError> {
        if self
            .oauth_manager()
            .and_then(|m| m.grant_workspace(principal))
            .is_none()
        {
            return Err(ProtocolError::new(
                ErrorCode::ApprovalDenied,
                "the access of this connection was revoked before the call ran; nothing ran",
            ));
        }
        self.check_oauth_workspace(principal, workspace)
    }

    /// A grant is valid for the workspace it was approved for only; the call must be bound to that workspace.
    pub(crate) fn check_oauth_workspace(
        &self,
        principal: &str,
        workspace: &str,
    ) -> Result<(), ProtocolError> {
        let bound = self
            .oauth_manager()
            .and_then(|m| m.grant_workspace(principal));
        if bound.as_deref() == Some(workspace) {
            Ok(())
        } else {
            Err(ProtocolError::new(
                ErrorCode::WorkspaceChanged,
                "this connection was approved for another workspace; approve moving it to this workspace in VS Code, then retry",
            ))
        }
    }
}
