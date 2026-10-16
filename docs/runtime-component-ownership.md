# Runtime status and component ownership inventory

This is the read-only baseline of existing CodeMCP owners and wire contracts.
It does not introduce a second domain registry or grant new restart privileges.

## Runtime and transport boundaries

| Surface | Existing authority and location | Invariant to preserve |
| --- | --- | --- |
| `cm restart`, `cm up/down` | `internal/application/runtime.go`, `internal/service/lifecycle.go`, `internal/cli/serve.go` | Managed service definition, runtime owner/PID, shutdown and full replacement remain distinct from component restart. Never silently implement component recovery using the full runtime restart. |
| Runtime `/status` | `internal/cli/serve.go` status closure, `internal/runtime/controlserver/server.go`, `internal/runtime/control/client.go` | Local runtime-control bearer; `RuntimeStatus` retains PID/run ID, lifecycle, readiness, MCP listener and tunnel diagnostics. Client validates response PID against discovered run. |
| `/status/wait` | `internal/cli/serve.go`, `internal/runtime/control/client.go` | Both legacy `lifecycle` and `fingerprint` selectors remain valid; a wait returns a full `RuntimeStatus`, including on timeout/cancellation. The fingerprint currently covers only selected fields and is not a per-resource revision. |
| `/services` and `/services/restart` | `App.RestartableServices/RestartService`, `controlserver.Options`, `application.ListRuntimeServices/RestartRuntimeService`, `cm service` | Bearer-required; response shapes `{pid,services:[names]}` and `{ok,name,pid}` remain stable. Acknowledgement is not readiness. Unknown/disabled services and non-running runtime fail without full-restart fallback. |
| MCP HTTP `/health` | `App.MCPHandler` (`internal/app/app.go`) | Minimal liveness `{"ok":true}` only, not status/operation authorization. No new private management route on this public listener. |
| Desktop runtime | `internal/runtime/desktoptransport`, `internal/runtime/desktopprotocol`; native `desktop/src-tauri/src/native` | Go owns authenticated runtime/session/target-bound wire state; Rust alone owns physical native WebViews and profile attachment; React is only a scoped presentation consumer. |

The control server is loopback-bound and stores a per-run bearer token in the runtime state file. This bearer must never enter public status projection. `serve` uses `operationMu` for reload, component restart and shutdown; `App` additionally uses `serviceRestartMu` and its own long-lived `runtimeCtx`. Their synchronization is not a single domain transaction yet. The existing `/status/wait?fingerprint=` implementation subscribes to activity events and performs a 20 ms fallback comparison; it is **not** a revisioned notification hub. Both limitations must remain visible until safely replaced.

## Sources and action eligibility

| Component or resource | Canonical Go owner / read source | Current independent action (not a readiness promise) |
| --- | --- | --- |
| Runtime and managed backend | `internal/cli/serve.go`; `internal/service`; `internal/runtime/control` | Full up/down/restart is lifecycle-owned, not a component action. |
| OpenAI tunnel | `tunnel.Client.Status/Snapshot`, `internal/tunnel/poll_watch.go` | `cm service restart tunnel`, manual only; passive polling must never trigger an automatic restart. |
| Telegram worker, pairing and Mini App | `telegram.Runtime.Health/Diagnostics`, `telegram.PairingStore.Status`, `telegram.LogsMiniAppRuntime.Health` | `telegram` restart requires App/config; pairing and Mini App are separate inspect/reconcile owners. |
| Approval explanations | `application.ApprovalExplainService.Status` | `approval-explain` restart if instance exists, subject to App lifecycle. |
| Approval notification bridge | `notification.ApprovalBridge`, `notification.Coordinator.Status` | `approval-notifications` restart if bridge exists; provider/coordinator are not independently restartable via legacy list. |
| Background notification bridge | `notification.BackgroundJobBridge`, process terminal subscriptions | `background-notifications` restart if bridge exists; jobs, completion hooks and delivery records remain domain-owned. |
| Upstream servers | `upstream.Manager.List/Get/ListStatuses/CheckHealth`, `tools.RestartUpstreamProxy` | `upstream:<id>` for **enabled** listed servers only; ID may contain `:`. No automatic reconnect or external check from a status-only read. |
| MCP HTTP listener, config/reload, OAuth | `app.App.MCP`, `app.ReloadConfig`, OAuth store/flow manager | Inspect/configure/reload; no independently restartable legacy service. Listener swap/rollback belongs to `serve` reload. |
| Workspace and containers | `tools.Runtime.Workspaces`, `application.WorkspaceService` | Scoped read/reload/reconcile; never pretend a workspace has a process restart. |
| Agents, completion, execution/process, shell | `agent.Manager`, `history/completion.Service`, `runtime/shell` managers | Inspect, cancel, terminate or recover by domain operation; **not** component restarts. Snapshots may carry secrets, prompts or results and must be projected/redacted before a shared status cache. |
| Integrations (CodeGraph, RTK, TypeSafe, semantic, browser, ChatGPT Web) | `tools.Runtime`, `application` integration services, `integrations/browser.Manager.Snapshot` | Refresh/reconcile/inspect depending on owner; native WebView state advertised by Rust, not created by Go status. |
| Product telemetry, CFTunnel, local notification providers | `application.TelemetryService`, `application.CFTunnelService`, `notification.Coordinator` | Existing configure/inspect operations; unsupported independent restart must be reported honestly. |

