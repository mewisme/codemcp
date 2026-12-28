//! Test doubles. Everything here is a labelled TEST DOUBLE, not product code.
#![allow(dead_code, missing_docs)]

use std::collections::VecDeque;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use codemcp_agent_runtime::*;
use codemcp_llm_api::{
    ApiError, CancellationToken, ContentBlock, ErrorClass, EventStream, Family, ModelClient,
    ModelInfo, Request, StopReason, StreamEvent, Usage,
};
use serde_json::{Value, json};

/// One scripted reply of [`ScriptedClient`].
pub enum Script {
    /// Stream exactly these events.
    Events(Vec<StreamEvent>),
    /// `stream()` itself fails.
    Fail(ApiError),
    /// Stream these events, then hang until the stream is dropped.
    Hang(Vec<StreamEvent>),
}

/// TEST DOUBLE: replays prepared replies and records every request.
pub struct ScriptedClient {
    scripts: Mutex<VecDeque<Script>>,
    pub requests: Mutex<Vec<Request>>,
}

impl ScriptedClient {
    pub fn new(scripts: Vec<Script>) -> Arc<Self> {
        Arc::new(Self {
            scripts: Mutex::new(scripts.into()),
            requests: Mutex::new(Vec::new()),
        })
    }

    pub fn request_count(&self) -> usize {
        self.requests.lock().unwrap().len()
    }

    pub fn request(&self, i: usize) -> Request {
        self.requests.lock().unwrap()[i].clone()
    }
}

#[async_trait]
impl ModelClient for ScriptedClient {
    fn family(&self) -> Family {
        Family::Anthropic
    }

    async fn stream(
        &self,
        req: &Request,
        _cancel: &CancellationToken,
    ) -> Result<EventStream, ApiError> {
        self.requests.lock().unwrap().push(req.clone());
        let script = self
            .scripts
            .lock()
            .unwrap()
            .pop_front()
            .expect("scripted client ran out of replies");
        let (events, hang) = match script {
            Script::Fail(e) => return Err(e),
            Script::Events(e) => (e, false),
            Script::Hang(e) => (e, true),
        };
        let (tx, rx) = tokio::sync::mpsc::channel(events.len() + 1);
        tokio::spawn(async move {
            for e in events {
                if tx.send(e).await.is_err() {
                    return;
                }
            }
            if hang {
                tx.closed().await;
            }
        });
        Ok(EventStream::from_receiver(rx))
    }

    async fn list_models(&self, _c: &CancellationToken) -> Result<Vec<ModelInfo>, ApiError> {
        Ok(Vec::new())
    }
}

pub fn usage(input: u64, output: u64) -> Usage {
    Usage {
        input,
        output,
        ..Usage::default()
    }
}

pub fn tool_use(index: usize, id: &str, name: &str, input: Value) -> Vec<StreamEvent> {
    vec![
        StreamEvent::ToolUseStart {
            index,
            id: id.into(),
            name: name.into(),
        },
        StreamEvent::ToolUseDone {
            index,
            id: id.into(),
            name: name.into(),
            input: input.clone(),
        },
        StreamEvent::BlockDone {
            index,
            block: ContentBlock::ToolUse {
                id: id.into(),
                name: name.into(),
                input,
                item_id: None,
            },
        },
    ]
}

/// A model turn that calls the given tools.
pub fn calls(list: &[(&str, &str, Value)]) -> Script {
    let mut ev = vec![StreamEvent::Start {
        id: None,
        model: None,
    }];
    for (i, (id, name, input)) in list.iter().enumerate() {
        ev.extend(tool_use(i, id, name, input.clone()));
    }
    ev.push(StreamEvent::Usage(usage(10, 5)));
    ev.push(StreamEvent::Done {
        stop_reason: StopReason::ToolUse,
    });
    Script::Events(ev)
}

/// A model turn with only text and no tool call.
pub fn text_turn(text: &str) -> Script {
    Script::Events(vec![
        StreamEvent::TextDelta {
            index: 0,
            text: text.into(),
        },
        StreamEvent::BlockDone {
            index: 0,
            block: ContentBlock::text(text),
        },
        StreamEvent::Usage(usage(10, 5)),
        StreamEvent::Done {
            stop_reason: StopReason::EndTurn,
        },
    ])
}

pub fn api_err(class: ErrorClass) -> ApiError {
    ApiError::new(class, "scripted failure")
}

/// Sink double recording everything.
#[derive(Default)]
pub struct RecSink {
    pub progress: Mutex<Vec<String>>,
    pub usage: Mutex<Vec<Usage>>,
    pub routed: Mutex<Vec<RouteLabel>>,
    pub events: Mutex<Vec<(String, String)>>,
    pub waits: Mutex<Vec<Option<Duration>>>,
}

impl RunSink for RecSink {
    fn progress(&self, line: &str) {
        self.progress.lock().unwrap().push(line.into());
    }
    fn usage(&self, u: &Usage, _l: Duration) {
        self.usage.lock().unwrap().push(*u);
    }
    fn routed(&self, r: &RouteLabel) {
        self.routed.lock().unwrap().push(r.clone());
    }
    fn waiting(&self, limit: Option<(&ApiError, Duration)>) {
        self.waits.lock().unwrap().push(limit.map(|(_, d)| d));
    }
    fn event(&self, kind: &str, note: &str) {
        self.events.lock().unwrap().push((kind.into(), note.into()));
    }
}

