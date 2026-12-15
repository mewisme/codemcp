//! Canonical, provider-neutral request / response / stream types.
//!
//! Nothing here knows a vendor model id, tier or capability: everything about a model is either
//! discovered from the provider (`list_models`) or unknown (`None`).

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::error::ApiError;

/// Author of a [`Message`]. System text travels in [`Request::system`]; tool results are
/// [`ContentBlock::ToolResult`] blocks inside a `User` message.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    /// Human / harness turn (also carries tool results).
    User,
    /// Model turn.
    Assistant,
}

/// One conversation turn.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Message {
    /// Author.
    pub role: Role,
    /// Ordered content blocks.
    pub content: Vec<ContentBlock>,
}

impl Message {
    /// A user turn with one text block.
    pub fn user_text(text: impl Into<String>) -> Self {
        Self {
            role: Role::User,
            content: vec![ContentBlock::Text { text: text.into() }],
        }
    }

    /// An assistant turn with the given blocks (typically a [`Completion::message`]).
    pub fn assistant(content: Vec<ContentBlock>) -> Self {
        Self {
            role: Role::Assistant,
            content,
        }
    }

    /// A user turn that answers tool calls.
    pub fn tool_results(results: Vec<ContentBlock>) -> Self {
        Self {
            role: Role::User,
            content: results,
        }
    }
}

/// Where an image comes from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ImageSource {
    /// Base64 payload (no `data:` prefix).
    Base64 {
        /// Base64 bytes.
        data: String,
    },
    /// Remote URL the provider fetches.
    Url {
        /// Image URL.
        url: String,
    },
}

/// A piece of message content.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ContentBlock {
    /// Plain text.
    Text {
        /// The text.
        text: String,
    },
    /// An image input.
    Image {
        /// MIME type, e.g. `image/png`.
        media_type: String,
        /// Payload or URL.
        source: ImageSource,
    },
    /// A tool call produced by the model.
    ToolUse {
        /// Call id; the matching [`ContentBlock::ToolResult::tool_use_id`].
        id: String,
        /// Tool name.
        name: String,
        /// Parsed arguments (always a JSON value; an unparsable call carries `{}` and is
        /// reported through [`StreamEvent::ToolUseError`]).
        input: Value,
        /// Provider item id (the Responses API `fc_...` id). Replayed by that adapter as `id`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        item_id: Option<String>,
    },
    /// The result of a tool call, sent back in a user turn.
    ToolResult {
        /// Id of the call being answered.
        tool_use_id: String,
        /// Result content. Text and images are sent where the family supports them; the OpenAI
        /// families take text only (an image becomes a short placeholder line).
        content: Vec<ContentBlock>,
        /// True when the tool failed. Only Anthropic has a wire flag for it; the OpenAI
        /// families get the content unchanged, so put the failure into the text too.
        #[serde(default)]
        is_error: bool,
    },
    /// Model reasoning.
    Thinking {
        /// Readable summary/text; for a redacted block, the opaque `data` payload.
        text: String,
        /// Anthropic signature. Replayed verbatim when present; a thinking block without one
        /// is never sent back.
        signature: Option<String>,
        /// True for `redacted_thinking` (the `text` is then the encrypted `data`).
        #[serde(default)]
        redacted: bool,
    },
    /// A provider item that must be replayed verbatim within the same family.
    Opaque {
        /// Adapter family that produced it ([`crate::Family::as_str`]); other families drop it.
        family: String,
        /// The item exactly as received.
        json: Value,
    },
}

impl ContentBlock {
    /// A text block.
    pub fn text(text: impl Into<String>) -> Self {
        Self::Text { text: text.into() }
    }

    /// A successful text tool result.
    pub fn tool_result_text(tool_use_id: impl Into<String>, text: impl Into<String>) -> Self {
        Self::ToolResult {
            tool_use_id: tool_use_id.into(),
            content: vec![Self::text(text)],
            is_error: false,
        }
    }
}

/// A function tool the model may call.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ToolSpec {
    /// Tool name.
    pub name: String,
    /// What the tool does.
    pub description: String,
    /// JSON Schema of the arguments object.
    pub input_schema: Value,
}

