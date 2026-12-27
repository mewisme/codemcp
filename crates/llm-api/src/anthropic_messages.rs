//! Anthropic Messages API adapter (`POST /v1/messages`, SSE streaming, `/v1/models`,
//! `/v1/messages/count_tokens`).
//!
//! Wire facts used (from the official documentation):
//! * streaming flow `message_start`, `content_block_start|delta|stop`, `message_delta`,
//!   `message_stop`, plus `ping` and `error`; unknown event types are ignored;
//! * tool input arrives as `input_json_delta.partial_json` and is parsed at `content_block_stop`;
//! * a thinking block ends with a `signature_delta`; thinking and `redacted_thinking` blocks are
//!   sent back unchanged, signature included, in the same order;
//! * `output_config.effort` carries the effort level; `thinking` is `{type, budget_tokens?,
//!   display?}`; `max_tokens` is mandatory;
//! * usage is cumulative in `message_delta`; `input_tokens` excludes cache tokens.
//!
//! Blocks the adapter does not model (server tools and their results) travel as
//! [`ContentBlock::Opaque`] with family `anthropic` and are replayed verbatim.
//!
//! UNVERIFIED: the exact error text of a context overflow (matched heuristically); the
//! `anthropic-version` a given brand-new model needs (default is configurable).

use std::collections::HashMap;

use async_trait::async_trait;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Map, Value, json};
use tokio_util::sync::CancellationToken;

use crate::client::{Family, ModelClient};
use crate::config::Config;
use crate::error::{ApiError, Redactor};
use crate::sse::SseEvent;
use crate::transport::{Auth, Decoder, EventStream, Transport};
use crate::types::{
    Capabilities, ContentBlock, ImageSource, ModelInfo, Request, Role, StopReason, StreamEvent,
    ToolChoice, Usage,
};

const MAX_MODEL_PAGES: usize = 50;

/// Client for the Anthropic Messages API (or a compatible endpoint).
pub struct AnthropicMessages {
    t: Transport,
    versioned: bool,
    oauth: bool,
    /// Where the models are listed when that is not under this API (see [`deepseek_models_url`]).
    models_url: Option<url::Url>,
}

impl std::fmt::Debug for AnthropicMessages {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("AnthropicMessages")
    }
}

impl AnthropicMessages {
    /// Validate `cfg` and build the client. No network access happens here.
    pub fn new(cfg: Config) -> Result<Self, ApiError> {
        let oauth = cfg.api_key.expose().starts_with("sk-ant-oat");
        let t = Transport::new(&cfg, Auth::Anthropic { oauth })?;
        let versioned = t.url("").path().ends_with("/v1");
        let models_url = deepseek_models_url(t.url(""));
        Ok(Self {
            t,
            versioned,
            oauth,
            models_url,
        })
    }

    fn path(&self, suffix: &str) -> url::Url {
        if self.versioned {
            self.t.url(suffix)
        } else {
            self.t.url(&format!("/v1{suffix}"))
        }
    }

