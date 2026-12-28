//! Durable trace of CodeMCP tool calls.
//!
//! Two SQLite files in one private directory: `trace.db` (calls, events, policy: the index, never raw payloads) and
//! `trace-payload.db` (bounded, already-redacted payload text addressed by an opaque id). One writer thread owns both
//! connections; callers only enqueue small messages (never blocking, never failing the tool call). A committed event
//! gets a durable, never-reused sequence number. Content is filtered by [`redact`] before it is queued.

pub mod redact;
mod store;

pub use store::{
    BeginInfo, CallFilter, CaptureState, ClearScope, Config, ExportCursor, FinishInfo, Health,
    Mark, Policy, PolicyMode, SCHEMA_VERSION, TraceError, TraceStore,
};
