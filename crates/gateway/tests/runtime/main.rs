//! Gateway process, local IPC and HTTP surfaces, operations and observability.

#[path = "../common/mod.rs"]
mod common;
#[path = "../managed_support/mod.rs"]
mod managed_support;

mod detach;
mod info;
mod ipc;
mod local_http;
mod multiroot;
mod operations;
mod process;
mod telemetry;
mod tokens;
mod trace;