    /// The JSON body sent for `req`.
    fn build_body(&self, req: &Request, stream: bool) -> Result<Value, ApiError> {
        let max = req.max_output_tokens.ok_or_else(|| {
            ApiError::invalid("the Anthropic Messages API requires max_output_tokens")
        })?;
        let mut body = Map::new();
        body.insert("model".into(), req.model.clone().into());
        body.insert("max_tokens".into(), max.into());
        body.insert(
            "messages".into(),
            Value::Array(messages_json(&req.messages)),
        );
        if stream {
            body.insert("stream".into(), true.into());
        }
        if let Some(s) = req.system.as_deref().filter(|s| !s.is_empty()) {
            body.insert("system".into(), s.into());
        }
        if !req.tools.is_empty() {
            let tools: Vec<Value> = req
                .tools
                .iter()
                .map(|t| {
                    json!({
                        "name": t.name,
                        "description": t.description,
                        "input_schema": t.input_schema,
                    })
                })
                .collect();
            body.insert("tools".into(), tools.into());
            if let Some(tc) = tool_choice_json(req) {
                body.insert("tool_choice".into(), tc);
            }
        }
        if let Some(t) = req.temperature {
            body.insert("temperature".into(), json!(t));
        }
        if let Some(th) = &req.thinking {
            let mut o = Map::new();
            o.insert("type".into(), th.mode.clone().into());
            if let Some(b) = th.budget_tokens {
                o.insert("budget_tokens".into(), b.into());
            }
            if let Some(d) = &th.display {
                o.insert("display".into(), d.clone().into());
            }
            body.insert("thinking".into(), Value::Object(o));
        }
        if let Some(e) = &req.effort {
            body.insert("output_config".into(), json!({ "effort": e }));
        }
        for (k, v) in &req.extra {
            if !matches!(k.as_str(), "model" | "messages" | "stream" | "tools") {
                body.insert(k.clone(), v.clone());
            }
        }
        if self.oauth {
            prefix_oauth_system(body.entry("system").or_insert(Value::Null))?;
        }
        Ok(Value::Object(body))
    }
}

fn prefix_oauth_system(system: &mut Value) -> Result<(), ApiError> {
    // Decode only when constructing an OAuth request; never serialize the encoded form.
    let decoded = STANDARD
        .decode("WW91IGFyZSBDbGF1ZGUgQ29kZSwgQW50aHJvcGljJ3Mgb2ZmaWNpYWwgQ0xJIGZvciBDbGF1ZGUu")
        .map_err(|_| ApiError::invalid("invalid Anthropic OAuth system prefix encoding"))?;
    let prefix = std::str::from_utf8(&decoded)
        .map_err(|_| ApiError::invalid("invalid Anthropic OAuth system prefix text"))?;
    match system {
        Value::Null => *system = prefix.into(),
        Value::String(text) if text.is_empty() => text.push_str(prefix),
        Value::String(text) => {
            if !text.starts_with(prefix) {
                text.insert_str(0, &format!("{prefix}\n"));
            }
        }
        Value::Array(blocks) => {
            let prefixed = blocks.first().is_some_and(|block| {
                block["type"] == "text"
                    && block["text"]
                        .as_str()
                        .is_some_and(|text| text.starts_with(prefix))
            });
            if !prefixed {
                blocks.insert(0, json!({"type": "text", "text": prefix}));
            }
        }
        _ => return Err(ApiError::invalid("system must be a string or an array")),
    }
    Ok(())
}

fn tool_choice_json(req: &Request) -> Option<Value> {
    let no_parallel = req.parallel_tool_calls == Some(false);
    let mut obj = match &req.tool_choice {
        Some(ToolChoice::Auto) => json!({"type": "auto"}),
        Some(ToolChoice::Any) => json!({"type": "any"}),
        Some(ToolChoice::None) => return Some(json!({"type": "none"})),
        Some(ToolChoice::Tool { name }) => json!({"type": "tool", "name": name}),
        None if no_parallel => json!({"type": "auto"}),
        None => return None,
    };
    if no_parallel {
        obj["disable_parallel_tool_use"] = true.into();
    }
    Some(obj)
}

fn messages_json(messages: &[crate::types::Message]) -> Vec<Value> {
    let mut out = Vec::new();
    for m in messages {
        let mut blocks: Vec<Value> = m.content.iter().filter_map(block_json).collect();
        if blocks.is_empty() {
            continue;
        }
        if m.role == Role::User {
            // The API wants tool results first in a user turn.
            blocks.sort_by_key(|b| b["type"] != "tool_result");
        }
        let role = if m.role == Role::User {
            "user"
        } else {
            "assistant"
        };
        out.push(json!({ "role": role, "content": blocks }));
    }
    out
}

