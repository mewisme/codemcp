//! OpenAI Chat Completions adapter (`POST {base}/chat/completions`, `GET {base}/models`).
//!
//! Also fits OpenAI-compatible servers. Wire facts used (official documentation):
//! * `stream: true` with `stream_options.include_usage` yields `chat.completion.chunk` events,
//!   a final chunk with an empty `choices` array and `usage`, then `data: [DONE]`;
//! * tool calls stream as `delta.tool_calls[{index, id?, function{name?, arguments}}]`, the
//!   arguments being JSON text to concatenate per `index`;
//! * `finish_reason`: `stop`, `length`, `tool_calls`, `content_filter`;
//! * results go back as `{"role":"tool","tool_call_id",...}` messages that directly follow the
//!   assistant message carrying `tool_calls`;
//! * `reasoning_effort`, `max_completion_tokens`, `parallel_tool_calls` are plain body fields.
//!
//! Reasoning is not replayed on this family: [`ContentBlock::Thinking`] and
//! [`ContentBlock::Opaque`] blocks are dropped from the history sent.
//!
//! UNVERIFIED: `delta.reasoning_content` / `delta.reasoning` (compatible-server extensions,
//! surfaced as thinking deltas); `context_length` / `context_window` / `max_model_len` model
//! fields (compatible-server extensions); whether a given server accepts
//! `max_completion_tokens` (use [`OpenAiChat::with_max_tokens_field`] for `max_tokens`).

use std::collections::BTreeMap;

use async_trait::async_trait;
use serde_json::{Map, Value, json};
use tokio_util::sync::CancellationToken;

use crate::client::{Family, ModelClient};
use crate::config::Config;
use crate::error::{ApiError, Redactor};
use crate::sse::SseEvent;
use crate::transport::{Auth, Decoder, EventStream, Transport};
use crate::types::{
    ContentBlock, ImageSource, Message, ModelInfo, Request, Role, StopReason, StreamEvent,
    ToolChoice, Usage,
};

/// Client for an OpenAI Chat Completions endpoint.
pub struct OpenAiChat {
    t: Transport,
    max_tokens_field: String,
}

impl std::fmt::Debug for OpenAiChat {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("OpenAiChat")
    }
}

impl OpenAiChat {
    /// Validate `cfg` and build the client. No network access happens here.
    pub fn new(cfg: Config) -> Result<Self, ApiError> {
        Ok(Self {
            t: Transport::new(&cfg, Auth::Bearer)?,
            max_tokens_field: "max_completion_tokens".to_owned(),
        })
    }

    /// Name of the body field that carries [`Request::max_output_tokens`]
    /// (default `max_completion_tokens`; some compatible servers want `max_tokens`).
    #[must_use]
    pub fn with_max_tokens_field(mut self, field: impl Into<String>) -> Self {
        self.max_tokens_field = field.into();
        self
    }

    pub(crate) fn build_body(req: &Request, max_tokens_field: &str) -> Value {
        let mut body = Map::new();
        body.insert("model".into(), req.model.clone().into());
        body.insert("messages".into(), Value::Array(messages_json(req)));
        body.insert("stream".into(), true.into());
        body.insert("stream_options".into(), json!({"include_usage": true}));
        if !req.tools.is_empty() {
            let tools: Vec<Value> = req
                .tools
                .iter()
                .map(|t| {
                    json!({"type": "function", "function": {
                        "name": t.name,
                        "description": t.description,
                        "parameters": t.input_schema,
                    }})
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
                        ToolChoice::Tool { name } => {
                            json!({"type": "function", "function": {"name": name}})
                        }
                    },
                );
            }
            if let Some(p) = req.parallel_tool_calls {
                body.insert("parallel_tool_calls".into(), p.into());
            }
        }
        if let Some(n) = req.max_output_tokens {
            body.insert(max_tokens_field.to_owned(), n.into());
        }
        if let Some(t) = req.temperature {
            body.insert("temperature".into(), json!(t));
        }
        if let Some(e) = &req.effort {
            body.insert("reasoning_effort".into(), e.clone().into());
        }
        for (k, v) in &req.extra {
            if !matches!(k.as_str(), "model" | "messages" | "stream" | "tools") {
                body.insert(k.clone(), v.clone());
            }
        }
        Value::Object(body)
    }
}

/// Text of a tool result: text blocks joined by newlines, other blocks as a placeholder line
/// (the OpenAI families carry text only in tool results).
pub(crate) fn tool_result_text(content: &[ContentBlock]) -> String {
    let mut parts = Vec::with_capacity(content.len());
    for c in content {
        match c {
            ContentBlock::Text { text } => parts.push(text.clone()),
            ContentBlock::Image { media_type, .. } => parts.push(format!(
                "[{media_type} image omitted: tool results are text-only on this API family]"
            )),
            _ => {}
        }
    }
    parts.join("\n")
}

