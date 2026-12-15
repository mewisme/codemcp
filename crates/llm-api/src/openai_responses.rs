//! OpenAI Responses API adapter (`POST {base}/responses`, `GET {base}/models`).
//!
//! Wire facts used (official documentation):
//! * typed SSE events: `response.created`, `response.output_item.added|done`,
//!   `response.output_text.delta`, `response.function_call_arguments.delta|done`,
//!   `response.reasoning_summary_text.delta`, `response.completed|incomplete|failed`, `error`;
//! * a `function_call` output item carries `id` (`fc_...`), `call_id`, `name` and JSON text
//!   `arguments`; its result goes back as `{"type":"function_call_output","call_id","output"}`;
//! * stateless operation (`store: false`, the default this adapter sends): reasoning items in
//!   `output` carry `encrypted_content` by default and every output item of a turn must be
//!   passed back, in order, with the next input;
//! * `reasoning.effort` carries the effort level, `reasoning.summary` the summary mode;
//! * usage: `input_tokens` (includes cached), `output_tokens`, `*_details.cached_tokens`,
//!   `output_tokens_details.reasoning_tokens`.
//!
//! Replay: reasoning items and any unmodelled output item become [`ContentBlock::Opaque`]
//! (family `openai_responses`, JSON exactly as received) and are sent back verbatim; function
//! calls come back as [`ContentBlock::ToolUse`] with their `item_id`; assistant text comes back
//! as an assistant message without its item id.
//!
//! UNVERIFIED: whether the API accepts a replayed reasoning item followed by an assistant
//! message that lost its `msg_...` id; the default of a function tool's `strict` flag (this
//! adapter always sends `strict: false` so arbitrary JSON Schemas are accepted).

use std::collections::HashMap;

use async_trait::async_trait;
use serde_json::{Map, Value, json};
use tokio_util::sync::CancellationToken;

use crate::client::{Family, ModelClient};
use crate::config::Config;
use crate::error::{ApiError, Redactor};
use crate::openai_chat::{image_url, parse_models, parse_tool_args, tool_result_text};
use crate::sse::SseEvent;
use crate::transport::{Auth, Decoder, EventStream, Transport};
use crate::types::{
    ContentBlock, ModelInfo, Request, Role, StopReason, StreamEvent, ToolChoice, Usage,
};

/// Client for the OpenAI Responses API.
pub struct OpenAiResponses {
    t: Transport,
}

impl std::fmt::Debug for OpenAiResponses {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("OpenAiResponses")
    }
}

impl OpenAiResponses {
    /// Validate `cfg` and build the client. No network access happens here.
    pub fn new(cfg: Config) -> Result<Self, ApiError> {
        Ok(Self {
            t: Transport::new(&cfg, Auth::Bearer)?,
        })
    }

    pub(crate) fn build_body(req: &Request) -> Value {
        let mut body = Map::new();
        body.insert("model".into(), req.model.clone().into());
        body.insert("input".into(), Value::Array(input_json(req)));
        body.insert("stream".into(), true.into());
        body.insert("store".into(), false.into());
        if let Some(s) = req.system.as_deref().filter(|s| !s.is_empty()) {
            body.insert("instructions".into(), s.into());
        }
        if !req.tools.is_empty() {
            let tools: Vec<Value> = req
                .tools
                .iter()
                .map(|t| {
                    json!({
                        "type": "function",
                        "name": t.name,
                        "description": t.description,
                        "parameters": t.input_schema,
                        "strict": false,
                    })
                })
                .collect();
            body.insert("tools".into(), tools.into());
            if let Some(tc) = &req.tool_choice {
                body.insert(
                    "tool_choice".into(),
                    match tc {
                        ToolChoice::Auto => "auto".into(),
                        ToolChoice::Any => "required".into(),
                        ToolChoice::None => "none".into(),
                        ToolChoice::Tool { name } => json!({"type": "function", "name": name}),
                    },
                );
            }
            if let Some(p) = req.parallel_tool_calls {
                body.insert("parallel_tool_calls".into(), p.into());
            }
        }
        if let Some(n) = req.max_output_tokens {
            body.insert("max_output_tokens".into(), n.into());
        }
        if let Some(t) = req.temperature {
            body.insert("temperature".into(), json!(t));
        }
        let summary = req.thinking.as_ref().and_then(|t| t.display.clone());
        if req.effort.is_some() || summary.is_some() {
            let mut r = Map::new();
            if let Some(e) = &req.effort {
                r.insert("effort".into(), e.clone().into());
            }
            if let Some(s) = summary {
                r.insert("summary".into(), s.into());
            }
            body.insert("reasoning".into(), Value::Object(r));
        }
        for (k, v) in &req.extra {
            if !matches!(k.as_str(), "model" | "input" | "stream" | "tools") {
                body.insert(k.clone(), v.clone());
            }
        }
        Value::Object(body)
    }
}