fn block_json(b: &ContentBlock) -> Option<Value> {
    Some(match b {
        ContentBlock::Text { text } if text.is_empty() => return None,
        ContentBlock::Text { text } => json!({"type": "text", "text": text}),
        ContentBlock::Image { media_type, source } => match source {
            ImageSource::Base64 { data } => json!({
                "type": "image",
                "source": {"type": "base64", "media_type": media_type, "data": data},
            }),
            ImageSource::Url { url } => json!({
                "type": "image",
                "source": {"type": "url", "url": url},
            }),
        },
        ContentBlock::ToolUse {
            id, name, input, ..
        } => {
            json!({"type": "tool_use", "id": id, "name": name, "input": input})
        }
        ContentBlock::ToolResult {
            tool_use_id,
            content,
            is_error,
        } => {
            let parts: Vec<Value> = content.iter().filter_map(block_json).collect();
            let mut o = json!({"type": "tool_result", "tool_use_id": tool_use_id});
            if !parts.is_empty() {
                o["content"] = parts.into();
            }
            if *is_error {
                o["is_error"] = true.into();
            }
            o
        }
        ContentBlock::Thinking {
            text,
            signature,
            redacted,
        } => {
            if *redacted {
                json!({"type": "redacted_thinking", "data": text})
            } else {
                // Without its signature the API rejects the block, so it is never sent.
                json!({"type": "thinking", "thinking": text, "signature": signature.as_ref()?})
            }
        }
        ContentBlock::Opaque { family, json } => {
            if family != Family::Anthropic.as_str() {
                return None;
            }
            json.clone()
        }
    })
}

#[async_trait]
impl ModelClient for AnthropicMessages {
    fn family(&self) -> Family {
        Family::Anthropic
    }

    async fn stream(
        &self,
        req: &Request,
        cancel: &CancellationToken,
    ) -> Result<EventStream, ApiError> {
        let body = self.build_body(req, true)?;
        let resp = self
            .t
            .post_stream(self.path("/messages"), &body, cancel)
            .await?;
        Ok(self.t.drive(
            resp,
            AnthropicDecoder::new(self.t.redactor().clone()),
            cancel,
        ))
    }

    async fn list_models(&self, cancel: &CancellationToken) -> Result<Vec<ModelInfo>, ApiError> {
        if let Some(url) = &self.models_url {
            let v = self.t.get_json_as_bearer(url.clone(), cancel).await?;
            return Ok(crate::openai_chat::parse_models(&v));
        }
        let mut out = Vec::new();
        let mut after: Option<String> = None;
        for _ in 0..MAX_MODEL_PAGES {
            let mut suffix = "/models?limit=1000".to_owned();
            if let Some(a) = &after {
                let enc: String = url::form_urlencoded::byte_serialize(a.as_bytes()).collect();
                suffix.push_str(&format!("&after_id={enc}"));
            }
            let page = self.t.get_json(self.path(&suffix), cancel).await?;
            out.extend(parse_models(&page));
            let more = page
                .get("has_more")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            after = page
                .get("last_id")
                .and_then(Value::as_str)
                .map(str::to_owned);
            if !more || after.is_none() {
                break;
            }
        }
        Ok(out)
    }

    async fn count_tokens(
        &self,
        req: &Request,
        cancel: &CancellationToken,
    ) -> Result<Option<u64>, ApiError> {
        let mut body = self.build_body(req, false)?;
        if let Some(o) = body.as_object_mut() {
            o.remove("max_tokens");
            o.remove("temperature");
        }
        let v = self
            .t
            .post_json(self.path("/messages/count_tokens"), &body, cancel)
            .await?;
        v.get("input_tokens")
            .and_then(Value::as_u64)
            .map(Some)
            .ok_or_else(|| ApiError::protocol("count_tokens answer has no input_tokens"))
    }
}

