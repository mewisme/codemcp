# Operations, deactivation and permission modes

**Language:** English · [Tiếng Việt](../vi/guides/permissions-and-operations.md).

What CodeMCP is running for the active workspace, how it is stopped, what stops a workspace from being released, and what a
permission mode does and does not change.

## Two different things

| | call | resource |
| --- | --- | --- |
| What | one MCP tool request | something a call created that outlives it |
| Examples | `edit_file`, `run_command` while it runs | process, test run, debug session, browser session, subagent run, code kernel and cell, program download |
| Lives in | the coordinator's SQLite journal (`operations` table) | its owner: the workspace host (process, test, debug) or the gateway (browser, subagent run) |
| Ends | with the call's deadline or result | when the owner observes the end |
| Link | none | `parentId` = the operation id of the call that created it |

The Operations page and `operations.*` build their rows from those registries when asked. There is no second copy: the
gateway keeps no table of resources, and a finished call that started a resource is not listed beside it.

## Ownership and lifecycle

```mermaid
flowchart LR
  C[MCP client] -->|tool call| G[gateway: admission]
  G -->|lease, scopes, rate limit| P{permission mode}
  P -->|deny| X[refused: nothing runs]
  P -->|ask| A[approval prompt in the active window]
  P -->|auto| D
  A -->|allow| D[journal row: dispatched]
  A -->|deny / expiry| X
  D -->|host.exec| H[workspace host]
  H -->|result| F[journal row: completed / failed / cancelled / unknown]
  H -.creates.-> R[(process / test / debug)]
  G -.creates.-> B[(browser session / subagent run)]
  U[Operations page] -->|operations.stop| G
  G -->|host.cancel| H
  G -->|operations_stop| H
  G -->|close| B
```

States on the wire: `pending`, `running`, `cancel_requested`, `terminating`, `completed`, `failed`, `cancelled`, `unknown`
(`reconciled` after an explicit reconcile). Terminal states do not go back; a late result never rewrites one.
**Requested is not confirmed**: a stop shows `cancel_requested` or `terminating` until the owner saw the end (process exit,
`onDidTerminateDebugSession`, the call settling). An outcome that cannot be determined is `unknown`, never "stopped".

## What stops a stop

| Kind | Stop does | Confirmed when | Never |
| --- | --- | --- | --- |
| call | `host.cancel` to the host (aborts that call only), or the stop signal of a gateway-local call | the call settles `cancelled` | stop another activation's call |
| process, test | abort and kill the process tree | the whole tree is verified gone (Unix: the process group no longer exists; Windows: the tree listed before the kill, matched by pid and creation time, is no longer running, survivors are retried); `confirmed` in the stop answer is true only with that proof (`proof: gone`), not merely because the process stopped running; survivors or an uninspectable tree are `unknown` and stay on record, also after deactivation | |
| debug | `stop` of a session CodeMCP started | the session disappears (else `terminating`) | stop a session the user started or adopted: it is listed as yours, not stoppable |
| browser | close the session | the session is gone | |
| subagent run | cancels the run while it is queued or running | the run has ended | block Deactivate: a run ends with the workspace. A call it dispatched is a row of its own and blocks like any other call |
| code kernel, code cell | the cell is interrupted; a kernel is ended with its whole process tree | the tree is verified gone, else `unknown` | |
| program download (Bun) | cancels the install; what was installed before is untouched | the install is no longer running (checked for up to three seconds, else `terminating`) | block Deactivate: it is CodeMCP's own work, not a workspace's, so it is listed and stoppable but never a blocker |

Stopping runs from the person's window, over the local IPC channel, as the holder of the workspace. A remote MCP client
needs no administrative authority for it and cannot do it.

## Deactivation

`coordinator.deactivate`:

Every attempt, with or without `stopEligible`, holds the quiesce fence for its whole length (overlapping attempts each hold
it; it goes down only when the last one ends) and ends with a fresh look at the coordinator AND the workspace host: the
lease is released only when that look finds no blocker and the host answered.

1. Without `stopEligible`: refused while MCP-owned work runs (resources) or effectful calls are open. Nothing is killed
   behind the person's back. The UI lists the blockers (`operations.blockers`: kind, caller, age, state, whether it can be stopped).
2. With `stopEligible` (**Stop eligible & Deactivate**): the gateway quiesces (no new effectful call is admitted; reads
   still work), stops every blocker that can be stopped, waits up to 10 s for the owners to confirm, and releases the lease
   only if the fresh look then finds nothing left (any open call however old, any host resource that is running, of unknown
   state, or ended without proof that it is gone). Otherwise it refuses and the rest stays listed.