The five existing fixed restart aliases are `tunnel`, `telegram`, `approval-explain`, `approval-notifications`, `background-notifications`. Dynamic `upstream:<id>` entries follow them in the order returned by the upstream owner, with disabled/empty IDs omitted. `App.legacyRestartableOwners` is the internal owner-labelled source of this **existing subset only**; `App.RestartableServices` retains its released string projection. This is not a catalog of every component and is not a new authorization mechanism.

## Consumers and data boundaries

- **CLI:** `application.RuntimeStatus`, `ListRuntimeServices`, `RestartRuntimeService`, and `internal/cli/status.go`; the `cm service` command consumes the existing string names without inferring health.
- **TUI:** `internal/interface/tui/page/runtime.go` uses application runtime/service operations; it is not a separate provider.
- **Telegram:** `internal/telegram/navigation.go` and application status/inspection services expose scoped presentation; Telegram Bot API polling, offset and pairing remain under the Telegram owner.
- **Desktop:** Go desktop transport/protocol publishes binding-scoped runtime streams; the Rust launcher and React status badges consume the bound target/run and must reject stale session state. Native surface controller details stay Rust-owned.
- **History and inspection:** approval, execution, process, agent, event and tool-call feeds are separate from a compact status read. Keep cursor, redaction and workspace authorization on those owners; do not copy full event payloads into a status snapshot.

Any future single/list/all status query must require the existing authenticated runtime boundary and bind results to a run, target and authorized workspace. An offline runtime cannot serve such an endpoint; the local CLI/native launcher still owns offline detection. Versioned target descriptors, action catalog, revisioned hub, polling API and client migrations are separate changes, not implied by this inventory.

## Typed sync-status contract (unreleased version 1)

`internal/runtime/statussync` now owns the typed Go-only wire model and read authorization guard. No HTTP route, dynamic registry, polling hub or mutation mechanism has been installed by this contract. The first unreleased `schema_version` is `1`; subsequent pre-release edits can change it in place under CodeMCP's released-schema rules.

- **Target IDs:** exactly `runtime` or a typed prefix and nonempty opaque local ID: `service:<id>`, `upstream:<id>`, `integration:<id>`, `agent:<id>`, `approval:<id>`, `execution:<id>`, `process:<id>`, `workspace:<id>`, `desktop:<id>`. IDs are validated, bounded to 256 UTF-8 bytes and reject path traversal, control characters and whitespace. Local IDs containing `:` remain supported for existing upstream aliases.
- **Target projection:** `id`, `kind`, `owner`, `phase`, `health`, `ready`, optional tri-state `enabled`/`configured` (nullable booleans), `generation`, `revision`, UTC `observed_at`, `stale`, coded `reason_code`, `operation_id`, enumerated numeric `details` and explicit per-action `supported`/`allowed`. `unknown`, `disabled` and `unsupported` are first-class states. Unredacted errors, logs, prompts, results, bearer credentials and arbitrary owner-specific detail fields have no slot in the wire model.
- **Envelope:** `schema_version`, `run_id`, `revision`, opaque `cursor`, `mode` (`full`/`delta`), `changed`, `resync_required`, `targets`, `removed`, `errors`. The three collections must be arrays, not null; target identity may appear at most once across updates and tombstones. Construction and validation are read-only; production cursor issuance, ring and tombstone retention will be owned by the future status hub.
- **Grant origin:** `statussync.NewScope` accepts a `Grant` only from a trusted, authenticated *server-side* adapter. `SubjectRuntimeOperator`, `SubjectDesktopOperator` and `SubjectManagedAgent` are distinct. Login/bearer/session/agent claim validation is still owned by the existing `auth`, `desktopprotocol` or `agent` domain; no untrusted HTTP `workspace_id` or `target` parameter may be decoded into an authorization grant. Grant construction is fail-closed without principal, run, explicit resource scope and either an explicit target allowlist or trusted all-target privilege.
- **Read selection:** `Scope.Select` checks exact current run, workspace allowlist, target allowlist, optional narrower workspace selector and canonical producer-bound workspace, not the query's declared ownership. Managed agents may never request global/all-target access, must be bound to exactly one workspace plus an active claim, and require a *live* owner-provided `ClaimStillValid` callback on each read. Agent-bound projections require matching owner ID and generation; revoked or replaced claims cannot reuse an earlier scope. Unknown and unauthorized requested IDs share the same generic error, without returning an existence-sensitive name or partial results. Selection copies mutable fields so consumers cannot alter owner snapshots.
- **Action policy:** `actions` are visibility/eligibility hints only. They do not authorize mutation, replace `controlguard` or override existing service/agent authorization. Future action and operation ledger work must revalidate current authority and generation at execution time.

New contract and negative-path tests cover cross-workspace, wrong-run, unauthorized/existing-vs-missing IDs, forged workspace association, managed-agent generation changes and revocation, invalid selectors, unsafe detail/error fields, immutable snapshots and legacy route isolation. Subsequent phases will bind domain producers, status subscriptions/cursors and the authenticated `GET /sync/status` endpoint; until then there is deliberately no new network or user-visible management surface.