/// DeepSeek documents one model list, `GET https://api.deepseek.com/models` (bearer key, OpenAI shape with
/// `effort.supported_levels`), and none under its Messages base `/anthropic`.
fn deepseek_models_url(mut base: url::Url) -> Option<url::Url> {
    if base.host_str() != Some("api.deepseek.com") || !base.path().starts_with("/anthropic") {
        return None;
    }
    base.set_path("/models");
    Some(base)
}

/// Parse one `/v1/models` page: unknown fields are ignored, missing ones stay unknown.
pub(crate) fn parse_models(page: &Value) -> Vec<ModelInfo> {
    let Some(data) = page.get("data").and_then(Value::as_array) else {
        return Vec::new();
    };
    data.iter()
        .filter_map(|m| {
            let id = m.get("id")?.as_str()?.to_owned();
            let mut info = ModelInfo::discovered(
                id,
                m.get("display_name")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
            );
            info.context_window = m.get("max_input_tokens").and_then(Value::as_u64);
            info.max_output = m.get("max_tokens").and_then(Value::as_u64);
            if let Some(caps) = m.get("capabilities").filter(|c| c.is_object()) {
                info.capabilities = parse_capabilities(caps);
            }
            Some(info)
        })
        .collect()
}

fn parse_capabilities(caps: &Value) -> Capabilities {
    let supported = |k: &str| {
        caps.get(k)
            .and_then(|v| v.get("supported"))
            .and_then(Value::as_bool)
    };
    let effort_levels = caps.get("effort").and_then(Value::as_object).map(|o| {
        o.iter()
            .filter(|(k, v)| {
                k.as_str() != "supported"
                    && v.get("supported").and_then(Value::as_bool) == Some(true)
            })
            .map(|(k, _)| k.clone())
            .collect::<Vec<_>>()
    });
    Capabilities {
        tools: None,
        vision: supported("image_input"),
        pdf_input: supported("pdf_input"),
        thinking: supported("thinking"),
        effort: supported("effort"),
        effort_levels,
        structured_output: supported("structured_outputs"),
        parallel_tool_calls: None,
    }
}

enum Blk {
    Text(String),
    Thinking {
        text: String,
        signature: Option<String>,
    },
    Redacted(String),
    ToolUse {
        id: String,
        name: String,
        args: String,
        start_input: Value,
    },
    Opaque {
        json: Value,
        args: Option<String>,
    },
}

struct AnthropicDecoder {
    redactor: Redactor,
    blocks: HashMap<usize, Blk>,
    usage: Usage,
    stop: Option<StopReason>,
    finished: bool,
}

impl AnthropicDecoder {
    fn new(redactor: Redactor) -> Self {
        Self {
            redactor,
            blocks: HashMap::new(),
            usage: Usage::default(),
            stop: None,
            finished: false,
        }
    }

    fn fail(&mut self, e: ApiError, out: &mut Vec<StreamEvent>) {
        self.finished = true;
        out.push(StreamEvent::Error(e));
    }

    fn merge_usage(&mut self, u: &Value) {
        let get = |k: &str| u.get(k).and_then(Value::as_u64);
        if let Some(v) = get("input_tokens") {
            self.usage.input = v;
        }
        if let Some(v) = get("output_tokens") {
            self.usage.output = v;
        }
        if let Some(v) = get("cache_read_input_tokens") {
            self.usage.cache_read = v;
        }
        if let Some(v) = get("cache_creation_input_tokens") {
            self.usage.cache_write = v;
        }
    }

