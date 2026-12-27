//! Managed agents and their backends.

#[path = "../common/mod.rs"]
mod common;
#[path = "../managed_support/mod.rs"]
mod managed_support;

mod agents_http;
mod managed_autoprobe;
mod managed_backends;
mod managed_fanout;
mod managed_logic;
mod managed_native;
mod managed_web_sites;