fn input_json(req: &Request) -> Vec<Value> {
    let mut out = Vec::new();
    for m in &req.messages {
        match m.role {
            Role::Assistant => {
                let mut text = String::new();
                let flush = |text: &mut String, out: &mut Vec<Value>| {
                    if !text.is_empty() {
                        out.push(json!({"role": "assistant", "content": std::mem::take(text)}));
                    }
                };
                for b in &m.content {
                    match b {
                        ContentBlock::Text { text: t } => text.push_str(t),
                        ContentBlock::Opaque { family, json }
                            if family == Family::OpenAiResponses.as_str() =>
                        {
                            flush(&mut text, &mut out);
                            out.push(json.clone());
                        }
                        ContentBlock::ToolUse {
                            id,
                            name,
                            input,
                            item_id,
                        } => {
                            flush(&mut text, &mut out);
                            let mut o = json!({
                                "type": "function_call",
                                "call_id": id,
                                "name": name,
                                "arguments": input.to_string(),
                            });
                            if let Some(item) = item_id {
                                o["id"] = item.clone().into();
                            }
                            out.push(o);
                        }
                        _ => {}
                    }
                }
                flush(&mut text, &mut out);
            }
            Role::User => {
                for b in &m.content {
                    if let ContentBlock::ToolResult {
                        tool_use_id,
                        content,
                        ..
                    } = b
                    {
                        out.push(json!({
                            "type": "function_call_output",
                            "call_id": tool_use_id,
                            "output": tool_result_text(content),
                        }));
                    }
                }
                let parts: Vec<Value> = m
                    .content
                    .iter()
                    .filter_map(|b| match b {
                        ContentBlock::Text { text } if !text.is_empty() => {
                            Some(json!({"type": "input_text", "text": text}))
                        }
                        ContentBlock::Image { media_type, source } => Some(json!({
                            "type": "input_image",
                            "image_url": image_url(media_type, source),
                        })),
                        _ => None,
                    })
                    .collect();
                if !parts.is_empty() {
                    out.push(json!({"role": "user", "content": parts}));
                }
            }
        }
    }
    out
}

#[async_trait]
impl ModelClient for OpenAiResponses {
    fn family(&self) -> Family {
        Family::OpenAiResponses
    }

    async fn stream(
        &self,
        req: &Request,
        cancel: &CancellationToken,
    ) -> Result<EventStream, ApiError> {
        let body = Self::build_body(req);
        let resp = self
            .t
            .post_stream(self.t.url("/responses"), &body, cancel)
            .await?;
        Ok(self.t.drive(
            resp,
            ResponsesDecoder::new(self.t.redactor().clone()),
            cancel,
        ))
    }

    async fn list_models(&self, cancel: &CancellationToken) -> Result<Vec<ModelInfo>, ApiError> {
        let v = self.t.get_json(self.t.url("/models"), cancel).await?;
        Ok(parse_models(&v))
    }
}

struct Item {
    index: usize,
    call_id: String,
    name: String,
    args: String,
    done: bool,
}

struct ResponsesDecoder {
    redactor: Redactor,
    next_index: usize,
    items: HashMap<u64, Item>,
    saw_tools: bool,
    usage: Usage,
    finished: bool,
}

impl ResponsesDecoder {
    fn new(redactor: Redactor) -> Self {
        Self {
            redactor,
            next_index: 0,
            items: HashMap::new(),
            saw_tools: false,
            usage: Usage::default(),
            finished: false,
        }
    }

    fn fail(&mut self, e: ApiError, out: &mut Vec<StreamEvent>) {
        self.finished = true;
        out.push(StreamEvent::Error(e));
    }

