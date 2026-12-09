//! Shared support of the managed agent tests: a window double, hand-rolled MCP clients (legacy sessions and stateless
//! requests), a second ingress with its own principal, and a scripted "driver + tab" double for logic-only cases.
//! Everything else (gateway, MCP dispatcher, HubBackend, manager) is the real code.
#![allow(dead_code, missing_docs, clippy::await_holding_lock)]
