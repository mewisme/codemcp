# CodeMCP diagnostics foundation

This is the **frontend transport-neutral diagnostics collector**, not a WebView-specific
logger. It has no React, Tauri, OpenAI, file-system, network, or Go dependencies.

`collector.ts` exposes a bounded collector and a frontend singleton.
`export.ts` handles the optional local JSON download. Producers own their
own detectors and sampling cadence, e.g. `openai/surface-diagnostics.ts`
owns WebView geometry thresholds while this package only owns storage,
retention, cross-source incident snapshots and the export envelope.

## Versioned envelope (`schema_version: 1`)

- `producer: "codemcp"`, `generated_at`, `retention_seconds`.
- `events[]: { sequence, at, source, kind, values }`, timestamps in Unix ms.
- `incidents[]: { at, source, reason, events[] }` with before/after context
  across **all** sources, not only the source that triggered the incident.
- `values` is a *flat* map of finite numbers, booleans or null; text values,
  URLs, IDs, traces, cookies, error messages, serialized payloads, personal
  data and document contents are not part of the schema.
- Source/kind/reason are static, lowercase, stable category names written
  by each adapter (e.g. `desktop.webview`, `bounds-applied`), not dynamic
  identifiers derived from user/runtime state.
- The default collector retains at most 240 current events in 120 seconds
  plus at most four capped incident snapshots with 15-second follow-up.
  Only the user-triggered export writes a file; there is **no** upload or
  background disk persistence.

## Extending later

1. Implement a producer in its owning feature (runtime, IPC, setup, native,
   approvals, etc.) which maps its source data into this **numeric-only** schema.
   It can call `diagnostics.record("desktop.runtime", "reconnect", { ... })`
   and `diagnostics.captureIncident(...)` without importing OpenAI modules.
2. Extend cross-process ingestion using a separate trusted transport adapter:
   sanitize and bound untrusted Go/Rust/other-client data before adding them
   to this collector. Do not couple runtime/control-plane authority or auth
   lifecycles to diagnostics.
3. Reuse the same versioned envelope in other languages/clients when needed.
   Add a new `schema_version` when changing wire semantics; readers should
   ignore unknown *numeric* fields and retain the original source namespace.
4. The Desktop Developer action exports the **shared** snapshot, so new
   producers require no new buttons or independent ring buffers.

This module is the reusable core for Desktop. It does **not** claim that Go,
CLI/TUI, Telegram or other processes are currently collected or connected.