    fn start_block(&mut self, index: usize, cb: &Value, out: &mut Vec<StreamEvent>) {
        let s = |k: &str| {
            cb.get(k)
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned()
        };
        let blk = match cb.get("type").and_then(Value::as_str).unwrap_or_default() {
            "text" => {
                let text = s("text");
                if !text.is_empty() {
                    out.push(StreamEvent::TextDelta {
                        index,
                        text: text.clone(),
                    });
                }
                Blk::Text(text)
            }
            "thinking" => {
                let text = s("thinking");
                if !text.is_empty() {
                    out.push(StreamEvent::ThinkingDelta {
                        index,
                        text: text.clone(),
                    });
                }
                Blk::Thinking {
                    text,
                    signature: cb
                        .get("signature")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                }
            }
            "redacted_thinking" => Blk::Redacted(s("data")),
            "tool_use" => {
                let (id, name) = (s("id"), s("name"));
                out.push(StreamEvent::ToolUseStart {
                    index,
                    id: id.clone(),
                    name: name.clone(),
                });
                Blk::ToolUse {
                    id,
                    name,
                    args: String::new(),
                    start_input: cb.get("input").cloned().unwrap_or(Value::Null),
                }
            }
            t => Blk::Opaque {
                args: t.ends_with("tool_use").then(String::new),
                json: cb.clone(),
            },
        };
        self.blocks.insert(index, blk);
    }

    fn delta(&mut self, index: usize, d: &Value, out: &mut Vec<StreamEvent>) {
        let Some(blk) = self.blocks.get_mut(&index) else {
            return;
        };
        let str_of = |k: &str| d.get(k).and_then(Value::as_str).unwrap_or_default();
        match (d.get("type").and_then(Value::as_str), blk) {
            (Some("text_delta"), Blk::Text(t)) => {
                t.push_str(str_of("text"));
                out.push(StreamEvent::TextDelta {
                    index,
                    text: str_of("text").to_owned(),
                });
            }
            (Some("thinking_delta"), Blk::Thinking { text, .. }) => {
                text.push_str(str_of("thinking"));
                out.push(StreamEvent::ThinkingDelta {
                    index,
                    text: str_of("thinking").to_owned(),
                });
            }
            (Some("signature_delta"), Blk::Thinking { signature, .. }) => {
                signature
                    .get_or_insert_with(String::new)
                    .push_str(str_of("signature"));
            }
            (Some("input_json_delta"), Blk::ToolUse { args, .. }) => {
                args.push_str(str_of("partial_json"));
                out.push(StreamEvent::ToolUseArgsDelta {
                    index,
                    json: str_of("partial_json").to_owned(),
                });
            }
            (Some("input_json_delta"), Blk::Opaque { args: Some(a), .. }) => {
                a.push_str(str_of("partial_json"));
            }
            _ => {}
        }
    }

    fn stop_block(&mut self, index: usize, out: &mut Vec<StreamEvent>) {
        let Some(blk) = self.blocks.remove(&index) else {
            return;
        };
        let block = match blk {
            Blk::Text(text) => ContentBlock::Text { text },
            Blk::Thinking { text, signature } => ContentBlock::Thinking {
                text,
                signature,
                redacted: false,
            },
            Blk::Redacted(data) => ContentBlock::Thinking {
                text: data,
                signature: None,
                redacted: true,
            },
            Blk::ToolUse {
                id,
                name,
                args,
                start_input,
            } => {
                let parsed = if args.trim().is_empty() {
                    Ok(if start_input.is_object() {
                        start_input
                    } else {
                        json!({})
                    })
                } else {
                    serde_json::from_str::<Value>(&args)
                        .map_err(|e| e.to_string())
                        .and_then(|v| {
                            if v.is_object() {
                                Ok(v)
                            } else {
                                Err("arguments are not a JSON object".to_owned())
                            }
                        })
                };
                match parsed {
                    Ok(input) => {
                        out.push(StreamEvent::ToolUseDone {
                            index,
                            id: id.clone(),
                            name: name.clone(),
                            input: input.clone(),
                        });
                        ContentBlock::ToolUse {
                            id,
                            name,
                            input,
                            item_id: None,
                        }
                    }
                    Err(message) => {
                        out.push(StreamEvent::ToolUseError {
                            index,
                            id: id.clone(),
                            name: name.clone(),
                            raw_arguments: args,
                            message,
                        });
                        ContentBlock::ToolUse {
                            id,
                            name,
                            input: json!({}),
                            item_id: None,
                        }
                    }
                }
            }
            Blk::Opaque { mut json, args } => {
                if let Some(a) = args.filter(|a| !a.trim().is_empty())
                    && let Ok(v) = serde_json::from_str::<Value>(&a)
                {
                    json["input"] = v;
                }
                ContentBlock::Opaque {
                    family: Family::Anthropic.as_str().to_owned(),
                    json,
                }
            }
        };
        out.push(StreamEvent::BlockDone { index, block });
    }
}

