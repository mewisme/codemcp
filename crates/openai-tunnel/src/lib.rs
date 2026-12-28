//! Native client for the OpenAI Secure MCP Tunnel wire protocol.
//!
//! The client long-polls the control plane for commands, hands each JSON-RPC message to a [`CommandHandler`] (the
//! gateway's MCP dispatcher) and posts the result back. It owns no MCP semantics and no workspace knowledge: the
//! handler decides which workspace a call is bound to, so a handoff never redirects work the handler already admitted.

mod client;
mod wire;

pub use client::{
    Backoff, BoxFuture, CommandHandler, ConfigError, Handled, HandlerOutput, LinkState,
    SecretString, Status, TunnelConfig, TunnelHandle, spawn,
};
pub use wire::{
    Command, Decoded, Polled, RESPONSE_HEADER_ALLOWLIST, RespType, ResponsePayload,
    WIRE_PROTOCOL_VERSION, decode_poll, filter_response_headers, parse_timeout, server_info_header,
};
