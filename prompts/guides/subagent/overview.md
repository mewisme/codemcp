---
title: Subagents
summary: subagent_start, wait, get, list, cancel and capacity; what a run may do, how it ends, and how to split work
tools:
  - subagent_start
  - subagent_get
  - subagent_list
  - subagent_wait
  - subagent_cancel
  - subagent_capacity
  - execute
guides:
  - subagent/model
  - execute/tools
---
# Subagents

A subagent works on one task you give it, with a model on a model API the owner configured. It has its own context: it sees the task text and what its tools return, nothing of your conversation. It is not a chat: there are no follow-ups. Start another run when you need more.

## Start and collect

1. `subagent_capacity` says whether subagents can run now, and which models take which kind of work. If it is not ready, tell the user the reason; do not simulate a subagent.
2. `subagent_start {task, title?, scopes?, workload?, ...}` returns a `runId`. The owner is asked first and sees the whole task, so a task (with the text of its `agent` definition) over 4000 characters is refused.
3. `subagent_wait {runIds}` returns when ANY of the runs has ended. Call it again with the ones still going. Answering the user before that loses the results. When several results are too long for one answer, the text says which one to read with `subagent_get`.
4. Verify. A result is what the model reported. Open the files it cites and keep what you confirmed.

Write a task that is complete in itself: the goal, the files or folders, what to leave alone, and what the result must contain ("findings with file and line"). Never put secrets in it: the task and everything the run reads go to the owner's model provider.

## What a run may do

A run works with your own identity and never has more rights than you. Each call it makes must pass all of these:

- your own scopes, checked again at every call;
- the `scopes` you asked for (default `read`), within what the owner allows; `control` is never delegated;
- `policy`: `{tools: {allow?, deny?}, paths: {read?, write?, deny?}}`. Paths are gitignore-style globs relative to the workspace root. With paths set, by you or by the owner, tools that run code or read the repository wholesale are refused;
- the permission mode, approval, review and audit of the workspace, as for a call of yours. The prompt names the run. An approval or a session grant you were given does not cover it.

Never available to a run: starting subagents, browser tools, commits, memory writes, plan changes, debugging, and every `control` tool. MCP servers of the workspace are available only when named in `capabilities`.

## States

| State | Meaning |
| --- | --- |
| `queued`, `running` | not finished |
| `completed` | the model reported a result |
| `failed` | it ended without one; `reason` says why (`budget_exhausted`, `no_completion`, `output_limit`, `no_route`, `provider_...`) and `detail` says more, such as when a rate limit allows another try |
| `cancelled` | stopped by you, the owner, or because your access ended |
| `interrupted` | the workspace was released or CodeMCP stopped |
| `unknown` | a call with effects was in flight and nobody can say whether it happened. Look at the workspace first; never just start the task again |

Only `completed` is success, and it means "reported", not "verified". A run waits by itself while its provider limits the rate, and its text says so. Work that ended is never repeated for you. Changes a run made before it ended stay.

## Limits

A few runs work at once (`maxRunning`), the others wait; you may have 8 unfinished runs. `budget` limits requests, tool calls, tokens and time of a run. Runs are kept in memory: at most 64 ended ones for all clients together (a new run removes those that ended longest ago), and after a restart of CodeMCP every id is unknown. Collect a result soon after the run ended.

## Splitting a large job

Use subagents for parts that can be read or checked independently: one per folder, or one per concern over the same code. Give parallel runs that write separate files; two runs that edit the same file overwrite each other's assumptions. Do short or connected work yourself.

## From a cell

`subagent(...)`, `wait([...])` and `workpool(...)` in `execute` cells use the same tools, with the same approvals. An `execute` call may start 8 runs and have 4 unfinished; they are cancelled when the call ends. Use `subagent_start` directly for longer work. See `codemcp://help/execute/tools`.
