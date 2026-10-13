use std::{
    collections::{BTreeMap, HashMap},
    sync::{Arc, Mutex},
};

use serde::Serialize;
use serde_json::Value;

use crate::protocol::{DesktopProtocolClient, StreamMessage, SubscribePayload};

#[derive(Clone, Debug, Default, Serialize)]
pub struct OpenaiState {
    pub agents: Vec<Value>,
    pub surfaces: Vec<Value>,
    pub synchronized: bool,
}

#[derive(Default)]
struct Projection {
    agents: BTreeMap<String, Value>,
    surfaces: BTreeMap<String, Value>,
    agents_ready: bool,
    surfaces_ready: bool,
}

impl Projection {
    fn apply(&mut self, message: StreamMessage) {
        match message {
            StreamMessage::Gap { name, .. } => self.invalidate(&name),
            StreamMessage::Batch { name, payload, .. } => {
                let (items, key, ready) = match name.as_str() {
                    "runtime.managed_agents" => (&mut self.agents, "id", &mut self.agents_ready),
                    "runtime.agent_surfaces" => {
                        (&mut self.surfaces, "surface_id", &mut self.surfaces_ready)
                    }
                    _ => return,
                };
                if payload.snapshot || payload.resync {
                    items.clear();
                    *ready = false;
                    if let Some(state) = payload.state.as_ref() {
                        let field = if key == "id" { "agents" } else { "surfaces" };
                        if let Some(entries) = state.get(field).and_then(Value::as_array) {
                            for entry in entries {
                                merge(items, key, entry);
                            }
                            *ready = !payload.state_truncated;
                        }
                    }
                }
                for event in &payload.events {
                    let entry = event
                        .get(if key == "id" { "agent" } else { "surface" })
                        .unwrap_or(event);
                    merge(items, key, entry);
                }
            }
        }
    }

    fn invalidate(&mut self, name: &str) {
        match name {
            "runtime.managed_agents" => {
                self.agents.clear();
                self.agents_ready = false;
            }
            "runtime.agent_surfaces" => {
                self.surfaces.clear();
                self.surfaces_ready = false;
            }
            _ => {}
        }
    }

    fn snapshot(&self) -> OpenaiState {
        OpenaiState {
            agents: self.agents.values().map(sanitize_agent).collect(),
            surfaces: self.surfaces.values().map(sanitize_surface).collect(),
            synchronized: self.agents_ready && self.surfaces_ready,
        }
    }
}

fn merge(items: &mut BTreeMap<String, Value>, key: &str, value: &Value) {
    if let Some(id) = value.get(key).and_then(Value::as_str) {
        if value.get("deleted").and_then(Value::as_bool) == Some(true) {
            items.remove(id);
        } else {
            items.insert(id.to_owned(), value.clone());
            if key == "surface_id" && items.len() > 512 {
                items.pop_first();
            }
        }
    }
}

// Stream state is untrusted relative to Desktop UI.  The allowlist alone is
// insufficient: nested JSON under a permitted key (for example title) would
// otherwise carry arbitrary result text into the broad projection.
fn pick_scalars(value: &Value, strings: &[&str], unsigned: &[&str]) -> Value {
    let mut out = serde_json::Map::new();
    for field in strings {
        if let Some(v) = value.get(*field).filter(|v| v.is_string()) {
            out.insert((*field).to_owned(), v.clone());
        }
    }
    for field in unsigned {
        if let Some(v) = value.get(*field).filter(|v| v.is_u64()) {
            out.insert((*field).to_owned(), v.clone());
        }
    }
    Value::Object(out)
}

fn sanitize_agent(value: &Value) -> Value {
    pick_scalars(
        value,
        &[
            "id",
            "workspace_id",
            "backend",
            "title",
            "state",
            "parent_id",
            "updated_at",
        ],
        &["turn", "revision", "depth", "attempt_generation"],
    )
}

fn sanitize_surface(value: &Value) -> Value {
    pick_scalars(
        value,
        &["surface_id", "owner", "agent_id", "workspace_id", "state"],
        &[],
    )
}

#[derive(Clone, Default)]
pub struct OpenaiReadModel(Arc<Mutex<Projection>>);

