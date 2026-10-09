use std::{
    collections::{BTreeMap, HashMap, HashSet, VecDeque},
    sync::{Arc, Mutex},
};

use serde::Serialize;
use serde_json::{Map, Value};

use crate::protocol::{DesktopProtocolClient, StreamMessage, SubscribePayload};

const MAX_RETAINED_EVENTS: usize = 160;
const MAX_EVENT_BYTES: usize = 8192;
pub const OPERATOR_STREAMS: &[&str] = &[
    "runtime.events",
    "runtime.activity",
    "runtime.approvals",
    "runtime.executions",
    "runtime.completions",
    "runtime.tool_calls",
];

#[derive(Clone, Debug, Default, Serialize)]
pub struct OperatorStreamView {
    pub events: Vec<Value>,
    pub latest_sequence: u64,
    pub gap_count: u64,
    pub synchronized: bool,
    pub resync_required: bool,
    pub last_gap_reason: String,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct OperatorState {
    pub streams: BTreeMap<String, OperatorStreamView>,
}

#[derive(Default)]
struct Topic {
    events: VecDeque<Value>,
    latest_sequence: u64,
    gap_count: u64,
    synchronized: bool,
    resync_required: bool,
    last_gap_reason: String,
}

#[derive(Default)]
struct Projection {
    topics: BTreeMap<String, Topic>,
}

impl Projection {
    fn apply(&mut self, message: StreamMessage) {
        match message {
            StreamMessage::Gap { name, payload, .. } => {
                if !OPERATOR_STREAMS.contains(&name.as_str()) {
                    return;
                }
                let topic = self.topics.entry(name).or_default();
                topic.events.clear();
                topic.latest_sequence = payload.latest_sequence;
                topic.gap_count = topic.gap_count.saturating_add(1);
                topic.synchronized = false;
                topic.resync_required = payload.resync_required;
                topic.last_gap_reason = payload.reason;
            }
            StreamMessage::Batch { name, payload, .. } => {
                if !OPERATOR_STREAMS.contains(&name.as_str()) {
                    return;
                }
                let topic = self.topics.entry(name.clone()).or_default();
                if payload.snapshot || payload.resync {
                    topic.events.clear();
                    topic.synchronized = !payload.state_truncated;
                    topic.resync_required = payload.state_truncated;
                }
                topic.latest_sequence = payload.latest_sequence;
                // The runtime has already projected public/redacted events. Restrict
                // the exposed fields again so Desktop does not publish payload
                // extensions containing request arguments or future secret fields.
                for event in &payload.events {
                    if let Some(value) = sanitize_event(&name, event) {
                        if topic.events.len() >= MAX_RETAINED_EVENTS {
                            topic.events.pop_front();
                        }
                        topic.events.push_back(value);
                    }
                }
            }
        }
    }

