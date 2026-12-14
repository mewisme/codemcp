//! Telegram Bot API integration for the CodeMCP gateway: a typed HTTPS client, a strict private-chat ingress
//! filter, a bounded long-poll supervisor, safe message formatting, a local QR encoder and the durable
//! pairing/account store. Nothing here opens a listening socket (outbound HTTPS only).

pub mod api;
pub mod format;
pub mod ingress;
pub mod poller;
pub mod qr;
pub mod store;

#[cfg(feature = "fake")]
pub mod fake;
