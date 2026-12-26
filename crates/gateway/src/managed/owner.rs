//! The owner's side of managed agents: the editor's `managed.*` and `agents.managed.*` requests (settings, status,
//! the agents and their cancel/delete), which are user actions and never MCP tools.

use super::runtime::{ManagedRuntime, lock};
use crate::hub::Hub;
use codemcp_agents::managed::{ListFilter, Manager};
use codemcp_protocol::{ErrorCode, ProtocolError};
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::{Duration, Instant};

impl ManagedRuntime {
    /// The owner's view of one agent: the manager's owner view plus how the child connected, the untrusted last
    /// visible reply, the journal summary and recent events. Never a secret, a hash, a prompt or a claim token.
    pub fn owner_view(&self, id: &str) -> Option<Value> {
        let m = self.manager.as_ref()?;
        let mut v = m.owner_get(id)?;
        self.decorate(m, &mut v);
        Some(v)
    }

    fn decorate(&self, m: &Manager, v: &mut Value) {
        let id = v["id"].as_str().unwrap_or_default().to_owned();
        v["agentId"] = json!(id);
        v["provider"] = v["backend"].clone();
        v["managed"] = json!(true);
        v["claimedVia"] = match m.latest_event(&id, "claimed") {
            Ok(Some((at, note))) => json!({"atMs": at, "via": note}),
            _ => Value::Null,
        };
        if let Some((at, text)) = lock(&self.visible).get(&id) {
            v["lastVisibleReply"] = json!({"text": text, "atMs": at, "untrusted": true, "note": "Read from the agent's session; it is not the result and completes nothing."});
        }
        let facts = m.facts(&id).unwrap_or_default();
        let recent: Vec<Value> = facts
            .iter()
            .rev()
            .take(5)
            .rev()
            .map(|f| json!({"kind": f.kind.as_str(), "text": f.text, "attempt": f.attempt, "atMs": f.at}))
            .collect();
        v["journal"] = json!({"facts": facts.len(), "recent": recent});
        let events: Vec<Value> = m
            .events(&id)
            .unwrap_or_default()
            .into_iter()
            .rev()
            .take(12)
            .rev()
            .map(|(at, note)| json!({"atMs": at, "note": note}))
            .collect();
        v["events"] = json!(events);
    }

    /// `agents.managed.list {state?, offset?, limit?}`.
    pub fn owner_list(&self, p: &Value) -> Result<Value, ProtocolError> {
        let m = self.manager_or_err()?;
        let state =
            match p.get("state").and_then(Value::as_str) {
                None => None,
                Some(s) => Some(codemcp_agents::managed::AgentState::parse(s).ok_or_else(
                    || ProtocolError::new(ErrorCode::InvalidRequest, "unknown state"),
                )?),
            };
        let offset = p
            .get("offset")
            .and_then(Value::as_u64)
            .map_or(0, |n| usize::try_from(n).unwrap_or(0));
        let limit = p
            .get("limit")
            .and_then(Value::as_u64)
            .map_or(50, |n| usize::try_from(n).unwrap_or(50))
            .clamp(1, 200);
        let mut all = m.owner_list(&ListFilter {
            state,
            ..ListFilter::default()
        });
        all.reverse();
        let total = all.len();
        let mut page: Vec<Value> = all.into_iter().skip(offset).take(limit).collect();
        for v in &mut page {
            self.decorate(m, v);
        }
        Ok(json!({"agents": page, "total": total, "offset": offset}))
    }

    /// `agents.managed.cancel`: the owner cancels, whoever controls the agent.
    pub async fn owner_cancel(self: &Arc<Self>, id: &str) -> Result<Value, ProtocolError> {
        let m = self.manager_or_err()?;
        let v = m.owner_get(id).ok_or_else(|| {
            ProtocolError::new(ErrorCode::InvalidRequest, "no such managed agent")
        })?;
        let controller = v["controller"].as_str().unwrap_or_default().to_owned();
        let out = m
            .cancel(&controller, id)
            .map_err(super::tools::managed_error)?;
        self.execute(out.effects);
        let state = self.settle_state(id, Duration::from_secs(5)).await;
        Ok(json!({"agentId": id, "state": state, "confirmed": state == "cancelled"}))
    }