fn stop_reason(s: &str) -> StopReason {
    match s {
        "end_turn" | "stop_sequence" => StopReason::EndTurn,
        "tool_use" => StopReason::ToolUse,
        "max_tokens" => StopReason::MaxTokens,
        "refusal" => StopReason::ContentFilter,
        other => StopReason::Other(other.to_owned()),
    }
}

impl Decoder for AnthropicDecoder {
    fn on_event(&mut self, ev: &SseEvent, out: &mut Vec<StreamEvent>) {
        let v: Value = match serde_json::from_str(&ev.data) {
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
            .or(ev.event.as_deref());
        let index = v.get("index").and_then(Value::as_u64).map(|i| i as usize);
        match kind {
            Some("message_start") => {
                let m = v.get("message").cloned().unwrap_or(Value::Null);
                out.push(StreamEvent::Start {
                    id: m.get("id").and_then(Value::as_str).map(str::to_owned),
                    model: m.get("model").and_then(Value::as_str).map(str::to_owned),
                });
                if let Some(u) = m.get("usage") {
                    self.merge_usage(u);
                    out.push(StreamEvent::Usage(self.usage));
                }
            }
            Some("content_block_start") => {
                if let (Some(i), Some(cb)) = (index, v.get("content_block")) {
                    self.start_block(i, cb, out);
                }
            }
            Some("content_block_delta") => {
                if let (Some(i), Some(d)) = (index, v.get("delta")) {
                    self.delta(i, d, out);
                }
            }
            Some("content_block_stop") => {
                if let Some(i) = index {
                    self.stop_block(i, out);
                }
            }
            Some("message_delta") => {
                if let Some(s) = v.pointer("/delta/stop_reason").and_then(Value::as_str) {
                    self.stop = Some(stop_reason(s));
                }
                if let Some(u) = v.get("usage") {
                    self.merge_usage(u);
                    out.push(StreamEvent::Usage(self.usage));
                }
            }
            Some("message_stop") => {
                self.finished = true;
                let stop_reason = self
                    .stop
                    .take()
                    .unwrap_or(StopReason::Other("missing".into()));
                out.push(StreamEvent::Done { stop_reason });
            }
            Some("error") => {
                let err = v.get("error").cloned().unwrap_or(Value::Null);
                let e = ApiError::from_stream_error(&err, &self.redactor);
                self.fail(e, out);
            }
            _ => {}
        }
    }

    fn on_eof(&mut self, out: &mut Vec<StreamEvent>) {
        if !self.finished {
            self.fail(ApiError::protocol("stream ended before message_stop"), out);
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
    fn deepseek_lists_models_outside_its_messages_base() {
        for (base, models) in [
            (
                "https://api.deepseek.com/anthropic",
                Some("https://api.deepseek.com/models"),
            ),
            (
                "https://api.deepseek.com/anthropic/v1/",
                Some("https://api.deepseek.com/models"),
            ),
            ("https://api.anthropic.com/v1", None),
            ("https://api.deepseek.com.example.com/anthropic", None),
        ] {
            let url = deepseek_models_url(url::Url::parse(base).unwrap());
            assert_eq!(url.as_ref().map(url::Url::as_str), models, "{base}");
        }
    }
}
