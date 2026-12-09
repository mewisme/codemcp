# ADR-0035: Operation registry, safe deactivation and permission modes

Status: accepted.

## Context

The gateway recorded each tool call in the coordinator's journal but nothing showed what was running, what a long-lived
process, test, debug session, browser session or chat task was, or why a workspace could not be released. Deactivating
silently killed whatever the host still ran. Approval was all-or-nothing: every effectful call asked, with no way to
choose a lighter or stricter policy, and the one place that could express policy (the approval step) had no notion of it.

## Decision

1. **Calls and resources are different things.** Calls stay in the coordinator journal (schema 2 adds ingress, start and
   update time, a safe summary and a requested-stop flag). Resources stay with their owners. The gateway builds the
   registry views on request from both and from the browser manager, linking a resource to its creating call. No new
   table, no second source of truth, no duplicate rows.
2. **Stopping goes back to the owner, from the person's window.** `operations.stop` runs over the local IPC channel as the
   holder; the gateway asks the owner (`host.cancel`, `operations_stop`, browser close). Requested and confirmed are
   different states; unknown stays unknown. Debug sessions the user started are never stopped.
3. **Deactivation is explicit.** It refuses while MCP-owned work runs. *Stop eligible & Deactivate* quiesces admission,
   stops what can be stopped, waits for confirmation and only then releases the lease. Unknown outcomes need an
   acknowledged reconcile.
4. **Permission modes live in Rust.** Five modes decide ask/auto/deny per category in one function. They do not grant
   authority: scopes, ownership, review, validation, rate limits and audit are unchanged. The default is Ask for Approval;
   Full Control needs confirmation and is never inferred; a change ends session grants and never approves an open prompt.
5. **Approvals show complete detail or fail closed.** Large proposals open a trusted, CSP-restricted detail panel decided
   only from the extension host; a missing, shortened or oversized subject denies.

## Consequences

- Deactivation behaves differently: running work must be stopped first (the UI offers it in one step).
- `coordinator.reconcile` needs `acknowledged: true`.
- The host gains two internal tools (never advertised) and `host.cancel`; the journal gains columns (migrated in place).
- Timing: a stop of a process tree can take up to a few seconds to confirm; the page shows it as requested until then.

## Alternatives

- A separate resource table in the coordinator: a second truth that drifts from the process and debug registries.
- Killing everything on deactivate (as before): hides the cost, and unknown outcomes cannot be told apart from stopped.
- Letting a mode grant scopes (Full Control as admin): would let a mode widen a limited tunnel; rejected.
- Putting the policy in the extension: policy lives only in Rust (ADR-0018).