pub(crate) fn image_url(media_type: &str, source: &ImageSource) -> String {
    match source {
        ImageSource::Base64 { data } => format!("data:{media_type};base64,{data}"),
        ImageSource::Url { url } => url.clone(),
    }
}

fn messages_json(req: &Request) -> Vec<Value> {
    let mut out = Vec::new();
    if let Some(s) = req.system.as_deref().filter(|s| !s.is_empty()) {
        out.push(json!({"role": "system", "content": s}));
    }
    for m in &req.messages {
        match m.role {
            Role::Assistant => assistant_json(m, &mut out),
            Role::User => user_json(m, &mut out),
        }
    }
    out
}

fn assistant_json(m: &Message, out: &mut Vec<Value>) {
    let mut text = String::new();
    let mut calls = Vec::new();
    for b in &m.content {
        match b {
            ContentBlock::Text { text: t } => text.push_str(t),
            ContentBlock::ToolUse {
                id, name, input, ..
            } => calls.push(json!({
                "id": id,
                "type": "function",
                "function": {"name": name, "arguments": input.to_string()},
            })),
            _ => {}
        }
    }
    if text.is_empty() && calls.is_empty() {
        return;
    }
    let mut o = json!({"role": "assistant", "content": if text.is_empty() { Value::Null } else { text.into() }});
    if !calls.is_empty() {
        o["tool_calls"] = calls.into();
    }
    out.push(o);
}

fn user_json(m: &Message, out: &mut Vec<Value>) {
    let mut parts = Vec::new();
    // Tool messages must directly follow the assistant turn that made the calls.
    for b in &m.content {
        if let ContentBlock::ToolResult {
            tool_use_id,
            content,
            ..
        } = b
        {
            out.push(json!({
                "role": "tool",
                "tool_call_id": tool_use_id,
                "content": tool_result_text(content),
            }));
        }
    }
    let mut only_text = true;
    for b in &m.content {
        match b {
            ContentBlock::Text { text } if !text.is_empty() => {
                parts.push(json!({"type": "text", "text": text}));
            }
            ContentBlock::Image { media_type, source } => {
                only_text = false;
                parts.push(json!({"type": "image_url", "image_url": {"url": image_url(media_type, source)}}));
            }
            _ => {}
        }
    }
    if parts.is_empty() {
        return;
    }
    let content = if only_text {
        Value::String(
            parts
                .iter()
                .filter_map(|p| p["text"].as_str())
                .collect::<Vec<_>>()
                .join("\n"),
        )
    } else {
        Value::Array(parts)
    };
    out.push(json!({"role": "user", "content": content}));
}

#[async_trait]
impl ModelClient for OpenAiChat {
    fn family(&self) -> Family {
        Family::OpenAiChat
    }

    async fn stream(
        &self,
        req: &Request,
        cancel: &CancellationToken,
    ) -> Result<EventStream, ApiError> {
        let body = Self::build_body(req, &self.max_tokens_field);
        let resp = self
            .t
            .post_stream(self.t.url("/chat/completions"), &body, cancel)
            .await?;
        Ok(self
            .t
            .drive(resp, ChatDecoder::new(self.t.redactor().clone()), cancel))
    }

    async fn list_models(&self, cancel: &CancellationToken) -> Result<Vec<ModelInfo>, ApiError> {
        let v = self.t.get_json(self.t.url("/models"), cancel).await?;
        Ok(parse_models(&v))
    }
}

/// Parse an OpenAI-style `/models` answer. Unknown fields are ignored; nothing is invented:
/// capabilities stay unknown and limits are taken only from fields the server sent.
pub(crate) fn parse_models(v: &Value) -> Vec<ModelInfo> {
    let list = v
        .get("data")
        .and_then(Value::as_array)
        .or_else(|| v.as_array());
    let Some(list) = list else { return Vec::new() };
    list.iter()
        .filter_map(|m| {
            let id = m.get("id")?.as_str()?.to_owned();
            let name = m.get("name").and_then(Value::as_str).map(str::to_owned);
            let mut info = ModelInfo::discovered(id, name);
            let num = |keys: &[&str]| keys.iter().find_map(|k| m.get(*k).and_then(Value::as_u64));
            info.context_window = num(&["context_length", "context_window", "max_model_len"]);
            info.max_output = num(&["max_output_tokens", "max_completion_tokens"]);
            Some(info)
        })
        .collect()
}

/// Parse tool-call arguments. Empty text means "no arguments".
pub(crate) fn parse_tool_args(raw: &str) -> Result<Value, String> {
    if raw.trim().is_empty() {
        return Ok(json!({}));
    }
    match serde_json::from_str::<Value>(raw) {
        Ok(v) if v.is_object() => Ok(v),
        Ok(_) => Err("arguments are not a JSON object".to_owned()),
        Err(e) => Err(format!("arguments are not valid JSON: {e}")),
    }
}

