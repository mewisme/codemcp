# Phase 11: Activity journal, Operation Center and owner-event status freshness

The existing Go event journal, dedicated runtime/tool-call/activity streams and Tauri runtime UI remain separate lifecycle owners. Phase 11 extends them without adding a second stream, service restart executor or mutation retry loop.

## System Center Operation Center

The System Center Activity tab renders a bounded twelve-row read-only, source-tagged projection from three already-mounted authorities:

- **Go**: the current run-scoped `RuntimeStatusStore` entries with `operation_id`, `operation_step`, owning status target, owner/phase/health and timestamp. IDs are actual Go component operation receipts, keyed by run and ID; the panel deduplicates target views. A Go `ready` step is **Verified** only with fresh, healthy, ready Go target state. Stale, missing, uncertain, degraded and in-flight states never become green merely due to an acknowledgment.
- **Rust**: the developer restart selector already owned by Tauri; visible only in Developer Mode for matching native target. `completed` is the native owner's terminal verified state, not a synthetic Go operation ID. Rust logs stay in the existing bounded Developer-only timeline, not a Go status target.
- **Tunnel**: the client-local reconnect timeline; timed-out/uncertain acknowledgments remain **Unverified** until a fresh Go readiness observation. No durable native ID is fabricated.

Operator buttons navigate to existing `/runtime` details or `/activity?tab=activity` journal rather than replaying operations. A safe retry/restart requires a fresh authorized Go capability binding and explicit disruption confirmation in full Runtime management; the compact panel never automatically retries, and source status does not grant authority. Go status only exposes the most recent component operation per target; **historical ledger list/detail authorization is not yet exposed** as a public capability and is not misrepresented as a durable browser. Any older/evicted receipt is an explicit gap.

The popover remains four tabs with the existing pinned header/footer and shared bounded ScrollArea; tool-call arguments/output are not embedded in the compact status UI.

## Runtime Activity/logs

Existing `runtime.events`, `runtime.activity`, `runtime.tool_calls`, executions/completions and Go `logs.query` keep their independent status/stream histories, request ownership and gap/resync handling. Runtime journal offers server-side minimum level, source and text query filters routed through `logs.query`; switching a filter resets cursor, selection and old results with the existing run/target/generation/workspace fencing. The UI surfaces omitted oversized log records and expired cursor messages rather than claiming complete history. The 100-per-page and 500-visible cap remain honest boundaries. `/activity?tab=processes` is now a supported deep link. Detailed tool calls continue to load via the authenticated `activity.view` projection with existing public-event redaction.

## Go status hub owner events

One hub remains bound per runtime run, with its existing signed query cursors, scoped deltas/tombstones and five-second passive fallback. On attach, the hub now subscribes to the committed event streams already owned by the agent manager, approval manager, execution hub, background process manager and completion service **before** its initial snapshot. A bounded one-slot invalidation wake coalesces event bursts. The shared hub then runs its existing single-flight, passive, sanitized owner snapshot reader; individual event messages/arguments/stdout/secret fields are never supplied to the status hub. Execution output-only events are explicitly ignored as compact status changes; execution start and terminal transitions are recognized. Each subscription is cancelled, joined and unsubscribed on run replacement. Overflow requires a full successful refresh before the owner subscription is acknowledged, with bounded retry on transient read errors.

The existing service scalar counters include approval pending, execution active and process running. Agent and completion service records add a single allowlisted numeric `event_sequence` detail so committed transitions advance the status revision without an unsafe manager `List/Get/Wait` or network probe in `Query`/long-poll. The Go execution status projector now correctly treats `success` and `cancelled` as stopped and `failed`, `timed_out` and `interrupted` as failed. The detailed agent/approval/execution/process records remain behind their separate authenticated domain operations and streams, not in a broad compact status payload.

### Known boundaries

The status reader projects service counters rather than individual per-agent/approval/process status targets: existing canonical domain inspectors and streams still own instance detail. Notification/Telegram/tunnel readiness is refreshed by existing committed runtime/service activity and the passive owner snapshot; we do not add provider callbacks on status reads. Durable historical operation receipts and explicit native attempt IDs would require new authorized owner contracts. Stream history remains bounded, so gaps and resync are visible rather than silently synthesized.

### Verification

Go integration tests observe real committed completion, execution start/terminal and approval pending/deny changes through scoped hub cursors without calling manual `Refresh`, including payload leak checks and run-close rejection. Go projector tests exercise actual execution terminal status vocabulary. Desktop model tests exercise source provenance, run/target fencing, stale Go receipt, failure/unknown states and tunnel timeout. Activity tests cover journal filters, omission, process deep links, browser navigation and the live tool-call inspector. The existing app regression protects System Center's ScrollArea, native WebView parking, Developer Mode gate and compact routing.
