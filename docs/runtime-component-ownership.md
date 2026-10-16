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