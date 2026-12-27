//! Remote ingresses and channels: OAuth, tunnels and Telegram.

#[path = "../common/mod.rs"]
mod common;
#[path = "../managed_support/mod.rs"]
mod managed_support;

mod cloudflare;
mod oauth_client_ip;
mod oauth_http;
mod oauth_tunnel;
mod openai_tunnel;
mod telegram;
