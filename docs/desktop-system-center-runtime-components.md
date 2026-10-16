# Desktop System Center and runtime components

System Center is a compact four-destination view: Overview (including Issue Center), Services, Activity and Tools. Its existing titlebar-right status-tone trigger, native WebView parking, responsive Popover, pinned header/footer and content-only ScrollArea are preserved. Advanced management stays on the `/runtime` route, and disruptive service actions use the shared trusted shadcn confirmation dialog.

## Go health and runtime component explorer

Both System Center Services and the full Runtime page reuse `RuntimeComponentsExplorer` over the one session-bound `RuntimeStatusStore`. It displays Go-origin `service:*` and `integration:*` records, not a second native readiness inventory. Search matches canonical ID, owner, phase, health and reason. All / Issues / Ready / Disabled filters, bounded 100-row expansion, in-place detail and canonical owner/phase/health/generation/revision/observation/operation-step fields work from the same snapshot. On status loss, the component list is invalidated and shown as Unknown; there is no green fallback.

The Overview Issue Center surfaces degraded, failed or unavailable status before active-progress presentation. Activity previews canonical Go operation identifiers and steps plus the existing ordinary tunnel events; it is not a replacement for the full journal/history. Tools holds appearance and contextual Runtime diagnostics; verified WSL source, developer operations and Dev Restart logs appear only when Developer Mode is enabled. The Runtime page now labels native startup prerequisites separately from Go component health; its Dev Restart lifecycle component is not mounted in normal mode.

## Independent service restart authority

The inspector may offer an independent **Restart** only for a current Go `service:` target which advertises a `restart` action with both `supported=true` and `allowed=true`, a nonstale status, valid configuration and current target revision. It never maps a service action to a whole-runtime restart or invents a service start/stop control.

The confirmation shows the selected service and interruption risk, captures the target/run/switch generation and status revision, then performs a fresh `runtime.status.sync({target})` inspection. If authorization, revision, run or live binding changed, the action is denied. Otherwise the existing `runtime.service.restart` operation is invoked through the authenticated native Desktop gateway with explicit confirmation and Go-owned `Name`. ACK displays **request accepted**, not Ready; the inspector only reports terminal Ready after observing a newer Go status target revision with healthy, ready, nonstale owner state. Timeout reports readiness **unverified**. Status disconnect, run replacement, stale data and denied permissions never convert the operation to success.

**Current capability gap:** the Go guarded component action ledger does not yet expose service-specific `allowed=true` through the Desktop status projection. Current projection correctly publishes actions as supported but unauthorized, so generic quick-action buttons remain disabled in production until an authenticated Go authorization/operation adapter proves allowance. This is intentional fail-closed behavior, not a completed authorization integration or a reason to bypass the ledger with raw Desktop input. The existing standalone tunnel reconnect action and whole-runtime lifecycle remain independently owned and gated.

The full operation browser, workspace-scoped CodeGraph actions, source-managed installation, detailed logs and high-risk resource mutation remain in their designated capability phases. No additional Go service/status store, polling loop, native WebView geometry authority or shell executor was created.

## Validation

The Desktop suite checks filtered dynamic components, no accidental action authority for unsupported/stale/disabled or mismatched target generations, reinspection before mutation, confirmation, post-ACK terminal proof, per-run status invalidation, visible issue priority, Developer-only data redaction and the four-tab System Center layout. The phase also retains full Desktop test, TypeScript and lint gates.