/// Which tool the model may / must call.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ToolChoice {
    /// The model decides.
    Auto,
    /// The model must call some tool.
    Any,
    /// The model must not call tools.
    None,
    /// The model must call this tool.
    Tool {
        /// Tool name.
        name: String,
    },
}

/// Thinking configuration. All values are provider strings passed through unchanged.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct ThinkingConfig {
    /// Anthropic `thinking.type` (`adaptive`, `enabled`, `disabled`, ...).
    pub mode: String,
    /// Anthropic `budget_tokens` (manual extended thinking).
    pub budget_tokens: Option<u32>,
    /// Anthropic `thinking.display`; for the Responses API it becomes `reasoning.summary`.
    pub display: Option<String>,
}

/// A model request. `model` is whatever string the endpoint accepts.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct Request {
    /// Model id as the endpoint knows it.
    pub model: String,
    /// System prompt.
    pub system: Option<String>,
    /// Conversation so far.
    pub messages: Vec<Message>,
    /// Tools offered to the model.
    pub tools: Vec<ToolSpec>,
    /// Output cap. Anthropic requires it (the adapter refuses a request without one).
    pub max_output_tokens: Option<u32>,
    /// Sampling temperature, sent only when set.
    pub temperature: Option<f32>,
    /// Reasoning effort, any provider string; sent only when set.
    pub effort: Option<String>,
    /// Thinking configuration, sent only when set.
    pub thinking: Option<ThinkingConfig>,
    /// Tool choice; `None` leaves it to the provider default.
    pub tool_choice: Option<ToolChoice>,
    /// Allow several tool calls in one turn; sent only when set and tools are offered.
    pub parallel_tool_calls: Option<bool>,
    /// Extra top-level body fields merged into the request. Fields the adapter owns
    /// (`model`, `messages`, `input`, `stream`, `tools`) cannot be overridden.
    pub extra: Map<String, Value>,
}

impl Request {
    /// An empty request for `model`.
    pub fn new(model: impl Into<String>) -> Self {
        Self {
            model: model.into(),
            ..Self::default()
        }
    }
}

/// Why generation stopped.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum StopReason {
    /// The model finished its turn.
    EndTurn,
    /// The model wants tool results.
    ToolUse,
    /// Output cap reached.
    MaxTokens,
    /// Refused / filtered by the provider.
    ContentFilter,
    /// Any other provider value, verbatim.
    Other(String),
}

/// Token usage, normalized across families: the total input is
/// `input + cache_read + cache_write`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct Usage {
    /// Input tokens that were neither read from nor written to a cache.
    pub input: u64,
    /// Output tokens (reasoning included).
    pub output: u64,
    /// Input tokens served from a cache.
    pub cache_read: u64,
    /// Input tokens written to a cache.
    pub cache_write: u64,
    /// Subset of `output` spent on reasoning, when the provider reports it.
    pub reasoning: u64,
}

/// One event of a streamed response. `index` is the block position in the final message.
#[derive(Debug, Clone, PartialEq)]
pub enum StreamEvent {
    /// The response started.
    Start {
        /// Provider response id.
        id: Option<String>,
        /// Model that serves the response.
        model: Option<String>,
    },
    /// Text delta of block `index`.
    TextDelta {
        /// Block index.
        index: usize,
        /// Appended text.
        text: String,
    },
    /// Reasoning text delta of block `index`.
    ThinkingDelta {
        /// Block index.
        index: usize,
        /// Appended text.
        text: String,
    },
    /// A tool call started.
    ToolUseStart {
        /// Block index.
        index: usize,
        /// Call id.
        id: String,
        /// Tool name.
        name: String,
    },
    /// A fragment of the tool call arguments (partial JSON text).
    ToolUseArgsDelta {
        /// Block index.
        index: usize,
        /// Appended JSON text.
        json: String,
    },
    /// A tool call finished with valid arguments.
    ToolUseDone {
        /// Block index.
        index: usize,
        /// Call id.
        id: String,
        /// Tool name.
        name: String,
        /// Parsed arguments.
        input: Value,
    },
    /// A tool call finished but its arguments are not valid JSON. The stream continues; the
    /// block is delivered with `{}` as input so the caller can answer it with an error result.
    ToolUseError {
        /// Block index.
        index: usize,
        /// Call id.
        id: String,
        /// Tool name.
        name: String,
        /// Arguments exactly as received.
        raw_arguments: String,
        /// Why parsing failed.
        message: String,
    },
    /// A block is complete; `block` is exactly what must be replayed next turn.
    BlockDone {
        /// Block index.
        index: usize,
        /// The finished block.
        block: ContentBlock,
    },
    /// Cumulative usage snapshot (the last one wins).
    Usage(Usage),
    /// The response finished. Always the last non-error event.
    Done {
        /// Why it stopped.
        stop_reason: StopReason,
    },
    /// The stream failed. Always the last event.
    Error(ApiError),
}