    fn snapshot(&self) -> OperatorState {
        OperatorState {
            streams: self
                .topics
                .iter()
                .map(|(name, topic)| {
                    (
                        name.clone(),
                        OperatorStreamView {
                            events: topic.events.iter().cloned().collect(),
                            latest_sequence: topic.latest_sequence,
                            gap_count: topic.gap_count,
                            synchronized: topic.synchronized,
                            resync_required: topic.resync_required,
                            last_gap_reason: topic.last_gap_reason.clone(),
                        },
                    )
                })
                .collect(),
        }
    }
}

fn sanitize_event(topic: &str, input: &Value) -> Option<Value> {
    // Only the runtime-approved public event fields cross into the React process.
    // Approval request arguments, agent results and live execution stdout remain
    // outside this overview; detail is fetched through the canonical operation.
    let fields: &[&str] = match topic {
        "runtime.events" => &[
            "version",
            "sequence",
            "time",
            "run_id",
            "level",
            "kind",
            "event",
            "component",
            "message",
            "workspace_id",
            "tool",
            "status",
            "source",
            "error",
        ],
        "runtime.activity" => &[
            "sequence",
            "time",
            "timestamp",
            "event",
            "kind",
            "phase",
            "call_id",
            "duration_ms",
            "source",
            "method",
            "message",
            "type",
            "workspace_id",
            "tool",
            "status",
            "state",
            "agent_id",
            "summary",
            "id",
        ],
        "runtime.approvals" => &[
            "sequence",
            "time",
            "timestamp",
            "workspace_id",
            "request_id",
            "status",
            "decision",
            "event",
            "type",
            "kind",
        ],
        "runtime.executions" => &[
            "sequence",
            "time",
            "timestamp",
            "workspace_id",
            "execution_id",
            "status",
            "state",
            "event",
            "type",
            "kind",
        ],
        "runtime.completions" => &[
            "sequence",
            "time",
            "timestamp",
            "id",
            "name",
            "workspace_id",
            "completion_id",
            "status",
            "state",
            "event",
            "type",
            "kind",
        ],
        "runtime.tool_calls" => &[
            "sequence",
            "time",
            "timestamp",
            "phase",
            "method",
            "message",
            "workspace_id",
            "call_id",
            "duration_ms",
            "source",
            "tool",
            "status",
            "state",
            "agent_id",
            "event",
            "type",
            "kind",
        ],
        _ => return None,
    };
    let object = input.as_object()?;
    let mut output = Map::new();
    for field in fields {
        if let Some(value) = object.get(*field) {
            // A future Go event extension must not accidentally expose nested
            // private objects under a currently permitted field name.
            match value {
                Value::String(s) if s.len() <= 4096 => {
                    output.insert((*field).to_owned(), value.clone());
                }
                Value::Null | Value::Bool(_) | Value::Number(_) => {
                    output.insert((*field).to_owned(), value.clone());
                }
                _ => {}
            }
        }
    }
    if output.is_empty() {
        return None;
    }
    let result = Value::Object(output);
    (result.to_string().len() <= MAX_EVENT_BYTES).then_some(result)
}

#[derive(Clone, Default)]
pub struct OperatorReadModel(Arc<Mutex<Projection>>);

impl OperatorReadModel {
    pub fn snapshot(&self) -> OperatorState {
        self.0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .snapshot()
    }

    pub fn reset(&self) {
        *self
            .0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Projection::default();
    }