struct ToolAcc {
    index: usize,
    id: String,
    name: String,
    args: String,
    started: bool,
}

struct ChatDecoder {
    redactor: Redactor,
    started: bool,
    next_index: usize,
    text: Option<(usize, String)>,
    thinking: Option<(usize, String)>,
    tools: BTreeMap<u64, ToolAcc>,
    blocks_flushed: bool,
    saw_tools: bool,
    finish: Option<StopReason>,
    usage: Usage,
    finished: bool,
}

impl ChatDecoder {
    fn new(redactor: Redactor) -> Self {
        Self {
            redactor,
            started: false,
            next_index: 0,
            text: None,
            thinking: None,
            tools: BTreeMap::new(),
            blocks_flushed: false,
            saw_tools: false,
            finish: None,
            usage: Usage::default(),
            finished: false,
        }
    }

    fn fail(&mut self, e: ApiError, out: &mut Vec<StreamEvent>) {
        self.finished = true;
        out.push(StreamEvent::Error(e));
    }

    fn alloc(&mut self) -> usize {
        let i = self.next_index;
        self.next_index += 1;
        i
    }

    fn delta(&mut self, d: &Value, out: &mut Vec<StreamEvent>) {
        let reasoning = d
            .get("reasoning_content")
            .or_else(|| d.get("reasoning"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        if let Some(r) = reasoning {
            let idx = match &self.thinking {
                Some((i, _)) => *i,
                None => {
                    let i = self.alloc();
                    self.thinking = Some((i, String::new()));
                    i
                }
            };
            if let Some((_, t)) = &mut self.thinking {
                t.push_str(r);
            }
            out.push(StreamEvent::ThinkingDelta {
                index: idx,
                text: r.to_owned(),
            });
        }
        let content = ["content", "refusal"]
            .iter()
            .filter_map(|k| d.get(*k).and_then(Value::as_str))
            .find(|s| !s.is_empty());
        if let Some(c) = content {
            let idx = match &self.text {
                Some((i, _)) => *i,
                None => {
                    let i = self.alloc();
                    self.text = Some((i, String::new()));
                    i
                }
            };
            if let Some((_, t)) = &mut self.text {
                t.push_str(c);
            }
            out.push(StreamEvent::TextDelta {
                index: idx,
                text: c.to_owned(),
            });
        }
        if let Some(calls) = d.get("tool_calls").and_then(Value::as_array) {
            for (pos, call) in calls.iter().enumerate() {
                let key = call
                    .get("index")
                    .and_then(Value::as_u64)
                    .unwrap_or(pos as u64);
                if !self.tools.contains_key(&key) {
                    let index = self.alloc();
                    self.tools.insert(
                        key,
                        ToolAcc {
                            index,
                            id: String::new(),
                            name: String::new(),
                            args: String::new(),
                            started: false,
                        },
                    );
                }
                let Some(acc) = self.tools.get_mut(&key) else {
                    continue;
                };
                if let Some(id) = call
                    .get("id")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    acc.id = id.to_owned();
                }
                let f = call.get("function");
                if let Some(n) = f.and_then(|f| f.get("name")).and_then(Value::as_str)
                    && !n.is_empty()
                {
                    acc.name.push_str(n);
                }
                if !acc.started && !acc.name.is_empty() {
                    if acc.id.is_empty() {
                        acc.id = format!("call_{}", acc.index);
                    }
                    acc.started = true;
                    out.push(StreamEvent::ToolUseStart {
                        index: acc.index,
                        id: acc.id.clone(),
                        name: acc.name.clone(),
                    });
                }
                if let Some(a) = f.and_then(|f| f.get("arguments")).and_then(Value::as_str)
                    && !a.is_empty()
                {
                    acc.args.push_str(a);
                    out.push(StreamEvent::ToolUseArgsDelta {
                        index: acc.index,
                        json: a.to_owned(),
                    });
                }
            }
        }
    }

    fn flush_blocks(&mut self, out: &mut Vec<StreamEvent>) {
        if self.blocks_flushed {
            return;
        }
        self.blocks_flushed = true;
        let mut done: Vec<(usize, StreamEvent, Vec<StreamEvent>)> = Vec::new();
        if let Some((index, text)) = self.thinking.take() {
            let block = ContentBlock::Thinking {
                text,
                signature: None,
                redacted: false,
            };
            done.push((index, StreamEvent::BlockDone { index, block }, Vec::new()));
        }
        if let Some((index, text)) = self.text.take() {
            let block = ContentBlock::Text { text };
            done.push((index, StreamEvent::BlockDone { index, block }, Vec::new()));
        }
        self.saw_tools |= !self.tools.is_empty();
        for acc in std::mem::take(&mut self.tools).into_values() {
            let ToolAcc {
                index,
                mut id,
                name,
                args,
                started,
            } = acc;
            if id.is_empty() {
                id = format!("call_{index}");
            }
            let mut pre = Vec::new();
            if !started {
                pre.push(StreamEvent::ToolUseStart {
                    index,
                    id: id.clone(),
                    name: name.clone(),
                });
            }
            let input = match parse_tool_args(&args) {
                Ok(input) => {
                    pre.push(StreamEvent::ToolUseDone {
                        index,
                        id: id.clone(),
                        name: name.clone(),
                        input: input.clone(),
                    });
                    input
                }
                Err(message) => {
                    pre.push(StreamEvent::ToolUseError {
                        index,
                        id: id.clone(),
                        name: name.clone(),
                        raw_arguments: args,
                        message,
                    });
                    json!({})
                }
            };
            let block = ContentBlock::ToolUse {
                id,
                name,
                input,
                item_id: None,
            };
            done.push((index, StreamEvent::BlockDone { index, block }, pre));
        }
        done.sort_by_key(|(i, _, _)| *i);
        for (_, ev, pre) in done {
            out.extend(pre);
            out.push(ev);
        }
    }

    fn finish_stream(&mut self, out: &mut Vec<StreamEvent>) {
        self.flush_blocks(out);
        self.finished = true;
        let mut stop = self.finish.take().unwrap_or(StopReason::EndTurn);
        // Some compatible servers answer `stop` for a turn that carries tool calls.
        if self.saw_tools && stop == StopReason::EndTurn {
            stop = StopReason::ToolUse;
        }
        out.push(StreamEvent::Done { stop_reason: stop });
    }

    fn merge_usage(&mut self, u: &Value) {
        let get = |p: &str| u.pointer(p).and_then(Value::as_u64);
        let prompt = get("/prompt_tokens").unwrap_or(0);
        let cached = get("/prompt_tokens_details/cached_tokens").unwrap_or(0);
        let written = get("/prompt_tokens_details/cache_write_tokens").unwrap_or(0);
        self.usage = Usage {
            input: prompt.saturating_sub(cached).saturating_sub(written),
            output: get("/completion_tokens").unwrap_or(0),
            cache_read: cached,
            cache_write: written,
            reasoning: get("/completion_tokens_details/reasoning_tokens").unwrap_or(0),
        };
    }
}

impl Decoder for ChatDecoder {
    fn on_event(&mut self, ev: &SseEvent, out: &mut Vec<StreamEvent>) {
        let data = ev.data.trim();
        if data == "[DONE]" {
            return self.finish_stream(out);
        }
        let v: Value = match serde_json::from_str(data) {
            Ok(v) => v,
            Err(e) => {
                return self.fail(
                    ApiError::protocol(format!("chunk is not valid JSON: {e}")),
                    out,
                );
            }
        };
        if let Some(err) = v.get("error").filter(|e| !e.is_null()) {
            let e = ApiError::from_stream_error(err, &self.redactor);
            return self.fail(e, out);
        }
        if !self.started {
            self.started = true;
            out.push(StreamEvent::Start {
                id: v.get("id").and_then(Value::as_str).map(str::to_owned),
                model: v.get("model").and_then(Value::as_str).map(str::to_owned),
            });
        }
        if let Some(choice) = v
            .get("choices")
            .and_then(Value::as_array)
            .and_then(|c| c.first())
        {
            if let Some(d) = choice.get("delta") {
                self.delta(d, out);
            }
            if let Some(fr) = choice.get("finish_reason").and_then(Value::as_str) {
                self.finish = Some(match fr {
                    "stop" => StopReason::EndTurn,
                    "length" => StopReason::MaxTokens,
                    "tool_calls" | "function_call" => StopReason::ToolUse,
                    "content_filter" => StopReason::ContentFilter,
                    other => StopReason::Other(other.to_owned()),
                });
                self.flush_blocks(out);
            }
        }
        if let Some(u) = v.get("usage").filter(|u| u.is_object()) {
            self.merge_usage(u);
            out.push(StreamEvent::Usage(self.usage));
        }
    }

    fn on_eof(&mut self, out: &mut Vec<StreamEvent>) {
        if self.finished {
            return;
        }
        if self.finish.is_some() {
            // The server closed cleanly after the finish chunk without `[DONE]`.
            self.finish_stream(out);
        } else {
            self.fail(
                ApiError::protocol("stream ended before a finish_reason or [DONE]"),
                out,
            );
        }
    }

    fn finished(&self) -> bool {
        self.finished
    }
}
