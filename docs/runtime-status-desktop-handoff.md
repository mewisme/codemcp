# Runtime status and lifecycle — Desktop client contract

The Go runtime remains the sole authority for component inventory, observations,
status revisions, run-scoped operation progress and lifecycle actions. This is a
consumer integration contract; it does not grant Desktop or React an independent
service restart, browser lease, session store, or status polling authority.

## Versioned read wire and fixtures

The initial **unreleased** `schema_version` is `1`, owned by
`internal/runtime/statussync`. The checked-in decoder/encoder contract fixtures
are maintained with the Go tests; external clients should use them to test
their typed decoders and full/delta merge semantics:

| Fixture | Consumer expectation |
| --- | --- |
| `internal/runtime/statussync/testdata/wire-v1/full.json` | Replace visible target cache on a full snapshot. Runtime ready does not imply Tunnel ready; actions can be supported but not allowed. |
| `internal/runtime/statussync/testdata/wire-v1/delta.json` | Merge changed target by ID and delete tombstoned `removed` IDs; observe operation step and verified healthy readiness. |
| `internal/runtime/statussync/testdata/wire-v1/unchanged.json` | Keep the cache unchanged after a wait timeout; `targets`, `removed`, `errors` must be arrays, not `null`. |
| `internal/runtime/statussync/testdata/wire-v1/resync.json` | Discard the previous scope/run cache and replace it from a full snapshot; a disabled optional integration cannot be ready. |
| `internal/runtime/statussync/testdata/wire-v1/paged.json` | Use `next_page` and the signed response `cursor` together; do not finalize full-cache replacement until all pages are assembled for the same snapshot. |

Fixture cursors are **illustrative invalid HMAC tokens**. Never submit them to a
running server, treat them as reusable sessions, or construct a cursor in a
client. Go signs and verifies real cursors against the current run, principal,
grant, selector, workspace and revision. Additions to a released schema must
follow the released compatibility/versioning policy; do not bump `v1` merely
to represent intermediate unreleased development commits.

Required envelope fields: `schema_version`, `run_id`, `revision`, `cursor`,
`mode` (`full`/`delta`), `changed`, `resync_required`, `targets`, `removed`,
`errors`. A paginated full result may include `next_page`. Target fields are
`id`, `kind`, `owner`, `phase`, `health`, `ready`, nullable `enabled` and
`configured`, `generation`, `revision`, UTC `observed_at`, `stale`, and optional
safe `reason_code`, `operation_id`, `operation_step`, numeric `details`, and
`actions: [{action, supported, allowed}]`. Absent optional fields and nullable
tri-state fields must not be collapsed into an invented `ready: true`. Do not
present an action solely because `supported` or `allowed` was observed: the
mutation owner rechecks current authorization, risk and generation.

Typed target IDs have the form `runtime` or `<kind>:<opaque-id>` where the
recognized kinds are `service`, `upstream`, `integration`, `agent`, `approval`,
`execution`, `process`, `workspace`, `desktop`. The opaque suffix may contain
`:` and does not authorize access by itself. Do not derive a workspace grant
or physical WebView identity by parsing the suffix.

## Authenticated read and cache algorithm

Only the local Go runtime-control server mounts `GET /sync/status`; the public
MCP listener, tunnel, browser and React application do **not** expose or
consume its bearer directly. For CLI/TUI the Go client
`runtime/control.QuerySyncStatusAt` reads the existing local control state,
authenticates the bearer and verifies the response run. For Desktop, the
trusted Rust/native transport must obtain status from a Go-owned,
session/target/run-bound authenticated adapter and return a typed, redacted
projection to React. A browser-accessible fetch using `.runtime-control.json`
is not a supported implementation.

| Selector or limit | Contract |
| --- | --- |
| `target=<id>` | Exactly one authorized typed target, or indistinguishable `404 target_unavailable` for absent/denied. |
| `targets=<id1,id2>` | Up to 100 unique typed targets, no concurrent `target`. |
| No target selector | All targets visible under the **server-created** grant, subject to 512-target pages. |
| `workspace_id=<id>` | Narrows a previously granted workspace; never adds permission. |
| `since=<cursor>&wait_ms=<ms>` | Authenticated delta wait, 0–25,000 ms; without `since`, the first full read is immediate. |
| `page_after=<next_page>&page_cursor=<cursor>` | Continue a full all-target snapshot with identical workspace/selector/run/grants. `409 page_snapshot_changed` means restart the full read, never combine generations. |
| Resource limits | 64 admitted concurrent requests, 16 KiB query, 1 MiB JSON body, at most 512 returned targets/page, 35-second route-specific CLI HTTP timeout. |

