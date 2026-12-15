//! The provider-neutral client trait and the stream collector behind `complete`.

use std::collections::BTreeMap;

use async_trait::async_trait;
use tokio_util::sync::CancellationToken;

use crate::error::ApiError;
use crate::transport::EventStream;
use crate::types::{
    Completion, ContentBlock, InvalidToolCall, Message, ModelInfo, Request, Role, StopReason,
    StreamEvent, Usage,
};

/// The wire protocol family an adapter speaks.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Family {
    /// OpenAI Chat Completions (and compatible servers).
    OpenAiChat,
    /// OpenAI Responses API.
    OpenAiResponses,
    /// Anthropic Messages API.
    Anthropic,
}

impl Family {
    /// Stable id, also the `family` of [`ContentBlock::Opaque`] items.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::OpenAiChat => "openai_chat",
            Self::OpenAiResponses => "openai_responses",
            Self::Anthropic => "anthropic",
        }
    }
}

/// A model endpoint. One value talks to one endpoint with one credential.
#[async_trait]
pub trait ModelClient: Send + Sync {
    /// The protocol family of this client.
    fn family(&self) -> Family;

    /// Start a streamed generation. Errors before the first byte (auth, rate limit, bad
    /// request, network) are returned here; later failures arrive as [`StreamEvent::Error`].
    /// Cancelling `cancel` (or dropping the stream) closes the HTTP connection.
    async fn stream(
        &self,
        req: &Request,
        cancel: &CancellationToken,
    ) -> Result<EventStream, ApiError>;

    /// Run [`ModelClient::stream`] to the end and collect the assistant message.
    async fn complete(
        &self,
        req: &Request,
        cancel: &CancellationToken,
    ) -> Result<Completion, ApiError> {
        let mut stream = self.stream(req, cancel).await?;
        let mut collector = Collector::default();
        while let Some(ev) = stream.next().await {
            if let StreamEvent::Error(e) = ev {
                return Err(e);
            }
            collector.push(ev);
        }
        collector.finish()
    }

    /// The models the endpoint lists. Everything not in the provider's answer stays unknown.
    async fn list_models(&self, cancel: &CancellationToken) -> Result<Vec<ModelInfo>, ApiError>;

    /// Count the input tokens of `req` without generating. `Ok(None)` when the family has no
    /// such endpoint.
    async fn count_tokens(
        &self,
        req: &Request,
        cancel: &CancellationToken,
    ) -> Result<Option<u64>, ApiError> {
        let _ = (req, cancel);
        Ok(None)
    }
}

/// Folds stream events into a [`Completion`].
#[derive(Default)]
pub(crate) struct Collector {
    blocks: BTreeMap<usize, ContentBlock>,
    usage: Usage,
    stop: Option<StopReason>,
    id: Option<String>,
    model: Option<String>,
    invalid: Vec<InvalidToolCall>,
}

impl Collector {
    pub(crate) fn push(&mut self, ev: StreamEvent) {
        match ev {
            StreamEvent::Start { id, model } => {
                self.id = id;
                self.model = model;
            }
            StreamEvent::BlockDone { index, block } => {
                self.blocks.insert(index, block);
            }
            StreamEvent::ToolUseError {
                id,
                name,
                raw_arguments,
                message,
                ..
            } => {
                self.invalid.push(InvalidToolCall {
                    id,
                    name,
                    raw_arguments,
                    message,
                });
            }
            StreamEvent::Usage(u) => self.usage = u,
            StreamEvent::Done { stop_reason } => self.stop = Some(stop_reason),
            _ => {}
        }
    }

    pub(crate) fn finish(self) -> Result<Completion, ApiError> {
        let stop_reason = self
            .stop
            .ok_or_else(|| ApiError::protocol("stream ended without a Done event"))?;
        Ok(Completion {
            message: Message {
                role: Role::Assistant,
                content: self.blocks.into_values().collect(),
            },
            stop_reason,
            usage: self.usage,
            response_id: self.id,
            model: self.model,
            invalid_tool_calls: self.invalid,
        })
    }
}
