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
//! Reasoning is not replayed on this family: [`ContentBlock::Thinking`] blocks are dropped from
//! the history sent. Hosts that deviate from the shared wire format have a [`ChatDialect`].
//!
//! UNVERIFIED: `delta.reasoning_content` / `delta.reasoning` (compatible-server extensions,
//! surfaced as thinking deltas); `context_length` / `context_window` / `max_model_len` model
//! fields (compatible-server extensions); whether a given server accepts
//! `max_completion_tokens`.

use std::borrow::Cow;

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

/// What a host does differently from the OpenAI wire format.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChatDialect {
    /// The OpenAI format.
    Standard,
    /// Gemini's compatible API: a tool call carries `extra_content.google.thought_signature`,
    /// and Gemini 3 and later answer 400 when the first call of a turn comes back without it.
    Google,
    /// Mistral: unknown request fields are refused (`max_tokens` instead of
    /// `max_completion_tokens`, no `stream_options`; usage comes with the last chunk anyway), a
    /// tool call id is exactly nine letters or digits, and content may be a list of chunks.
    Mistral,
}

impl ChatDialect {
    fn of_host(host: Option<&str>) -> Self {
        match host {
            Some("generativelanguage.googleapis.com") => Self::Google,
            Some("api.mistral.ai") => Self::Mistral,
            _ => Self::Standard,
        }
    }

    fn call_id(self, id: &str) -> Cow<'_, str> {
        if self != Self::Mistral || (id.len() == 9 && id.bytes().all(|b| b.is_ascii_alphanumeric()))
        {
            return Cow::Borrowed(id);
        }
        // An id another provider gave (the history moved here): a stable FNV-1a hash of it, so a
        // call and its result still match.
        let mut h = id.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |h, b| {
            (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3)
        });
        let mut out = String::with_capacity(9);
        for _ in 0..9 {
            out.push(char::from(
                b"0123456789abcdefghijklmnopqrstuvwxyz"[(h % 36) as usize],
            ));
            h /= 36;
        }
        Cow::Owned(out)
    }
}

/// Documented value for a call that Gemini did not generate itself.
const FOREIGN_CALL_SIGNATURE: &str = "skip_thought_signature_validator";
/// Key of the [`ContentBlock::Opaque`] item holding the `extra_content` of a Gemini turn by call id.
const TOOL_EXTRA: &str = "tool_extra_content";

/// Client for an OpenAI Chat Completions endpoint.
pub struct OpenAiChat {
    t: Transport,
    dialect: ChatDialect,
}

impl std::fmt::Debug for OpenAiChat {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("OpenAiChat")
    }
}

impl OpenAiChat {
    /// Validate `cfg` and build the client. No network access happens here.
    pub fn new(cfg: Config) -> Result<Self, ApiError> {
        let t = Transport::new(&cfg, Auth::Bearer)?;
        let dialect = ChatDialect::of_host(t.url("").host_str());
        Ok(Self { t, dialect })
    }

    /// Speak `dialect` instead of the one known for the host (a proxy in front of a provider).
    #[must_use]
    pub fn with_dialect(mut self, dialect: ChatDialect) -> Self {
        self.dialect = dialect;
        self
    }

