# Desktop canonical runtime status sync

Desktop exposes the existing Go `runtime.status.sync` read through `desktop_runtime_invoke`, over the authenticated Rust Desktop protocol. The runtime's existing `statussync.Hub` is the only status revision owner. No second HTTP endpoint, bearer in JavaScript, client-side status cache or standalone polling service is introduced.

## Authority and wire contract

The Go Desktop server obtains a fresh `SubjectDesktopOperator` scope from the same application workspace authority used by runtime-control. Only after the Desktop protocol authenticates the runtime/target/run/session binding can a status request reach the hub. The canonical operation catalog must advertise `runtime.status.sync` as a bound Desktop operator read. Target filters and `workspace_id` only narrow the current Go grant; forbidden and missing targets return the same not-found response.

React uses `DesktopRuntimeClient.withBinding({ targetId, generation, runId }).syncStatus(query)`. The bridge reuses the existing native operation gateway; Rust validates current target/run/generation before dispatch, validates the returned status schema/run, then rechecks the active connection and captured client after the read. A replacement or disconnect rejects the old response. A client should discard a prior snapshot on any target/run/generation change, disconnection or explicit `resync_required`; the phase introducing the shared status projection will own its UI subscription and derived views.

The version-1 request carries a typed `input` object inside the canonical operation envelope:

| Query | Behavior |
| --- | --- |
| `{}` | First bounded full page of permitted targets. |
| `{ "target": "service:tunnel" }` | Full snapshot for one target. |
| `{ "targets": ["service:tunnel", "runtime"] }` | Full snapshot for listed targets. |
| `{ "workspace_id": "ws_allowed" }` | Scope-filtered full snapshot. |
| `{ "since": "<signed cursor>" }` | Delta from last revision; invalid/evicted cursor returns `mode: "full"` with `resync_required: true`. |
| `{ "since": "<signed cursor>", "wait_ms": 20000 }` | Cancellable bounded long-poll using Go Hub wakeups; no per-target frontend polling. |
| `{ "page_after": "<last target ID>", "page_cursor": "<signed cursor>" }` | Next bounded full page, rejected as stale if revision or authorization scope changes. |

Go keeps original status fields: `schema_version`, `run_id`, `revision`, `cursor`, `mode`, `changed`, `resync_required`, sanitized `targets`, `removed`, `errors` and optional `next_page`. Full catalog pages are limited to 24 targets, concurrent requests to 32 and wait to 20 seconds, under existing Desktop request deadline and 48 KiB protocol payload cap. Large selective deltas return a bounded too-large error; the client must narrow scope or restart with a page, not silently drop results.

Only the Go status hub computes ownership, target action eligibility, signed cursors and redacted health. The Go control-server bearer remains server-side and is not loaded, passed or serialized to Desktop. The availability of `actions[].allowed` is advisory, never authority to mutate a component. Lifecycle actions keep their existing canonical operation, confirmation and Go authorization.

Negative-path tests cover unauthorized workspace/target, wrong run, malformed query, duplicate targets, malformed or transferred pagination cursor, wait backpressure, stale Rust reply, unbound Desktop client and replaced-run response. UI replacement of existing status widgets is separate from this transport-phase bridge.