    /// `agents.managed.delete`: the owner removes an agent that never ran. The manager refuses
    /// anything else (an agent that ran, or one that has children), so a record of work stays.
    pub fn owner_delete(&self, id: &str) -> Result<Value, ProtocolError> {
        let m = self.manager_or_err()?;
        let v = m.owner_get(id).ok_or_else(|| {
            ProtocolError::new(ErrorCode::InvalidRequest, "no such managed agent")
        })?;
        let controller = v["controller"].as_str().unwrap_or_default().to_owned();
        m.delete_unrun(&controller, id)
            .map_err(super::tools::managed_error)?;
        Ok(json!({"agentId": id, "deleted": true}))
    }

    /// An owner request that one of the backends answers itself (its endpoints, credentials, routing).
    pub async fn backend_call(&self, method: &str, p: &Value) -> Result<Value, ProtocolError> {
        for b in self.registry.iter() {
            if let Some(answer) = b.owner_call(method, p) {
                let out = answer.await;
                // Settings may have changed what is ready.
                self.invalidate();
                return out;
            }
        }
        Err(ProtocolError::new(
            ErrorCode::UnknownMethod,
            "unknown method",
        ))
    }

    /// Waits (bounded) for an agent to leave `fencing`; returns the state it is in.
    pub async fn settle_state(&self, id: &str, bound: Duration) -> String {
        let Some(m) = &self.manager else {
            return String::new();
        };
        let end = Instant::now() + bound;
        loop {
            let state = m
                .owner_get(id)
                .and_then(|v| v["state"].as_str().map(str::to_owned))
                .unwrap_or_default();
            if state != "fencing" || Instant::now() >= end {
                return state;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }
}

impl Hub {
    /// Installs the managed agent runtime (once, at startup).
    pub fn set_managed(&self, m: Arc<ManagedRuntime>) {
        let _ = self.managed.set(m);
    }

    /// The managed agent runtime, when installed.
    pub fn managed(&self) -> Option<Arc<ManagedRuntime>> {
        self.managed.get().cloned()
    }

    /// `managed.*` and `agents.managed.*`: the owner's settings and views (an editor user action, never an MCP tool).
    pub(crate) async fn managed_call(
        &self,
        window: &str,
        method: &str,
        p: &Value,
    ) -> Result<Value, ProtocolError> {
        let rt = self.managed().ok_or_else(|| {
            ProtocolError::new(
                ErrorCode::UnsupportedCapability,
                "managed agents are not available",
            )
        })?;
        match method {
            "managed.status" => Ok(rt.status()),
            "managed.configure" => rt.configure(p),
            "managed.check" => {
                rt.check(p.get("backend").and_then(Value::as_str), Some(window))
                    .await
            }
            m if m.starts_with("managed.endpoint.")
                || m.starts_with("managed.template.")
                || m == "managed.routing.set" =>
            {
                rt.backend_call(m, p).await
            }
            "agents.managed.list" => rt.owner_list(p),
            "agents.managed.get" => {
                let id = p.get("agentId").and_then(Value::as_str).unwrap_or("");
                rt.owner_view(id).ok_or_else(|| {
                    ProtocolError::new(ErrorCode::InvalidRequest, "no such managed agent")
                })
            }
            "agents.managed.cancel" => {
                let id = p.get("agentId").and_then(Value::as_str).unwrap_or("");
                rt.owner_cancel(id).await
            }
            "agents.managed.delete" => {
                let id = p.get("agentId").and_then(Value::as_str).unwrap_or("");
                rt.owner_delete(id)
            }
            _ => Err(ProtocolError::new(
                ErrorCode::UnknownMethod,
                "unknown method",
            )),
        }
    }

    /// Cancels managed agents of a revoked OAuth principal (or of every grant for the prefix `oauth:`).
    pub(crate) fn managed_principal_revoked(&self, prefix: &str) {
        if let Some(rt) = self.managed() {
            rt.principal_revoked(prefix);
        }
    }
}
