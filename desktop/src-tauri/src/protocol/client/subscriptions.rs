//! Subscription DTOs and replay cursor progression, shared across reconnects.
use super::*;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SubscribePayload {
    #[serde(default, skip_serializing_if = "is_zero_u64")]
    pub cursor: u64,
    #[serde(default, skip_serializing_if = "is_zero_usize")]
    pub snapshot_limit: usize,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub workspace_id: String,
}

fn is_zero_u64(value: &u64) -> bool {
    *value == 0
}

fn is_zero_usize(value: &usize) -> bool {
    *value == 0
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EventBatchPayload {
    #[serde(default)]
    pub snapshot: bool,
    #[serde(default)]
    pub resync: bool,
    #[serde(default)]
    pub first_sequence: u64,
    #[serde(default)]
    pub last_sequence: u64,
    pub latest_sequence: u64,
    pub events: Vec<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<Value>,
    #[serde(default)]
    pub state_truncated: bool,
}

pub(super) fn resume_cursor_after_batch(current: u64, payload: &EventBatchPayload) -> u64 {
    // The stream head can be ahead of the delivered chunk. Resume from the
    // last delivered event, except for empty authoritative snapshots.
    let delivered = if payload.events.is_empty() && (payload.snapshot || payload.resync) {
        payload.latest_sequence
    } else {
        payload.last_sequence
    };
    current.max(delivered)
}

/// These views clear their local projection whenever the transport disconnects.
/// Unlike append-only event feeds, replaying only deltas cannot mark them ready.
pub(super) fn reset_openai_snapshot_cursors(desired: &mut HashMap<String, DesiredSubscription>) {
    for subscription in desired.values_mut() {
        if matches!(
            subscription.name.as_str(),
            "runtime.managed_agents" | "runtime.agent_surfaces"
        ) {
            subscription.payload.cursor = 0;
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GapPayload {
    pub reason: String,
    #[serde(default)]
    pub requested_sequence: u64,
    #[serde(default)]
    pub dropped_sequence: u64,
    #[serde(default)]
    pub oldest_available_sequence: u64,
    pub latest_sequence: u64,
    pub resync_required: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub enum StreamMessage {
    Batch {
        subscription_id: String,
        name: String,
        payload: EventBatchPayload,
    },
    Gap {
        subscription_id: String,
        name: String,
        payload: GapPayload,
        error: Option<ProtocolError>,
    },
}

#[derive(Debug, Clone)]
pub(super) struct DesiredSubscription {
    pub(super) id: String,
    pub(super) name: String,
    pub(super) payload: SubscribePayload,
}

impl Session {
    pub(super) async fn resubscribe(
        &self,
        desired: &Arc<Mutex<HashMap<String, DesiredSubscription>>>,
    ) -> Result<(), ClientError> {
        let values = desired.lock().await.values().cloned().collect::<Vec<_>>();
        if values.len() > MAX_SUBSCRIPTIONS {
            return Err(ClientError::Capacity);
        }
        for subscription in values {
            self.subscribe(&subscription).await?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reconnect_requires_fresh_openai_snapshots_but_preserves_other_stream_cursors() {
        let mut desired = HashMap::new();
        for (name, cursor) in [
            ("runtime.managed_agents", 44),
            ("runtime.agent_surfaces", 55),
            ("runtime.activity", 66),
        ] {
            desired.insert(
                name.to_owned(),
                DesiredSubscription {
                    id: name.to_owned(),
                    name: name.to_owned(),
                    payload: SubscribePayload {
                        cursor,
                        snapshot_limit: 256,
                        workspace_id: String::new(),
                    },
                },
            );
        }
        reset_openai_snapshot_cursors(&mut desired);
        assert_eq!(desired["runtime.managed_agents"].payload.cursor, 0);
        assert_eq!(desired["runtime.agent_surfaces"].payload.cursor, 0);
        assert_eq!(desired["runtime.activity"].payload.cursor, 66);
    }

    #[test]
    fn subscribe_wire_payload_preserves_zero_cursor_omission_and_workspace_scope() {
        let minimal = SubscribePayload {
            cursor: 0,
            snapshot_limit: 0,
            workspace_id: String::new(),
        };
        assert_eq!(
            serde_json::to_value(&minimal).unwrap(),
            serde_json::json!({})
        );
        assert_eq!(
            serde_json::from_value::<SubscribePayload>(serde_json::json!({})).unwrap(),
            minimal
        );
        let scoped = SubscribePayload {
            cursor: 42,
            snapshot_limit: 128,
            workspace_id: "ws_example".to_owned(),
        };
        assert_eq!(
            serde_json::to_value(&scoped).unwrap(),
            serde_json::json!({"cursor": 42, "snapshot_limit": 128, "workspace_id": "ws_example"})
        );
    }

    #[test]
    fn empty_authoritative_resync_advances_cursor_but_empty_delta_does_not() {
        let mut batch = EventBatchPayload {
            snapshot: false,
            resync: false,
            first_sequence: 0,
            last_sequence: 0,
            latest_sequence: 90,
            events: Vec::new(),
            state: None,
            state_truncated: false,
        };
        assert_eq!(resume_cursor_after_batch(14, &batch), 14);
        batch.resync = true;
        assert_eq!(resume_cursor_after_batch(14, &batch), 90);
        batch.resync = false;
        batch.events.push(serde_json::json!({"sequence": 32}));
        batch.last_sequence = 32;
        assert_eq!(resume_cursor_after_batch(14, &batch), 32);
    }
}
