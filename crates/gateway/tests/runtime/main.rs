//! Gateway process, local IPC and HTTP surfaces, operations and observability.

#[path = "../common/mod.rs"]
mod common;
#[path = "../support/mod.rs"]
mod support;

mod calls;
mod detach;
mod info;
mod ipc;
mod local_http;
mod multiroot;
mod operations;
mod process;
mod stopping;
mod telemetry;
mod tokens;
mod trace;