3. Unknown outcomes are never cleared by stopping others. `coordinator.reconcile` frees a blocked workspace, or clears the unknown calls of an active one (never a running one), only with
   `acknowledged: true`, which the UI sends after listing the unknown operations and asking the person to check them first.

Races: admission, stop, deactivate and a new activation all go through the coordinator's transactions; a call admitted
for an older generation fails with `NotActive`/`WorkspaceChanged`; a new activation waits for effectful calls exactly as before.

## Failure matrix

| Situation | Result |
| --- | --- |
| host does not answer `operations_snapshot` | list says `hostAnswered: false`; **deactivation is refused** (`RemoteDisconnected`): running work could not be checked; no row is invented |
| the list holds more than a page | the Operations page follows the cursor (bounded) and says when only part is shown; blockers are always computed over every open row |
| `coordinator.reconcile` with `acknowledged: true` | also asks the host to drop resources it could not prove gone (never reported as stopped) |
| `host.cancel` for an id that finished or belongs to an older activation | no effect (`cancelRequested: false`), no error that names other callers' ids |
| process ignores the kill | `cancel: unknown`, stays a blocker |
| debug adapter refuses to stop | `terminating`, unconfirmed, stays a blocker |
| gateway restarts with calls open | they become `unknown` (never replayed); the workspace cannot be released until reconciled |
| the host cannot stop everything when the workspace changes | the lease is refused (`Conflict`) until a bounded drain of the previous activation shows nothing of it is left or unproven; the leftovers are listed as blockers |
| a process that ended without a result you can trust | `unknown`: it is never confirmed, forgotten by cleanup or aged out of the list; a further stop looks at it again (only processes identified earlier are stopped), and reconcile with `acknowledged: true` is the only way to drop it unproven |
| holder window or its remote host disconnects with effectful calls open | lease `blocked` (`holderLost` / `remoteDisconnected`) |
| stop and completion race | the first terminal state wins; a second stop is refused (`no longer running`) |
| another window asks to stop | refused: only the holder stops work |
| the call is of another principal | still listed to the local person (sanitized metadata), stopped through the owner-bound path |

## Permission modes

`policy.rs` is the only place that decides. A mode picks between asking, proceeding without a prompt and refusing.

| Mode | Read | Write | Execute | Network | Control |
| --- | --- | --- | --- | --- | --- |
| Read Only | allow | deny | deny | deny | deny |
| Ask for Approval (default) | allow | ask | ask | ask | ask |
| Auto Execute | allow | ask | auto | ask | ask |
| Trusted Workspace | allow | auto | auto | ask | ask |
| Full Control | allow | auto | auto | auto | auto |

*Execute* is more than shell commands: code cells, test runs, debugger evaluation, and in the browser page scripts
(`browser_evaluate`, `browser_init_script`) and the import or export of cookies and storage. Auto Execute and Trusted Workspace run
all of them without asking, also in a page you are signed in to.

It applies after sign-in, the scopes of the connection, Workspace Trust, ownership, argument validation, path guards,
rate limits and the per-call review. **Full Control never bypasses any of those**: a limited tunnel or key stays limited, a
command too long to ever be shown is still refused, credential files stay protected, calls are still audited (`approval:
auto`, the mode, no arguments), and stopping one's own work never asks in any mode. The mode is stored per workspace in
`permissions.json` in the state directory, defaults to Ask for Approval, is never inferred from earlier grants, and changing
it ends every session grant. A prompt that is open when the mode changes is not approved by the change; and a mode that
now refuses wins over an answer that arrives afterwards. Choosing Full Control needs the person's explicit confirmation.

### Waiting for an approval

MCP clients give up on a tool call after a time of their own, often sooner than you can answer. So a call waits for you inside its request
for about 20 seconds only. After that:

1. The client gets `status: pending_approval` with an `approvalId`. The prompt stays open in VS Code (and on Telegram, if you use it) for 10 minutes.
2. The client calls `wait` with `action: "approval"` (in [code mode](../reference/mcp-modes.md) through `execute`) until you decided. When you allow the call, the gateway runs it once and the client collects the result.
3. A client that repeats the call instead gets the same ticket: one prompt, one run. Once the call has ended, a result nobody collected is offered only to the MCP session that made the call; the same call from another session is a new call. A client that disconnects does not take the prompt down;
   a client that cancels the request does, and with it every prompt of the code that request runs. When the workspace changes or the connection is revoked, the ticket ends and nothing runs.

