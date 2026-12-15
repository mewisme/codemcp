//! Window-only owner methods for browser profiles and sessions (`profiles.*`, `browser.sessions`).
//!
//! These are reachable only from the signed-in editor window, like `accounts.*` and `trace.*`; no MCP caller can name
//! them. They carry ids, labels, modes and counts: never filesystem paths, cookies or page data. Every change is
//! recorded in the audit trail with the profile id only.

use crate::governance::AuditEvent;
use crate::hub::Hub;
use codemcp_browser::{ProfileError, ProfileRecord};
use codemcp_protocol::{ErrorCode, ProtocolError};
use serde_json::{Value, json};

fn fail(e: ProfileError) -> ProtocolError {
    match e {
        ProfileError::Unknown => ProtocolError::new(ErrorCode::InvalidRequest, "unknown profile"),
        ProfileError::Invalid(m) => ProtocolError::new(ErrorCode::InvalidRequest, m),
        ProfileError::InUse => ProtocolError::new(
            ErrorCode::RateLimited,
            "that profile is open in a browser; close its sessions first",
        ),
        ProfileError::Store(_) => {
            ProtocolError::new(ErrorCode::Internal, "the profile store could not be used")
        }
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

impl Hub {
    /// A profile as the owner UI sees it: the record, the sessions running on it and whether any window has it open.
    fn profile_view(&self, p: &ProfileRecord) -> Value {
        let mut v = p.to_json();
        v["liveSessions"] = json!(self.browser.profile_sessions(&p.id));
        v["open"] = json!(self.browser.profiles().is_open(&p.id));
        v
    }

    pub(crate) fn audit_owner(&self, method: &str, window: &str, profile_id: &str, outcome: &str) {
        self.audit.record(AuditEvent {
            seq: 0,
            at_unix_ms: now_ms(),
            tool: method.to_owned(),
            category: "control",
            principal: format!("window:{window}"),
            operation_id: String::new(),
            generation: 0,
            approval: "none",
            mode: "",
            outcome: outcome.to_owned(),
            duration_ms: 0,
            args_fingerprint: profile_id.to_owned(),
            agent_id: None,
            attempt: None,
            parent_operation_id: None,
        });
    }

    /// `browser.sessions`: every open browser session with its tabs and profile (no page content).
    pub(crate) fn browser_sessions(&self) -> Value {
        json!({"sessions": self.browser.summaries().iter().map(|x| json!({
            "sessionId": x.id, "backend": x.adapter.as_str(), "owner": x.owner, "provider": x.provider,
            "taskId": x.task_id, "workspace": x.workspace, "generation": x.generation,
            "activeTabId": x.tab_id, "tabIds": x.tab_ids,
            "profileId": x.profile_id, "profileKind": x.profile_kind.map(|k| k.as_str()), "headless": x.headless,
            "createdMs": x.created_ms, "lastUsedMs": x.last_used_ms, "status": x.status,
            "viewers": self.viewers.count_for(&x.id), "controlled": self.browser.session_controlled(&x.id),
        })).collect::<Vec<_>>(),
            "limits": {"maxSessions": self.browser.limits().0, "maxPerOwner": self.browser.limits().1, "maxTabs": codemcp_browser::MAX_TABS},
        })
    }

    /// `browser.session.close`: ends one session, or one tab of it, on the person's request.
    pub(crate) async fn browser_session_close(
        &self,
        window: &str,
        p: &Value,
    ) -> Result<Value, ProtocolError> {
        let id = p.get("sessionId").and_then(Value::as_str).unwrap_or("");
        let s = self.browser.session_summary(id).ok_or_else(|| {
            ProtocolError::new(ErrorCode::InvalidRequest, "no such browser session")
        })?;
        let result = match p.get("tabId").and_then(Value::as_str) {
            None => {
                self.browser.close(&s.owner, &s.id).await;
                Ok(json!({"closed": s.id}))
            }
            Some(tab) => self
                .browser
                .close_tab(&codemcp_browser::Tgt::new(&s.owner, s.generation, &s.id).tab(Some(tab)))
                .await
                .map_err(|e| ProtocolError::new(ErrorCode::InvalidRequest, e.to_string())),
        };
        self.audit_owner(
            "browser.session.close",
            window,
            &s.id,
            if result.is_ok() { "ok" } else { "error" },
        );
        result
    }

    /// `profiles.*`.
    pub(crate) async fn profiles_call(
        &self,
        window: &str,
        method: &str,
        p: &Value,
    ) -> Result<Value, ProtocolError> {
        let bad = |m: &str| ProtocolError::new(ErrorCode::InvalidRequest, m);
        let id = p.get("profileId").and_then(Value::as_str).unwrap_or("");
        let principal = p.get("principal").and_then(Value::as_str).unwrap_or("");
        let result = match method {
            "profiles.list" => {
                let all = self.browser.profiles().list_all().map_err(fail)?;
                return Ok(json!({"profiles": all.iter().map(|r| self.profile_view(r)).collect::<Vec<_>>()}));
            }
            "profiles.create" => {
                let label = p.get("label").and_then(Value::as_str).unwrap_or("");
                let headless = p.get("headless").and_then(Value::as_bool).unwrap_or(true);
                let rec = self
                    .browser
                    .profiles()
                    .create_persisted(label, headless)
                    .map_err(fail)?;
                self.audit_owner(method, window, &rec.id, "ok");
                return Ok(json!({"profile": self.profile_view(&rec)}));
            }
            "profiles.delete" => {
                if p.get("confirm").and_then(Value::as_bool) != Some(true) {
                    return Err(bad("deleting a profile deletes its cookies and sign-ins; confirm it"));
                }
                self.browser.close_profile_sessions(id, None).await;
                self.browser.delete_profile(id).map_err(fail).map(|()| json!({"deleted": id}))
            }
            "profiles.grant" => self
                .browser
                .profiles()
                .grant(id, principal)
                .map_err(fail)
                .map(|r| json!({"profile": self.profile_view(&r)})),
            "profiles.revoke" => self
                .browser
                .revoke_profile(id, principal)
                .await
                .map_err(fail)
                .map(|(r, closed)| json!({"profile": self.profile_view(&r), "closedSessions": closed})),
            "profiles.setMode" => self
                .browser
                .set_profile_mode(
                    id,
                    p.get("headless").and_then(Value::as_bool),
                    p.get("allowModeOverride").and_then(Value::as_bool),
                    p.get("restart").and_then(Value::as_bool) == Some(true),
                )
                .await
                .map_err(fail)
                .map(|(r, closed)| {
                    json!({"profile": self.profile_view(&r), "closedSessions": closed,
                           "appliesOnNextLaunch": closed.is_empty()})
                }),
            _ => return Err(ProtocolError::new(ErrorCode::UnknownMethod, "unknown method")),
        };
        self.audit_owner(
            method,
            window,
            id,
            if result.is_ok() { "ok" } else { "error" },
        );
        result
    }
}