Use a cache key containing **run ID, authenticated principal/grant, workspace,
target selector and connection generation**. Subscribe or request a cursor
from the owner; perform a full read (and finish all pages) before exposing the
new cache as complete. For subsequent deltas: reject stale run/cursor/scope,
merge `targets` by full typed ID and apply `removed` tombstones; on
`resync_required`, invalidated grant, pagination conflict, missed revision or
reconnect, clear stale state and request a fresh full snapshot. An unchanged
delta advances cursor state without fabricating an operation or health event.
On runtime shutdown mark Go status offline/unknown; never carry `ready` across
runs. Rust retains separate responsibility for native/offline detection.

Go returns sanitized JSON error codes: `400 invalid_query`, `401` for bad
bearer, `404 target_unavailable` for both absent and unauthorized resources,
`409 page_snapshot_changed`, `413 narrow_selection_required`, and `503 busy`,
`scope_unavailable` or `status_unavailable`. Do not display untrusted raw
owner/provider errors or distinguish resource existence by another probe.

## Canonical operations and ownership

| Operation ID | Existing owner | Allowed consumer behavior |
| --- | --- | --- |
| `runtime.status.sync` | `statussync.Hub` through the authenticated Go read adapter | Read-only full/delta/status wait. CLI/TUI and authenticated Telegram global subset already consume it. |
| `runtime.service.list` | Legacy application/runtime-control services list | Retain existing CLI compatibility and restartable service names; not the all-component status catalog. |
| `runtime.service.restart` | Go `App.RestartService` and the existing guarded runtime-control service restart | Manual restart or Tunnel-only reconnect alias after operator confirmation and owner preflight. Never invoke because a status badge shows a problem. |
| `integration.codegraph.workspace.sync` | CodeGraph domain application operation | Workspace/resource-scoped refresh; not a generic restart or globally executable control. |
| `shell.reset` | Authorized shell domain operation | Workspace/session-specific state reset with explicit loss/confirmation; never a global shell service restart. |

`App.ComponentDescriptors` is a **read-only projection** over Go owners and
the existing restartable aliases, not an independent mutable registry.
`App.ExecuteComponentAction` is a guarded Go-only wrapper delegating to
`App.RestartService`; it is **not** a public generic JSON POST endpoint.
Run/target generation, operation ID, capability authorization, approval,
disruption consent and current owner state must be rechecked on every
mutation. Restart ACK means the owner accepted a command; the UI may mark
ready only after a new owner-observed `phase=ready`, `health=healthy`,
`ready=true`, `stale=false` status. `degraded` after a partially executed
restart is not guaranteed rollback. Tunnel does not auto-restart on poll
errors, and `cm restart` still means the released full runtime lifecycle.

## Consumer migration and authority boundary

| Consumer | Current source of truth | Typed Desktop integration boundary |
| --- | --- | --- |
| Go App service/upstream/catalog | `internal/app/component_catalog.go`, `component_status_read.go`, lifecycle owners | No Desktop replica of Go owners, service registry or lifecycle controller. |
| Single revisioned status source | `internal/runtime/statussync`, `App.AttachStatusHub` | One authenticated, cache-keyed status binding with full/delta/resync and invalidation; no per-feature polling for Go health. |
| CLI and TUI | `application.ReadRuntimeComponents`, `runtime/control.QuerySyncStatus` | Reuse projection semantics. Retain offline/service control fallback; do not expose loopback bearer to React. |
| Telegram | Application dispatcher `RuntimeStatusSync`; App server-created seven-global-target allowlist | Keep callback/pairing authorization. No workspace, managed-agent or approval instance leakage from Telegram status. |
| Desktop Rust transport | Existing `desktoptransport`/`desktopprotocol` run, session and target binding | Host authenticates Go and forwards a typed projection; reauthorize per principal/workspace, fence stale connection and run, implement gap recovery. Go does not own physical WebViews. |
| Desktop React | Rust-owned typed runtime client and status cache | Render healthy/unknown/degraded/offline plus current operation progress and explicit allowed actions; never read Go state file or invoke a generic owner method. |
| Native WebView and browser | Rust-native WebView surface owner; Go browser `Manager` profile/lease owner | Rust owns physical view, Go owns agent profile leases. Neither a Go status ACK nor a browser profile snapshot proves physical view readiness. |
| Logs, approval, agent, execution and rich events | Their existing scoped domain streams/APIs | Keep payloads and credentials out of compact `Target.details`. Fetch authorized detail separately. |

No shared ChatGPT conversation/session service, direct cross-client chat lease,
temporary/normal/recent session store or headless-chat provider is supplied by
this contract. A client must not simulate those capabilities using browser
profile ownership or a fabricated status target. Windows native runtime and
physical WebView behavior require separate host-side acceptance testing;
Go cross-compilation alone is not such proof.