    pub fn follow(&self, client: Arc<DesktopProtocolClient>) -> tokio::task::JoinHandle<()> {
        let model = self.clone();
        let mut rx = client.stream_messages();
        tokio::spawn(async move {
            let mut subscriptions: HashMap<String, String> = HashMap::new();
            let mut pending: HashSet<String> = HashSet::new();
            let mut snapshot_limits: HashMap<String, usize> = HashMap::new();
            let mut retry_tick = tokio::time::interval(std::time::Duration::from_secs(3));
            retry_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tokio::select! {
                _ = retry_tick.tick() => {
                    for name in pending.clone() {
                        let limit = *snapshot_limits.get(&name).unwrap_or(&160);
                        if let Ok(new_id) = subscribe_fresh(&client, &name, limit).await {
                            subscriptions.insert(name.clone(), new_id);
                            pending.remove(&name);
                        }
                    }
                }
                received = rx.recv() => match received {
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
                        if !OPERATOR_STREAMS.contains(&name.as_str()) {
                            continue;
                        }
                        if pending.contains(&name) {
                            // A removed subscription must never be resurrected
                            // by a buffered event carrying its previous ID.
                            continue;
                        }
                        if let Some(existing) = subscriptions.get(&name) {
                            if existing != &id {
                                continue;
                            }
                        } else {
                            subscriptions.insert(name.clone(), id.clone());
                        }
                        let truncated = matches!(&message, StreamMessage::Batch { payload, .. } if payload.state_truncated);
                        let resync = truncated || matches!(&message, StreamMessage::Gap { payload, .. } if payload.resync_required);
                        let snapshot = matches!(&message, StreamMessage::Batch { payload, .. } if (payload.snapshot || payload.resync) && !payload.state_truncated);
                        model
                            .0
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner())
                            .apply(message);
                        if snapshot {
                            pending.remove(&name);
                        }
                        if resync {
                            if truncated {
                                let limit = snapshot_limits.entry(name.clone()).or_insert(160);
                                *limit = (*limit / 2).max(8);
                            }
                            subscriptions.remove(&name);
                            pending.insert(name.clone());
                            let _ = client.unsubscribe(&id).await;
                            // Retry on the bounded tick, not in a tight loop.
                            // Repeated truncated snapshots progressively lower
                            // the snapshot limit while retaining a visible gap.
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        model.reset();
                        pending.clear();
                        for (name, id) in subscriptions.clone() {
                            subscriptions.remove(&name);
                            pending.insert(name.clone());
                            let _ = client.unsubscribe(&id).await;
                            // Retry via the same bounded timer.
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }}
            }
        })
    }
}

async fn subscribe_fresh(
    client: &DesktopProtocolClient,
    name: &str,
    snapshot_limit: usize,
) -> Result<String, crate::protocol::ClientError> {
    client
        .subscribe(
            name.to_owned(),
            SubscribePayload {
                cursor: 0,
                snapshot_limit,
                workspace_id: String::new(),
            },
        )
        .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{EventBatchPayload, GapPayload};

    fn batch(name: &str, snapshot: bool, events: Vec<Value>) -> StreamMessage {
        StreamMessage::Batch {
            name: name.to_owned(),
            subscription_id: "sub_test".to_owned(),
            payload: EventBatchPayload {
                snapshot,
                resync: false,
                first_sequence: 1,
                last_sequence: 3,
                latest_sequence: 3,
                events,
                state: None,
                state_truncated: false,
            },
        }
    }

    #[test]
    fn public_activity_is_bounded_and_private_fields_are_removed() {
        let mut value = Projection::default();
        value.apply(batch("runtime.events", true, vec![
            serde_json::json!({"version":1,"sequence":1,"time":"now","event":"test","message":"allowed","arguments":"secret","result":"secret"}),
        ]));
        let stream = &value.snapshot().streams["runtime.events"];
        assert!(stream.synchronized);
        assert_eq!(stream.events.len(), 1);
        assert!(stream.events[0].get("arguments").is_none());
        assert!(stream.events[0].get("result").is_none());
        let nested = sanitize_event(
            "runtime.tool_calls",
            &serde_json::json!({
                "sequence": 5,
                "kind": "tool_call",
                "call_id": "call_123",
                "message": {"token": "hidden"},
                "raw": {"key": "hidden"},
                "status": "success",
                "source": "mcp",
                "duration_ms": 41,
            }),
        )
        .expect("safe public fields");
        assert!(nested.get("raw").is_none());
        assert!(nested.get("message").is_none());
        assert_eq!(nested["call_id"], "call_123");
        assert_eq!(nested["duration_ms"], 41);
        assert_eq!(nested["source"], "mcp");
        let completion = sanitize_event(
            "runtime.completions",
            &serde_json::json!({
                "sequence": 6,
                "id": "completion-event:abc",
                "name": "completion.accepted",
                "record": { "summary": "private nested content" },
            }),
        )
        .expect("public completion identifier");
        assert_eq!(completion["id"], "completion-event:abc");
        assert_eq!(completion["name"], "completion.accepted");
        assert!(completion.get("record").is_none());
        for i in 2..260 {
            value.apply(batch(
                "runtime.events",
                false,
                vec![serde_json::json!({"sequence":i,"event":"test"})],
            ));
        }
        assert_eq!(
            value.snapshot().streams["runtime.events"].events.len(),
            MAX_RETAINED_EVENTS
        );
    }

    #[test]
    fn stream_gap_invalidates_and_resyncs_without_reusing_stale_items() {
        let mut value = Projection::default();
        value.apply(batch(
            "runtime.events",
            true,
            vec![serde_json::json!({"sequence":1,"event":"old"})],
        ));
        value.apply(StreamMessage::Gap {
            name: "runtime.events".to_owned(),
            subscription_id: "sub_test".to_owned(),
            payload: GapPayload {
                reason: "overflow".to_owned(),
                requested_sequence: 1,
                dropped_sequence: 2,
                oldest_available_sequence: 3,
                latest_sequence: 4,
                resync_required: true,
            },
            error: None,
        });
        let gap = &value.snapshot().streams["runtime.events"];
        assert!(!gap.synchronized);
        assert!(gap.resync_required);
        assert_eq!(gap.gap_count, 1);
        assert!(gap.events.is_empty());
        value.apply(batch(
            "runtime.events",
            true,
            vec![serde_json::json!({"sequence":3,"event":"new"})],
        ));
        let restored = &value.snapshot().streams["runtime.events"];
        assert!(restored.synchronized);
        assert!(!restored.resync_required);
        assert_eq!(restored.events[0]["event"], "new");
        assert_eq!(restored.gap_count, 1);
    }
}