impl RecSink {
    pub fn event_kinds(&self, kind: &str) -> usize {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter(|(k, _)| k == kind)
            .count()
    }
}

/// How a scripted tool behaves.
#[derive(Clone)]
pub struct ToolDef {
    pub name: &'static str,
    pub effectful: bool,
    pub schema: Value,
    pub delay: Duration,
    pub result: ToolResult,
}

pub fn simple_schema() -> Value {
    json!({"type":"object","properties":{"path":{"type":"string"}},"required":["path"]})
}

impl ToolDef {
    pub fn new(name: &'static str, effectful: bool) -> Self {
        Self {
            name,
            effectful,
            schema: simple_schema(),
            delay: Duration::ZERO,
            result: ToolResult::Ok {
                content: format!("{name} done"),
                ends_run: false,
            },
        }
    }
    pub fn delay(mut self, ms: u64) -> Self {
        self.delay = Duration::from_millis(ms);
        self
    }
    pub fn result(mut self, r: ToolResult) -> Self {
        self.result = r;
        self
    }
}

/// TEST DOUBLE port: counts calls, concurrency and overlaps.
pub struct ScriptedPort {
    pub defs: Vec<ToolDef>,
    pub calls: Mutex<Vec<ToolCall>>,
    in_flight: AtomicUsize,
    pub max_in_flight: AtomicUsize,
    in_flight_effectful: AtomicUsize,
    pub effectful_overlap: AtomicUsize,
    pub on_call: Mutex<Option<Box<dyn Fn() + Send + Sync>>>,
}

impl ScriptedPort {
    pub fn new(defs: Vec<ToolDef>) -> Self {
        Self {
            defs,
            calls: Mutex::new(Vec::new()),
            in_flight: AtomicUsize::new(0),
            max_in_flight: AtomicUsize::new(0),
            in_flight_effectful: AtomicUsize::new(0),
            effectful_overlap: AtomicUsize::new(0),
            on_call: Mutex::new(None),
        }
    }
    pub fn call_names(&self) -> Vec<String> {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .map(|c| c.name.clone())
            .collect()
    }
}

#[async_trait]
impl ToolPort for ScriptedPort {
    fn tools(&self) -> Vec<ToolInfo> {
        self.defs
            .iter()
            .map(|d| ToolInfo {
                spec: codemcp_llm_api::ToolSpec {
                    name: d.name.into(),
                    description: "test tool".into(),
                    input_schema: d.schema.clone(),
                },
                effectful: d.effectful,
            })
            .collect()
    }

    async fn call(&self, call: ToolCall, cancel: &CancellationToken) -> ToolResult {
        let def = self
            .defs
            .iter()
            .find(|d| d.name == call.name)
            .unwrap()
            .clone();
        self.calls.lock().unwrap().push(call);
        if let Some(f) = self.on_call.lock().unwrap().as_ref() {
            f();
        }
        let now = self.in_flight.fetch_add(1, Ordering::SeqCst) + 1;
        self.max_in_flight.fetch_max(now, Ordering::SeqCst);
        if def.effectful {
            if self.in_flight_effectful.fetch_add(1, Ordering::SeqCst) > 0 || now > 1 {
                self.effectful_overlap.fetch_add(1, Ordering::SeqCst);
            }
        } else if self.in_flight_effectful.load(Ordering::SeqCst) > 0 {
            self.effectful_overlap.fetch_add(1, Ordering::SeqCst);
        }
        tokio::select! {
            _ = tokio::time::sleep(def.delay) => {}
            _ = cancel.cancelled() => {}
        }
        if def.effectful {
            self.in_flight_effectful.fetch_sub(1, Ordering::SeqCst);
        }
        self.in_flight.fetch_sub(1, Ordering::SeqCst);
        def.result
    }
}

pub fn fast_cfg() -> LoopConfig {
    LoopConfig {
        backoff_base: Duration::from_millis(1),
        backoff_cap: Duration::from_millis(4),
        ..LoopConfig::default()
    }
}

pub fn label(endpoint: &str) -> RouteLabel {
    RouteLabel {
        endpoint: endpoint.into(),
        account: "a".into(),
        model: "m".into(),
        effort: None,
    }
}

pub fn input(route: Arc<dyn RouteSource>) -> RunInput {
    RunInput {
        instructions: "system".into(),
        task: "do it".into(),
        checkpoint: None,
        route,
        budget: Budget::default(),
        effort: None,
        thinking: None,
        max_output_tokens: 1024,
        history: Vec::new(),
    }
}

pub fn static_route(client: Arc<ScriptedClient>, window: Option<u64>) -> Arc<dyn RouteSource> {
    Arc::new(StaticRoute::new(label("ep"), client, window))
}

pub fn complete_ok() -> ToolResult {
    ToolResult::Ok {
        content: "accepted".into(),
        ends_run: true,
    }
}
