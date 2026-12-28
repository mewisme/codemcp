# Coordination: one active workspace per machine

**Language:** English · [Tiếng Việt](../vi/concepts/coordination.md).

One gateway process per local machine (OS file lock on `owner.lock` in the per-user state directory) holds a SQLite
lease. At most one window holds it; `none` is a valid resting state and nothing activates on focus, reload or restore.

## Invariants (tested)

1. At most one `active` lease; the audit of persisted grants never finds overlap.
2. `generation` is strictly monotonic, survives restarts, and is re-seeded above any earlier value after database loss.
3. Admission (gateway) and execution (UI window, then workspace host) each re-check window id, workspace identity and
   generation. A stale call fails with `NotActive` / `WorkspaceChanged`; it is never routed to the new workspace.
4. Operation ids are single-use. After a gateway restart, in-flight effectful operations become `unknown` and are never replayed.
5. `blocked` is left only by an explicit reconcile. Ordering never uses wall-clock time.

## States and transitions

| From | Event | To |
| --- | --- | --- |
| none | activate | active (generation + 1) |
| active | another window activates, nothing effectful open | active for the new window |
| active | another window activates, effectful call open | transferring, then the call finishes → handoff; deadline → blocked |
| active/transferring | holder's connection drops, nothing effectful open | none |
| active/transferring | holder's connection drops or its workspace host disconnects with an effectful call open | blocked |
| active | holder changes its workspace folders | none (or blocked with an open effectful call) |
| blocked | reconcile | none |
| active | reconcile | active; its operations of unknown outcome no longer block |

Read-only calls in flight are cancelled during a handoff; effectful calls (write, execute, network, control) are waited for.
While the lease is `transferring`, the holding window keeps its generation: MCP server connections, browser sessions and
agents of the workspace stay open until the lease leaves. New calls are refused in that time, including calls made by an
`execute` cell or an agent that is still running. The wait ends after 2 minutes (`codemcp.timeouts.waitSeconds`); the workspace is then `blocked`. The call is
not stopped: it runs to its end or its own timeout, returns its result, and can be stopped on the Operations page of its
window. Reconciling ends the lease and stops what still runs. A handoff that was waiting when the gateway stopped gets a new
deadline after the restart.

## Recovery

`blocked` means a command may still be running somewhere. CodeMCP cannot verify or terminate remote processes. Check
the workspace (terminal, running processes), then run **CodeMCP: Reconcile Blocked Workspace**: it lists the operations whose
outcome is unknown and asks you to confirm that you checked them (the gateway refuses without `acknowledged: true`). A corrupt
coordination database is renamed `coordinator.db.corrupt-<time>` and a new one starts with higher generations.

An active workspace can have operations of unknown outcome too: a call that outlived its deadline, or one that ran while the
gateway was replaced. They keep the workspace from being released. The same command clears them after the same confirmation; the
workspace stays active and calls that still run are not touched.

When the gateway ends (the window that started it closed or reloaded, a crash, **Restart Gateway**), the other windows start a new
one and the active workspace keeps its lease. Processes, debug sessions and kernels it started keep running meanwhile; no new call
runs until the window is connected again. They are stopped when the lease is gone by then, or when no gateway is back after 20
seconds. The answer of a call that was in flight is lost, so its outcome is unknown.

**Restart Gateway** works from every window. A window that did not start the gateway asks it to end and keeps its connection until
it does. Windows that run different versions of CodeMCP cannot share a gateway: the one that does not match says so, looks every 15
seconds whether the other gateway is gone, and connects by itself once the windows of the other version are reloaded or closed.

Switching to another window asks first and names what still runs in the active one. Tool calls are waited for as described above;
processes, debug sessions, kernels, browser sessions and subagent runs end with the switch.

## Deactivation and stopping work

Releasing a workspace does not kill work behind your back. `coordinator.deactivate` is refused while MCP-owned processes,
tests, debug sessions, browser sessions, `execute` kernels and cells, or effectful calls are running; the Operations page (and the Deactivate
command) lists them with caller, age, state and whether each can be stopped. **Stop eligible & Deactivate** stops what can
be stopped, stops admitting new effectful calls while it does, waits for the owners to confirm and releases the lease only
when nothing effectful is open. An outcome that is unknown is never cleared by this. Details, failure matrix and state
machine: [operations.md](../guides/permissions-and-operations.md).

## Transport

Windows: named pipe with a protected DACL for the current user only, remote clients refused. Unix: socket `0600` in a
`0700` directory plus a peer uid check. Frames are newline-delimited, at most 1 MiB; the first frame must be `auth` with
the per-run token from `endpoint.json` (owner-readable) and matching component and protocol versions. No TCP listener.

## Scope

Exclusivity covers one local client machine. Two machines connected to the same remote host are not coordinated.