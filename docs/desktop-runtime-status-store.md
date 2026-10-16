# Desktop canonical runtime status store

Desktop's Go-backed component health is owned by one `RuntimeStatusStore` mounted in `DesktopControlCenterShell`. It consumes the existing typed `DesktopRuntimeClient.syncStatus()` and Go's signed, scope-filtered `statussync.Hub`. The native protocol, auth and transport remain unchanged.

## Session identity and lifecycle

Every store is constructed with the bound `targetId`, `generation`, `runId` and the bound runtime client. React replaces the store when the attached native target, switch generation or run changes. The corresponding Go scope is resolved from the authenticated Desktop session on every status request; workspace and principal authorization are never inferred from a UI selector. The cached snapshot exposes source `go-status-sync`, native identity fields and the current revision, cursor and sequence.

Consumers use `useSyncExternalStore` through one context. Their subscriptions share one in-flight Go request and a reference count; the final unsubscribe closes the loop and invalidates old data. The single read loop starts with a bounded atomic full scan of signed 24-target pages, continues with 15-second long polls using the last signed cursor, applies changed targets and removed IDs, and requires full replacement on gap, invalid cursor or `resync_required`. A page collision, downgraded schema, failed request or regressed revision clears existing health before retrying with bounded backoff. Late results from disposed sessions cannot publish to the next session's consumers.

A status snapshot never grants permission to execute actions. Canonical `actions[].allowed` is only a presentation hint; Go remains the lifecycle/permission/confirmation authority. Sensitive approval payloads, rich tool results, bearer tokens and mutable native geometry do not enter this store.

## Consumers and provenance

- System Center uses Go `service:*` and `integration:*` status targets, including the tunnel, rather than duplicating native service-readiness observations. Go health values show an explicit `Unknown` when unavailable or stale; it never presents unobserved health as `Ready`. Runtime connection/ownership state remains native, as does the separate Developer Restart lifecycle.
- Home and Connections project their compact service health from the same store, while workspaces remain an authorized domain list query. They do not poll the legacy `status.overview` independently when the shared store is available. Workspaces are guarded by the current runtime client identity.
- Tunnel reconnect keeps its existing `runtime.service.restart` operation, ACK/timeout handling and success criteria, but uses a **new canonical tunnel target revision** plus a ready/healthy producer observation to confirm a post-ACK recovery. It does not run a second `status.overview` polling loop inside Desktop shell. The previous legacy hook remains available when rendered without the shared provider, protecting standalone usages/tests.
- Approval attention and the Approvals management page use changes to Go approval target IDs/revisions to trigger bound, single-flight hydration of actionable requests and grants. Lost notifications do not silently prevent attention: a bounded 30-second detail refresh remains as a recovery fallback, not an independent status-health feed. Local expiry countdowns and approval dialog timers are not network polling.

This phase changes the status data source, not the System Center V2 interaction design, general operator agent/event transports, Rust attachment inspection, OpenAI native WebView placement, or the later full capability parity screens.

Validation: store refcount, atomic paging, delta/removals, gap/resync, stale input, wrong run, detached requests; canonical System Center/native provenance; tunnel revision versus ACK; approval single-flight; workspace and titlebar regression suites; TypeScript, ESLint and full Desktop Vitest regression.