    /// The item at `output_index`, created on first sight.
    fn item(&mut self, key: u64) -> &mut Item {
        let next = &mut self.next_index;
        self.items.entry(key).or_insert_with(|| {
            let index = *next;
            *next += 1;
            Item {
                index,
                call_id: String::new(),
                name: String::new(),
                args: String::new(),
                done: false,
            }
        })
    }

    fn added(&mut self, key: u64, item: &Value, out: &mut Vec<StreamEvent>) {
        let is_call = item.get("type").and_then(Value::as_str) == Some("function_call");
        let it = self.item(key);
        if is_call {
            it.call_id = str_of(item, "call_id");
            it.name = str_of(item, "name");
            out.push(StreamEvent::ToolUseStart {
                index: it.index,
                id: it.call_id.clone(),
                name: it.name.clone(),
            });
        }
    }

    fn item_done(&mut self, key: u64, item: &Value, out: &mut Vec<StreamEvent>) {
        let kind = item.get("type").and_then(Value::as_str).unwrap_or_default();
        let it = self.item(key);
        if it.done {
            return;
        }
        it.done = true;
        let index = it.index;
        let block = match kind {
            "function_call" => {
                let id = non_empty(str_of(item, "call_id")).unwrap_or_else(|| it.call_id.clone());
                let name = non_empty(str_of(item, "name")).unwrap_or_else(|| it.name.clone());
                let args = non_empty(str_of(item, "arguments")).unwrap_or_else(|| it.args.clone());
                self.saw_tools = true;
                let input = match parse_tool_args(&args) {
                    Ok(input) => {
                        out.push(StreamEvent::ToolUseDone {
                            index,
                            id: id.clone(),
                            name: name.clone(),
                            input: input.clone(),
                        });
                        input
                    }
                    Err(message) => {
                        out.push(StreamEvent::ToolUseError {
                            index,
                            id: id.clone(),
                            name: name.clone(),
                            raw_arguments: args,
                            message,
                        });
                        json!({})
                    }
                };
                ContentBlock::ToolUse {
                    id,
                    name,
                    input,
                    item_id: non_empty(str_of(item, "id")),
                }
            }
            "message" => {
                let text: String = item
                    .get("content")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(|p| {
                        p.get("text")
                            .or_else(|| p.get("refusal"))
                            .and_then(Value::as_str)
                    })
                    .collect();
                if text.is_empty() {
                    return;
                }
                ContentBlock::Text { text }
            }
            _ => ContentBlock::Opaque {
                family: Family::OpenAiResponses.as_str().to_owned(),
                json: item.clone(),
            },
        };
        out.push(StreamEvent::BlockDone { index, block });
    }

    fn merge_usage(&mut self, u: &Value) {
        let get = |p: &str| u.pointer(p).and_then(Value::as_u64).unwrap_or(0);
        let cached = get("/input_tokens_details/cached_tokens");
        let written = get("/input_tokens_details/cache_write_tokens");
        self.usage = Usage {
            input: get("/input_tokens")
                .saturating_sub(cached)
                .saturating_sub(written),
            output: get("/output_tokens"),
            cache_read: cached,
            cache_write: written,
            reasoning: get("/output_tokens_details/reasoning_tokens"),
        };
    }

    /// `response.completed` / `response.incomplete`.
    fn terminal(&mut self, resp: &Value, incomplete: bool, out: &mut Vec<StreamEvent>) {
        // Items that never got an `output_item.done` (truncated output) come from `output`.
        let pending: Vec<u64> = self
            .items
            .iter()
            .filter(|(_, i)| !i.done)
            .map(|(k, _)| *k)
            .collect();
        if let Some(output) = resp.get("output").and_then(Value::as_array) {
            for key in pending {
                if let Some(item) = output.get(key as usize) {
                    self.item_done(key, item, out);
                }
            }
        }
        if let Some(u) = resp.get("usage").filter(|u| u.is_object()) {
            self.merge_usage(u);
            out.push(StreamEvent::Usage(self.usage));
        }
        let stop_reason = if incomplete {
            match resp
                .pointer("/incomplete_details/reason")
                .and_then(Value::as_str)
            {
                Some("max_output_tokens") => StopReason::MaxTokens,
                Some("content_filter") => StopReason::ContentFilter,
                Some(other) => StopReason::Other(other.to_owned()),
                None => StopReason::Other("incomplete".to_owned()),
            }
        } else if self.saw_tools {
            StopReason::ToolUse
        } else {
            StopReason::EndTurn
        };
        self.finished = true;
        out.push(StreamEvent::Done { stop_reason });
    }