A ticket belongs to the client that made the call; at most 8 are open per client, further calls wait
inside their request. Tickets are kept in memory: after a gateway restart an id is unknown and the client is told to check the effect first.
A client that has not fetched the current tool list does not know `wait`, so its calls wait inside the request for the time set in `codemcp.timeouts.waitSeconds`: refresh its tool list.
A call made by code inside `execute` cannot outlive its cell, so its prompt closes with the cell's `timeoutMs`.
A call that a [subagent](subagent.md) makes gets no ticket either: it waits inside its run and is refused when nobody answers within
`codemcp.timeouts.waitSeconds` (2 minutes by default). The run goes on without it.

**Moving a connection.** An OAuth connection belongs to the workspace it was approved for. When its client calls a tool after you activated
another workspace, the call is refused and you are asked, in VS Code and on Telegram, whether the connection may follow. The client waits with `wait`;
the refused call is never run for it, because its paths belong to the old workspace.

**Switching from Telegram.** An owner with *Switch to another open workspace* can activate any open VS Code window from `/workspace`. All
connections follow without being asked about. It is refused while anything runs or waits for an approval. Every client known at that moment
is told: its reads carry a notice, and its first call that changes something is returned once with `WorkspaceChanged` without running. Chats that share one
connection count as one client, so only the first of them is stopped.

**Switching in VS Code.** Clients that follow the active workspace (the OpenAI tunnel and bearer tokens) are told in the same way when you
activate another workspace in the editor. An OAuth client stays with its workspace and is refused, as described above. Releasing a workspace and
activating the same one again tells nobody anything.

### When a client cancels, disconnects or loses its access

| Event | A call that waits for you | A call that runs | What a call left running |
| --- | --- | --- | --- |
| The client cancels the request (`notifications/cancelled` in its MCP session) | the prompt is taken down and nothing runs | it is stopped like from the Operations page | goes on |
| The connection is lost | goes on under its ticket | goes on. If the client knows `wait`, the same call made again finds the running one, or its result for 10 minutes, and starts nothing | goes on |
| Its token or grant is revoked or expires, or its way of signing in is turned off | the prompt is taken down and nothing runs | it is stopped | its processes, test runs, debug sessions, shells, code kernels and browser sessions are ended. What cannot be proven ended stays on the Operations page |
| The `execute` cell that made the call ends or gives up on it | the prompt is taken down and nothing runs | it is stopped | goes on |

A client without an MCP session cannot cancel a request: it can only disconnect.

### Plan mode and work plans

