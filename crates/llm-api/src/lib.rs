//! Provider-neutral LLM API clients (OpenAI Chat Completions, OpenAI Responses, Anthropic Messages).
//!
//! The crate is standalone: canonical [`types`], one [`ModelClient`] trait and three adapters
//! ([`OpenAiChat`], [`OpenAiResponses`], [`AnthropicMessages`]) over a hand-written [`sse`]
//! parser. It knows no model ids, tiers or capabilities: those are discovered from the
//! endpoint ([`ModelClient::list_models`]) or stay unknown (`None`).
//!
//! Security properties of every adapter: the base URL is `https` (plain `http` only for
//! loopback hosts) without user info; redirects are never followed; the credential is a
//! [`Secret`] that cannot be printed and is sent only in the family's auth header, which
//! custom headers cannot override; error messages are sanitized and truncated; response size,
//! event size and idle time are capped; native tool calling only.
//!
//! Cancellation: pass a [`CancellationToken`]; cancelling it (or dropping the
//! [`EventStream`]) closes the HTTP connection.
//!
//! # UNVERIFIED documentation facts
//! Collected from the adapter modules: [`anthropic_messages`], [`openai_chat`],
//! [`openai_responses`] and [`config::DEFAULT_ANTHROPIC_VERSION`]. In addition, the
//! `Retry-After` HTTP-date form is not parsed (only delta-seconds), and context-overflow
//! detection outside the documented OpenAI code `context_length_exceeded` is message-text
//! heuristics.

pub mod anthropic_messages;
mod client;
pub mod config;
pub mod error;
pub mod openai_chat;
pub mod openai_responses;
mod secret;
pub mod sse;
mod transport;
pub mod types;

pub use anthropic_messages::AnthropicMessages;
pub use client::{Family, ModelClient};
pub use config::{Config, DEFAULT_ANTHROPIC_VERSION, normalize_base_url};
pub use error::{ApiError, ErrorClass};
pub use openai_chat::{ChatDialect, OpenAiChat};
pub use openai_responses::OpenAiResponses;
pub use secret::Secret;
pub use tokio_util::sync::CancellationToken;
pub use transport::EventStream;
pub use types::*;