    fn failure(&mut self, code: Option<&str>, message: Option<&str>, out: &mut Vec<StreamEvent>) {
        let err = json!({
            "type": code.unwrap_or("server_error"),
            "code": code,
            "message": message.unwrap_or("response failed"),
        });
        let e = ApiError::from_stream_error(&err, &self.redactor);
        self.fail(e, out);
    }
}

fn str_of(v: &Value, k: &str) -> String {
    v.get(k)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned()
}

fn non_empty(s: String) -> Option<String> {
    (!s.is_empty()).then_some(s)
}

impl Decoder for ResponsesDecoder {
    fn on_event(&mut self, ev: &SseEvent, out: &mut Vec<StreamEvent>) {
        let data = ev.data.trim();
        if data == "[DONE]" {
            return;
        }
        let v: Value = match serde_json::from_str(data) {
            Ok(v) => v,
            Err(e) => {
                return self.fail(
                    ApiError::protocol(format!("event is not valid JSON: {e}")),
                    out,
                );
            }
        };
        let kind = v
            .get("type")
            .and_then(Value::as_str)
            .or(ev.event.as_deref())
            .unwrap_or_default();
        let key = v.get("output_index").and_then(Value::as_u64).unwrap_or(0);
        let delta = v.get("delta").and_then(Value::as_str).unwrap_or_default();
        match kind {
            "response.created" => {
                let r = v.get("response").unwrap_or(&Value::Null);
                out.push(StreamEvent::Start {
                    id: r.get("id").and_then(Value::as_str).map(str::to_owned),
                    model: r.get("model").and_then(Value::as_str).map(str::to_owned),
                });
            }
            "response.output_item.added" => {
                if let Some(item) = v.get("item") {
                    self.added(key, item, out);
                }
            }
            "response.output_text.delta" | "response.refusal.delta" => {
                let index = self.item(key).index;
                out.push(StreamEvent::TextDelta {
                    index,
                    text: delta.to_owned(),
                });
            }
            "response.reasoning_summary_text.delta" | "response.reasoning_text.delta" => {
                let index = self.item(key).index;
                out.push(StreamEvent::ThinkingDelta {
                    index,
                    text: delta.to_owned(),
                });
            }
            "response.function_call_arguments.delta" => {
                let it = self.item(key);
                it.args.push_str(delta);
                out.push(StreamEvent::ToolUseArgsDelta {
                    index: it.index,
                    json: delta.to_owned(),
                });
            }
            "response.function_call_arguments.done" => {
                if let Some(a) = v.get("arguments").and_then(Value::as_str) {
                    self.item(key).args = a.to_owned();
                }
            }
            "response.output_item.done" => {
                if let Some(item) = v.get("item") {
                    self.item_done(key, item, out);
                }
            }
            "response.completed" => {
                let r = v.get("response").cloned().unwrap_or(Value::Null);
                self.terminal(&r, false, out);
            }
            "response.incomplete" => {
                let r = v.get("response").cloned().unwrap_or(Value::Null);
                self.terminal(&r, true, out);
            }
            "response.failed" => {
                let e = v.pointer("/response/error");
                let code = e.and_then(|e| e.get("code")).and_then(Value::as_str);
                let msg = e.and_then(|e| e.get("message")).and_then(Value::as_str);
                self.failure(code, msg, out);
            }
            "error" => {
                let code = v.get("code").and_then(Value::as_str);
                let msg = v.get("message").and_then(Value::as_str);
                self.failure(code, msg, out);
            }
            _ => {}
        }
    }

    fn on_eof(&mut self, out: &mut Vec<StreamEvent>) {
        if !self.finished {
            self.fail(
                ApiError::protocol("stream ended before response.completed"),
                out,
            );
        }
    }

    fn finished(&self) -> bool {
        self.finished
    }
}