/// A tool call whose arguments were not valid JSON.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InvalidToolCall {
    /// Call id.
    pub id: String,
    /// Tool name.
    pub name: String,
    /// Arguments as received.
    pub raw_arguments: String,
    /// Parse failure.
    pub message: String,
}

/// A fully collected response ([`crate::ModelClient::complete`]).
#[derive(Debug, Clone, PartialEq)]
pub struct Completion {
    /// The assistant message to append to the history verbatim.
    pub message: Message,
    /// Why generation stopped.
    pub stop_reason: StopReason,
    /// Final usage snapshot.
    pub usage: Usage,
    /// Provider response id.
    pub response_id: Option<String>,
    /// Serving model reported by the provider.
    pub model: Option<String>,
    /// Calls in `message` whose arguments were invalid (their `input` is `{}`).
    pub invalid_tool_calls: Vec<InvalidToolCall>,
}

impl Completion {
    /// The tool calls in the message as `(id, name, input)`.
    pub fn tool_calls(&self) -> impl Iterator<Item = (&str, &str, &Value)> {
        self.message.content.iter().filter_map(|b| match b {
            ContentBlock::ToolUse {
                id, name, input, ..
            } => Some((id.as_str(), name.as_str(), input)),
            _ => None,
        })
    }

    /// All text blocks joined.
    pub fn text(&self) -> String {
        self.message
            .content
            .iter()
            .filter_map(|b| match b {
                ContentBlock::Text { text } => Some(text.as_str()),
                _ => None,
            })
            .collect()
    }
}

/// Where a [`ModelInfo`] came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ModelSource {
    /// Returned by the provider's model list.
    Discovered,
    /// Entered by the owner.
    Manual,
}

/// Capabilities of a model. Every field is unknown (`None`) unless the provider said so.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct Capabilities {
    /// Accepts tool definitions.
    pub tools: Option<bool>,
    /// Accepts image input.
    pub vision: Option<bool>,
    /// Accepts PDF input.
    pub pdf_input: Option<bool>,
    /// Supports thinking / reasoning.
    pub thinking: Option<bool>,
    /// Supports an effort setting.
    pub effort: Option<bool>,
    /// Effort values the provider lists as supported (provider strings, discovered keys).
    pub effort_levels: Option<Vec<String>>,
    /// Supports structured output / strict tool schemas.
    pub structured_output: Option<bool>,
    /// Supports parallel tool calls.
    pub parallel_tool_calls: Option<bool>,
}

/// A model an endpoint offers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelInfo {
    /// Model id to put in [`Request::model`].
    pub id: String,
    /// Human name (the id when the provider has none).
    pub display_name: String,
    /// Input context window in tokens, when known.
    pub context_window: Option<u64>,
    /// Maximum output tokens, when known.
    pub max_output: Option<u64>,
    /// Discovered capabilities.
    pub capabilities: Capabilities,
    /// Origin of this record.
    pub source: ModelSource,
}

impl ModelInfo {
    /// A model entered by hand: nothing about it is known except its id.
    pub fn manual(id: impl Into<String>) -> Self {
        let id = id.into();
        Self {
            display_name: id.clone(),
            id,
            context_window: None,
            max_output: None,
            capabilities: Capabilities::default(),
            source: ModelSource::Manual,
        }
    }

    pub(crate) fn discovered(id: String, display_name: Option<String>) -> Self {
        let mut m = Self::manual(id);
        if let Some(n) = display_name.filter(|n| !n.is_empty()) {
            m.display_name = n;
        }
        m.source = ModelSource::Discovered;
        m
    }
}