    pub(crate) fn build_body(req: &Request, dialect: ChatDialect) -> Value {
        let mut body = Map::new();
        body.insert("model".into(), req.model.clone().into());
        body.insert("messages".into(), Value::Array(messages_json(req, dialect)));
        body.insert("stream".into(), true.into());
        if dialect != ChatDialect::Mistral {
            body.insert("stream_options".into(), json!({"include_usage": true}));
        }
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
            let field = match dialect {
                ChatDialect::Mistral => "max_tokens",
                ChatDialect::Standard | ChatDialect::Google => "max_completion_tokens",
            };
            body.insert(field.into(), n.into());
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

fn messages_json(req: &Request, dialect: ChatDialect) -> Vec<Value> {
    let mut out = Vec::new();
    if let Some(s) = req.system.as_deref().filter(|s| !s.is_empty()) {
        out.push(json!({"role": "system", "content": s}));
    }
    for m in &req.messages {
        match m.role {
            Role::Assistant => assistant_json(m, dialect, &mut out),
            Role::User => user_json(m, dialect, &mut out),
        }
    }
    out
}

fn assistant_json(m: &Message, dialect: ChatDialect, out: &mut Vec<Value>) {
    let mut text = String::new();
    let mut calls = Vec::new();
    // `None`: the turn was not produced by this dialect.
    let extra = m.content.iter().find_map(|b| match b {
        ContentBlock::Opaque { family, json }
            if dialect == ChatDialect::Google && family == Family::OpenAiChat.as_str() =>
        {
            json.get(TOOL_EXTRA)
        }
        _ => None,
    });
    for b in &m.content {
        match b {
            ContentBlock::Text { text: t } => text.push_str(t),
            ContentBlock::ToolUse {
                id, name, input, ..
            } => {
                let mut call = json!({
                    "id": dialect.call_id(id),
                    "type": "function",
                    "function": {"name": name, "arguments": input.to_string()},
                });
                if let Some(x) = extra.and_then(|e| e.get(id)) {
                    call["extra_content"] = x.clone();
                } else if dialect == ChatDialect::Google && extra.is_none() && calls.is_empty() {
                    call["extra_content"] =
                        json!({"google": {"thought_signature": FOREIGN_CALL_SIGNATURE}});
                }
                calls.push(call);
            }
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

fn user_json(m: &Message, dialect: ChatDialect, out: &mut Vec<Value>) {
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
                "tool_call_id": dialect.call_id(tool_use_id),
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
        let body = Self::build_body(req, self.dialect);
        let resp = self
            .t
            .post_stream(self.t.url("/chat/completions"), &body, cancel)
            .await?;
        let decoder = ChatDecoder::new(self.t.redactor().clone(), self.dialect);
        Ok(self.t.drive(resp, decoder, cancel))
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
            info.context_window = num(&[
                "context_length",
                "context_window",
                "max_model_len",
                "max_context_length",
            ]);
            info.max_output = num(&["max_output_tokens", "max_completion_tokens"]);
            // Mistral reports what each model can do.
            let can = |k: &str| {
                m.get("capabilities")
                    .and_then(|c| c.get(k))
                    .and_then(Value::as_bool)
            };
            info.capabilities.tools = can("function_calling");
            info.capabilities.vision = can("vision");
            info.capabilities.thinking = can("reasoning");
            openrouter_fields(m, &mut info);
            listed_efforts(m, &mut info);
            Some(info)
        })
        .collect()
}

/// The strings of a JSON array; `None` when `v` is not an array.
fn strings(v: Option<&Value>) -> Option<Vec<String>> {
    v.and_then(Value::as_array).map(|a| {
        a.iter()
            .filter_map(|x| x.as_str().map(str::to_owned))
            .collect()
    })
}

/// The effort levels a model record enumerates, in the provider's documented field: OpenRouter's
/// `reasoning.supported_efforts`, xAI's `capabilities.reasoning_effort` or DeepSeek's `effort.supported_levels`.
fn listed_efforts(m: &Value, info: &mut ModelInfo) {
    let levels = [
        ("reasoning", "supported_efforts"),
        ("capabilities", "reasoning_effort"),
        ("effort", "supported_levels"),
    ]
    .into_iter()
    .find_map(|(o, k)| strings(m.get(o).and_then(|o| o.get(k))).filter(|l| !l.is_empty()));
    if let Some(levels) = levels {
        let caps = &mut info.capabilities;
        caps.thinking = Some(true);
        caps.effort = Some(true);
        caps.effort_levels = Some(levels);
    }
}

/// OpenRouter's model records state their parameters, input kinds (DeepSeek states these at the top level) and
/// output limit. Servers that send none of these fields leave everything as it was.
fn openrouter_fields(m: &Value, info: &mut ModelInfo) {
    let caps = &mut info.capabilities;
    if let Some(p) = strings(m.get("supported_parameters")) {
        let has = |k: &str| p.iter().any(|x| x == k);
        caps.tools = Some(has("tools"));
        if !has("reasoning") && !has("reasoning_effort") {
            caps.effort = Some(false);
        }
    }
    let modalities = m
        .get("architecture")
        .and_then(|a| a.get("input_modalities"))
        .or_else(|| m.get("input_modalities"));
    if let Some(i) = strings(modalities) {
        caps.vision = Some(i.iter().any(|x| x == "image"));
    }
    if info.max_output.is_none() {
        info.max_output = m
            .get("top_provider")
            .and_then(|t| t.get("max_completion_tokens"))
            .and_then(Value::as_u64);
    }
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
    /// `index` on the wire; not unique, see [`ChatDecoder::tool_call`].
    key: u64,
    extra: Option<Value>,
    index: usize,
    id: String,
    name: String,
    args: String,
    started: bool,
}

struct ChatDecoder {
    redactor: Redactor,
    dialect: ChatDialect,
    started: bool,
    next_index: usize,
    text: Option<(usize, String)>,
    thinking: Option<(usize, String)>,
    tools: Vec<ToolAcc>,
    blocks_flushed: bool,
    saw_tools: bool,
    finish: Option<StopReason>,
    usage: Usage,
    finished: bool,
}

impl ChatDecoder {
    fn new(redactor: Redactor, dialect: ChatDialect) -> Self {
        Self {
            redactor,
            dialect,
            started: false,
            next_index: 0,
            text: None,
            thinking: None,
            tools: Vec::new(),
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

    fn push_thinking(&mut self, r: &str, out: &mut Vec<StreamEvent>) {
        if r.is_empty() {
            return;
        }
        let (index, mut text) = match self.thinking.take() {
            Some(open) => open,
            None => (self.alloc(), String::new()),
        };
        text.push_str(r);
        self.thinking = Some((index, text));
        out.push(StreamEvent::ThinkingDelta {
            index,
            text: r.to_owned(),
        });
    }

    fn push_text(&mut self, c: &str, out: &mut Vec<StreamEvent>) {
        if c.is_empty() {
            return;
        }
        let (index, mut text) = match self.text.take() {
            Some(open) => open,
            None => (self.alloc(), String::new()),
        };
        text.push_str(c);
        self.text = Some((index, text));
        out.push(StreamEvent::TextDelta {
            index,
            text: c.to_owned(),
        });
    }

    fn delta(&mut self, d: &Value, out: &mut Vec<StreamEvent>) {
        let reasoning = d
            .get("reasoning_content")
            .or_else(|| d.get("reasoning"))
            .and_then(Value::as_str);
        if let Some(r) = reasoning {
            self.push_thinking(r, out);
        }
        if let Some(chunks) = d.get("content").and_then(Value::as_array) {
            for chunk in chunks {
                match chunk.get("type").and_then(Value::as_str) {
                    Some("text") => {
                        self.push_text(chunk["text"].as_str().unwrap_or_default(), out);
                    }
                    Some("thinking") => {
                        for part in chunk["thinking"].as_array().into_iter().flatten() {
                            self.push_thinking(part["text"].as_str().unwrap_or_default(), out);
                        }
                    }
                    _ => {}
                }
            }
        }
        let content = ["content", "refusal"]
            .iter()
            .filter_map(|k| d.get(*k).and_then(Value::as_str))
            .find(|s| !s.is_empty());
        if let Some(c) = content {
            self.push_text(c, out);
        }
        if let Some(calls) = d.get("tool_calls").and_then(Value::as_array) {
            for (pos, call) in calls.iter().enumerate() {
                self.tool_call(pos, call, out);
            }
        }
    }

    fn tool_call(&mut self, pos: usize, call: &Value, out: &mut Vec<StreamEvent>) {
        let key = call
            .get("index")
            .and_then(Value::as_u64)
            .unwrap_or(pos as u64);
        let id = call.get("id").and_then(Value::as_str).unwrap_or_default();
        let f = call.get("function");
        let name = f
            .and_then(|f| f.get("name"))
            .and_then(Value::as_str)
            .unwrap_or_default();
        // Gemini may send every parallel call with index 0: a named call with another id is a new
        // call, not more of the one that is open.
        let open = self.tools.iter().rposition(|t| {
            t.key == key && !(t.started && !id.is_empty() && !name.is_empty() && t.id != id)
        });
        let at = match open {
            Some(at) => at,
            None => {
                let index = self.alloc();
                self.tools.push(ToolAcc {
                    key,
                    extra: None,
                    index,
                    id: String::new(),
                    name: String::new(),
                    args: String::new(),
                    started: false,
                });
                self.tools.len() - 1
            }
        };
        let acc = &mut self.tools[at];
        // Some servers send the id and the whole name again with every piece of the arguments.
        let repeated = !id.is_empty() && acc.id == id && acc.name == name;
        if !id.is_empty() {
            acc.id = id.to_owned();
        }
        if self.dialect == ChatDialect::Google
            && let Some(x) = call.get("extra_content").filter(|x| x.is_object())
        {
            acc.extra = Some(x.clone());
        }
        if !repeated {
            acc.name.push_str(name);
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
        let mut extras = Map::new();
        for acc in std::mem::take(&mut self.tools) {
            let ToolAcc {
                key: _,
                extra,
                index,
                mut id,
                name,
                args,
                started,
            } = acc;
            if id.is_empty() {
                id = format!("call_{index}");
            }
            if let Some(x) = extra {
                extras.insert(id.clone(), x);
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
        // Kept even when empty: it marks the turn as Gemini's own, so replay adds no signature.
        if self.saw_tools && self.dialect == ChatDialect::Google {
            let index = self.alloc();
            let block = ContentBlock::Opaque {
                family: Family::OpenAiChat.as_str().to_owned(),
                json: json!({ TOOL_EXTRA: extras }),
            };
            done.push((index, StreamEvent::BlockDone { index, block }, Vec::new()));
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_dialect_follows_the_host() {
        for (base, dialect) in [
            (
                "https://generativelanguage.googleapis.com/v1beta/openai/",
                ChatDialect::Google,
            ),
            ("https://API.mistral.ai/v1", ChatDialect::Mistral),
            ("https://openrouter.ai/api/v1", ChatDialect::Standard),
            (
                "https://api.mistral.ai.example.com/v1",
                ChatDialect::Standard,
            ),
        ] {
            let client = OpenAiChat::new(Config::new(base, "key-1234")).unwrap();
            assert_eq!(client.dialect, dialect, "{base}");
        }
    }

    /// The model records as xAI (`GET /v1/models`) and DeepSeek (`GET /models`) document them.
    #[test]
    fn documented_effort_lists_are_read() {
        let models = parse_models(&json!({"object":"list","data":[
            {"id":"grok-r","object":"model","owned_by":"xai","context_length":256000,
             "capabilities":{"reasoning_effort":["low","medium","high","xhigh"],
                             "default_reasoning_effort":"high"}},
            {"id":"deepseek-flash","object":"model","owned_by":"deepseek","name":"DeepSeek-V4.1-Flash",
             "context_window":1048576,"max_output_tokens":393216,"input_modalities":["text","image"],
             "effort":{"supported_levels":["low","high","max"],"default_level":"high"}},
            {"id":"gpt-x","object":"model","created":1686935002,"owned_by":"openai","shutdown_date":null}
        ]}));
        let caps = &models[0].capabilities;
        assert_eq!(
            caps.effort_levels.as_deref().unwrap(),
            ["low", "medium", "high", "xhigh"]
        );
        assert_eq!((caps.effort, caps.thinking), (Some(true), Some(true)));
        assert_eq!(models[0].context_window, Some(256_000));
        let ds = &models[1];
        assert_eq!(
            ds.capabilities.effort_levels.as_deref().unwrap(),
            ["low", "high", "max"]
        );
        assert_eq!(ds.capabilities.vision, Some(true));
        assert_eq!(
            (ds.context_window, ds.max_output),
            (Some(1_048_576), Some(393_216))
        );
        assert_eq!(models[2].capabilities, Default::default());
    }
}