impl OpenaiReadModel {
    pub fn snapshot(&self) -> OpenaiState {
        self.0
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .snapshot()
    }

    pub fn reset(&self) {
        *self.0.lock().unwrap_or_else(|error| error.into_inner()) = Projection::default();
    }

    pub fn follow(&self, client: Arc<DesktopProtocolClient>) -> tokio::task::JoinHandle<()> {
        let model = self.clone();
        let mut rx = client.stream_messages();
        tokio::spawn(async move {
            let mut subscriptions: HashMap<String, String> = HashMap::new();
            let mut retries: HashMap<String, usize> = HashMap::new();
            loop {
                match rx.recv().await {
                    Ok(message) => {
                        let (name, id) = match &message {
                            StreamMessage::Batch {
                                name,
                                subscription_id,
                                ..
                            }
                            | StreamMessage::Gap {
                                name,
                                subscription_id,
                                ..
                            } => (name.clone(), subscription_id.clone()),
                        };
                        if let Some(current) = subscriptions.get(&name) {
                            if current != &id {
                                continue;
                            }
                        } else {
                            subscriptions.insert(name.clone(), id.clone());
                        }
                        let needs_resync = matches!(&message, StreamMessage::Gap { payload, .. } if payload.resync_required);
                        let received_snapshot = matches!(&message, StreamMessage::Batch { payload, .. } if (payload.snapshot || payload.resync) && !payload.state_truncated);
                        model
                            .0
                            .lock()
                            .unwrap_or_else(|error| error.into_inner())
                            .apply(message);
                        if received_snapshot {
                            retries.remove(&name);
                        }
                        if needs_resync {
                            let count = retries.entry(name.clone()).or_default();
                            if *count < 3 {
                                *count += 1;
                                let _ = client.unsubscribe(&id).await;
                                if let Ok(new_id) = client
                                    .subscribe(
                                        name.clone(),
                                        SubscribePayload {
                                            cursor: 0,
                                            snapshot_limit: 256,
                                            workspace_id: String::new(),
                                        },
                                    )
                                    .await
                                {
                                    subscriptions.insert(name, new_id);
                                }
                            }
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        model.reset();
                        for (name, id) in subscriptions.clone() {
                            let _ = client.unsubscribe(&id).await;
                            if let Ok(new_id) = client
                                .subscribe(
                                    name.clone(),
                                    SubscribePayload {
                                        cursor: 0,
                                        snapshot_limit: 256,
                                        workspace_id: String::new(),
                                    },
                                )
                                .await
                            {
                                subscriptions.insert(name, new_id);
                            }
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{EventBatchPayload, GapPayload};

    fn batch(
        name: &str,
        snapshot: bool,
        state: Option<Value>,
        events: Vec<Value>,
    ) -> StreamMessage {
        StreamMessage::Batch {
            subscription_id: "sub_test".to_owned(),
            name: name.to_owned(),
            payload: EventBatchPayload {
                snapshot,
                resync: false,
                first_sequence: 0,
                last_sequence: 0,
                latest_sequence: 3,
                events,
                state,
                state_truncated: false,
            },
        }
    }

    #[test]
    fn snapshot_then_delta_updates_only_real_agent_surfaces() {
        let mut projection = Projection::default();
        projection.apply(batch(
            "runtime.managed_agents",
            true,
            Some(serde_json::json!({"agents":[{"id":"agent_0123456789abcdef","state":"working","backend":"chatgpt-web","workspace_id":"ws_test","result":"not-for-ui"}]})),
            vec![],
        ));
        projection.apply(batch(
            "runtime.agent_surfaces",
            true,
            Some(serde_json::json!({"surfaces":[{"surface_id":"surface_0123456789abcdef","agent_id":"agent_0123456789abcdef","workspace_id":"ws_test","owner":"managed_agent","state":"acquired"}]})),
            vec![],
        ));
        assert!(projection.snapshot().synchronized);
        assert_eq!(projection.snapshot().surfaces.len(), 1);
        assert!(projection.snapshot().agents[0].get("result").is_none());
        projection.apply(batch("runtime.managed_agents", false, None, vec![serde_json::json!({"agent":{"id":"agent_0123456789abcdef","state":"completed","revision":3}})]));
        assert_eq!(projection.snapshot().agents[0]["state"], "completed");
        projection.apply(batch("runtime.agent_surfaces", false, None, vec![serde_json::json!({"surface":{"surface_id":"surface_0123456789abcdef","state":"released"}})]));
        assert_eq!(projection.snapshot().surfaces.len(), 1);
        assert_eq!(projection.snapshot().surfaces[0]["state"], "released");
    }

    #[test]
    fn stream_gap_invalidates_state_until_authoritative_snapshot() {
        let mut projection = Projection::default();
        projection.apply(batch(
            "runtime.managed_agents",
            true,
            Some(serde_json::json!({"agents":[]})),
            vec![],
        ));
        projection.apply(batch(
            "runtime.agent_surfaces",
            true,
            Some(serde_json::json!({"surfaces":[]})),
            vec![],
        ));
        assert!(projection.snapshot().synchronized);
        projection.apply(StreamMessage::Gap {
            subscription_id: "sub_test".to_owned(),
            name: "runtime.managed_agents".to_owned(),
            payload: GapPayload {
                reason: "overflow".to_owned(),
                requested_sequence: 0,
                dropped_sequence: 1,
                oldest_available_sequence: 2,
                latest_sequence: 3,
                resync_required: true,
            },
            error: None,
        });
        assert!(!projection.snapshot().synchronized);
        projection.apply(batch(
            "runtime.managed_agents",
            true,
            Some(serde_json::json!({"agents":[]})),
            vec![],
        ));
        assert!(projection.snapshot().synchronized);
    }

    #[test]
    fn sanitize_drops_agent_result() {
        let agent = serde_json::json!({"id":"a", "result":"secret", "result_format":"markdown", "title":"Agent conversation", "state":"running", "attempt_generation":2});
        assert_eq!(
            sanitize_agent(&agent),
            serde_json::json!({"id":"a", "title":"Agent conversation", "state":"running", "attempt_generation":2})
        );
    }

    #[test]
    fn sanitize_rejects_nested_agent_and_surface_payloads() {
        let agent = serde_json::json!({
            "id": "agent_safe", "workspace_id": "ws_test",
            "title": {"result": "nested-secret"},
            "backend": ["malicious", {"result_format": "markdown"}],
            "state": "completed",
            "revision": 8, "attempt_generation": 3,
            "turn": {"result": "not-a-number"},
            "result": "top-level-secret",
            "result_format": "markdown",
            "extra": {"result": "extra-secret"}
        });
        let sanitized = sanitize_agent(&agent);
        assert_eq!(
            sanitized,
            serde_json::json!({
                "id": "agent_safe", "workspace_id": "ws_test",
                "state": "completed", "revision": 8, "attempt_generation": 3
            })
        );
        let serialized = sanitized.to_string();
        for forbidden in [
            "nested-secret",
            "top-level-secret",
            "extra-secret",
            "result_format",
        ] {
            assert!(!serialized.contains(forbidden), "stream leaked {forbidden}");
        }
        let surface = sanitize_surface(&serde_json::json!({
            "surface_id": "surface_safe", "state": {"result": "surface-secret"},
            "workspace_id": "ws_test", "owner": ["malicious"],
            "result": "top-level-secret"
        }));
        assert_eq!(
            surface,
            serde_json::json!({"surface_id":"surface_safe","workspace_id":"ws_test"})
        );

        // The same privacy guarantee must hold at the actual stream read-model
        // boundary, not only when invoking sanitize_agent in isolation.
        let mut projection = Projection::default();
        projection.apply(batch(
            "runtime.managed_agents",
            true,
            Some(serde_json::json!({"agents":[agent]})),
            vec![],
        ));
        projection.apply(batch(
            "runtime.agent_surfaces",
            true,
            Some(serde_json::json!({"surfaces":[
                {"surface_id":"surface_safe","workspace_id":"ws_test","state":{"result":"surface-secret"}}
            ]})),
            vec![],
        ));
        let visible = serde_json::to_string(&projection.snapshot()).unwrap();
        for secret in [
            "nested-secret",
            "top-level-secret",
            "extra-secret",
            "surface-secret",
            "result_format",
        ] {
            assert!(!visible.contains(secret), "broad stream leaked {secret}");
        }
        assert!(visible.contains("attempt_generation"));
    }
}
