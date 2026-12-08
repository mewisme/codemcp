# Agents

CodeMCP lets an MCP client start background sub-agents inside the active workspace, follow them, message them and
cancel them. The engine is Rust (`crates/agents`), runs on the workspace host through the native module, and keeps one
SQLite database per workspace identity in the extension's private storage (never inside the project).

## Backends

| Backend | Status |
| --- | --- |
| `codex` | Implemented against the real `codex` CLI (`codex exec --json`, `codex exec resume`). Verified here with a logged-in CLI: spawn, result, resumed follow-up and cancel. |
| `claude` | **Not implemented.** The CLI could not be used in the test environment (expired login), so no adapter was written rather than shipping an unverified one. |

The program is found on `PATH`, or set `codemcp.agents.codexPath` (machine scope). The agent program gets a scrubbed
environment (an allow-list; none of CodeMCP's tokens or your other secrets) and receives the prompt on stdin.

## Tools

| Tool | Category | Approval |
| --- | --- | --- |
| `agent_spawn` | control | yes (shows mode, backend, claims) |
| `agent_send` | control | yes |
| `agent_cancel` | control | no (it only stops work you approved) |
| `agent_list`, `agent_get`, `agent_wait` | read | no |

- `agent_spawn` returns promptly. `agent_wait` waits up to `timeoutMs` (default 20 s, max 60 s) and can be repeated.
- Agents are read-only by default (`--sandbox read-only`). `mode: "write"` requires `claims` (paths the agent may
  change), runs in the program's `workspace-write` sandbox and serializes against agents with overlapping claims.
  **Claims are advisory**: the program's sandbox cannot restrict an agent to the claimed paths. Write agents may also
  run commands inside that sandbox; this is the program's sandbox, not a CodeMCP security guarantee.
- Limits: 4 agents at once (2 per backend), 16 queued, one child level (`parentId`), 15 min per turn by default,
  100 finished agents kept. `idempotencyKey` makes a retried spawn return the same agent.
- Ownership: an agent belongs to the principal that started it. Other principals get "unknown agent" for every
  operation, indistinguishable from a missing id. The editor user can see and cancel every agent through
  **CodeMCP: Show Agents…**.

## States

`queued`, `starting`, `working`, `idle` (turn finished, follow-ups allowed), `completed`, `failed`, `cancelled`,
`interrupted`. Task status maps `working` for the first three, `completed` for `idle` and `completed`, `failed` for
`failed` and `interrupted`, `cancelled` for `cancelled`.

## Tasks (MCP extension `io.modelcontextprotocol/tasks`)

Modern-era clients that declare the extension in their per-request capabilities receive a `CreateTaskResult`
(`resultType: "task"`, `taskId` = the agent id) from `agent_spawn`, and use `tasks/get`, `tasks/update` and
`tasks/cancel`. Everyone else (legacy clients, modern clients without the extension) gets an ordinary tool result and
uses `agent_wait` / `agent_get`. Task methods without the declaration fail with `-32021`; unknown and foreign tasks
fail with `-32602`. The `Mcp-Name` header must equal `taskId`. `tasks/get` and `tasks/cancel` never prompt. The
gateway routes them to the currently active window only, so a task of another workspace is simply unknown.
`subscriptions/listen` is not implemented; clients poll.

## Lifecycle and cancellation

- Every call is bound to the workspace generation. When the lease is cleared or changes (window closed, handoff),
  running agents are **interrupted** (their process tree is killed) and are never moved to another workspace.
- After an extension-host restart, agents that were queued, starting or working are marked `interrupted` and are
  **never replayed or resumed automatically**. Starting new work requires a new approved `agent_spawn`.
- Cancel and timeouts kill the whole process tree (`taskkill /T` on Windows, a process-group kill elsewhere). A kill of
  the editor itself can leave orphaned agent processes; CodeMCP makes no claim about terminating processes on a remote
  host that is already gone.
- Interruption is asynchronous: a `tasks/get` immediately after a handoff may still show `working` for a moment.

## Tested

Engine behaviour (a labelled scripted backend), real process handling (labelled `fake-codex` program: environment
filtering, stdin prompts, sandbox flags, resume, tree kill), the gateway (negotiation, approvals, routing), the whole
chain over HTTP with the real native engine, VS Code 1.93 and stable host suites, and an opt-in test against the real
`codex` (`CODEMCP_REAL_CODEX=1 cargo test -p codemcp-agents --test real_codex`).

## Typed results, revival and isolated copies

`outputSchema`, `isolation`, `agent_revive`, `agent_integrate` and `agent_discard` are described in [tools.md](tools.md#agents-typed-results-revival-and-isolated-working-copies). The editor view shows each agent's attempt and copy state and offers Revive, View copy changes and Discard copy as user actions (ownership is not required there: the user sees every agent of the workspace).