Plan mode is not a permission mode and changes none of the table above. `plan_mode_enter` restricts one main MCP session (to reading,
work plan edits and read-only subagents); the workspace mode, other sessions and running work are untouched. Work plan tools
(`plan_*`) only write the private plan store, so they never ask, and they work in Read Only mode with a Write scope; `plan_delete`
asks like any write. A person approves a plan on a dedicated Control Center page. Details: [Plan mode](../reference/tools.md#plan-mode)
and [Security](../concepts/security.md#plan-mode).

## Execution logs

Everything a command, process, test run or `execute` cell is given (the command, the cell source, stdin) and writes to stdout and stderr is also kept as a **log**, one per run, in a
private folder on the workspace host (`globalStorage/.../scratch/exec-logs/`; folders `0700` and files `0600` on macOS and Linux, set and verified when the folder is made; on Windows the window's folder gets a permission list for your user only, applied with `icacls` and read back before anything is written to it; the first runs wait for that). If the private folder cannot be made or secured, new runs are not logged (output already waiting is discarded) until the window is reloaded: the Operations page says so, and no run is affected. A log is a copy: it holds only the
text CodeMCP already masked (secrets are masked per stream, also across chunks), never raw output, and it is independent of the
terminal that shows the run. A terminal is only a display: closing or cleaning terminals never touches a log, and removing a
log never touches a run or a terminal.

- **Open a log.** On the Operations page every process, test run, command and eval row that has a log has an **Open log**
  button next to **Open terminal**, and a **Logs** section lists the newest logs with kind, state, how it ended, size and age.
  The Command Palette has **CodeMCP: Open Execution Log** (a Quick Pick of the newest logs). A log opens read-only in the editor
  group beside the one you work in, without taking the focus. A log is read in pages of at most 256 KiB, so even a log at the 8 MiB
  limit opens at once. While the run is going the document refreshes about once a second, fetching only what was added since, and
  only when the text changed; it stops when the run ended, when the tab is not visible or when it is closed (the text it held is
  then dropped).
- **Two clean buttons.** **Clear logs of this workspace** and **Clear logs of all workspaces** (Operations page, and
  **CodeMCP: Clear Execution Logs of This Workspace / of All Workspaces**; **CodeMCP: Clear Execution Logs…** offers both with
  counts) remove stored logs at once and say how many. "This workspace" is the one active in this window; logs of other
  workspaces are listed after it, labelled "Another workspace" (their identities are not shown). No confirmation is asked
  because a log is only a copy of input and output: it never stops a run, a log of a run that is still going starts again from
  empty and keeps recording, and open log documents show a one-line note instead of stale text.
- **Retention and limits.** A finished run's log is removed on its own `codemcp.logs.retentionHours` after the run ended
  (default 24, 1 to 168; checked every minute; the Operations page shows "Removed in" per log). `codemcp.logs.autoCleanup`
  (default on) turns that off: logs then stay until you clear them and only the count and size limits remove older ones.
  A running run's log is never removed. A log is capped at 8 MiB (the log says when output was left out) and the total
  is bounded; output that waits for the disk (4 MiB per log) or a single line without a line break (64 KiB per stored line) is
  bounded too, and the log notes what was left out. Every window keeps a folder of its own, which it removes when it closes. A
  folder left by a window that crashed is removed by a later window only when that window's process is gone and its heartbeat is
  more than five minutes old; a folder of a window that may still be running is never removed, however old. `codemcp.logs.enabled`
  (default on) turns recording off for new runs; the Operations page then says logging is off and points at the setting.
- **Input is not recorded by default.** A command or `execute` cell can carry a password or token that no pattern recognises, so a log
  starts with the note "input not recorded (logging of input is off)". Turn on `codemcp.logs.logInput` to store the input too: it is
  then masked with the known secrets and the values of options such as `--password`, `--token`, `-p=`, `Authorization` headers and
  credentials in URLs are hidden. That is a best-effort filter and cannot promise every secret is found. The title of a log still
  shows a shortened, masked form of the command.
- **Not exposed to tools.** Logs are for the person in the editor. No MCP tool lists or reads them and they are not part of any
  tool result; an AI client still reads a run's output only through the tools it was given (`process_output`, `artifact_read`).

## Change map

| Area | Files |
| --- | --- |
| journal | `crates/coordinator/src/store.rs` (ingress, times, summary, stop flag; list/get; retention) |
| registry, stop, deactivation | `crates/gateway/src/operations.rs`, `hub.rs` (`internal_call`, `execute_local` stop, `deactivate_checked`) |
| modes | `crates/gateway/src/policy.rs`, `backend.rs` (`run`, `approve`), `governance.rs` |
| host side | `extensions/codemcp/src/workspace/{operations,processes,debug,host}.ts` (`operations_snapshot`, `operations_stop`, `host.cancel`) |
| approvals | `extensions/codemcp/src/ui/{approvals,approval-detail,approval-vscode,approval-preview,approval-preview-vscode}.ts`, `src/webview/approval-detail.tsx` |
| Control Center | `extensions/codemcp/src/ui/presentation/*`, `control-center.ts`, `panels.ts` |
| execution logs | `extensions/codemcp/src/workspace/exec-log.ts` (store), `src/ui/log-viewer.ts` and `src/ui/logs.ts` (read-only viewer and commands), `src/ui/presentation/logs-blocks.ts` (Operations page) |

## Subagent runs

A [subagent run](subagent.md) is work of the client that started it, inside the workspace activation it was started in. In
`operations.list` it is a row of kind `subagent` with the tool `subagent_start`, and it can be cancelled while it is queued or
running.

When a run is cancelled, fails or is interrupted, the call it has in flight is stopped, and so are the processes and test runs it started.
A run that completed leaves its processes to its client, which can list and stop them. Shells and code kernels of a run end with it either way.

A run never blocks Deactivate. It ends as `interrupted` when the workspace is really released, or as `unknown` when a call with
effects was in flight and its outcome could not be verified; a handoff that only waits does not end it. It is never moved to
another workspace, resumed or repeated. A tool call that a run dispatched is a row of its own and blocks like any other call.

When the access of the client that started a run ends (for example, its OAuth grant is revoked), the run ends too. Each
effectful call of a run asks as the permission mode says.
