---
title: Execute overview
summary: Languages, runtime states, sessions, limits, interrupt, reset and what happens when a kernel dies
tools:
  - execute
  - execute_sessions
  - execute_status
  - execute_interrupt
  - execute_reset
guides:
  - execute/python
  - execute/bun
  - execute/tools
  - execute/jobs
---
# Execute overview

`execute` with action `run` (the default) runs one cell of code in a retained kernel and returns its ordered output. With action `call` it instead runs one native tool by name (`tool`, `args`) under that tool's own permissions; `search` and `execute` cannot be targets. Globals persist between cells, so you can load data once and keep working with it.

## Trust

A cell is ARBITRARY CODE with the operating-system rights of the user who runs the editor: it can read and write every file that user can, start programs and use the network. CodeMCP does not sandbox it; the filtered environment only reduces accidental exposure. Only calls made through `tool.*`, `read`, `write` and `sh` are policy-controlled; `open()`, `subprocess`, `Bun.spawn`, `node:fs` and the rest of the language are not. The permission mode decides whether the person is asked. When asked, the prompt shows the complete code; a cell that cannot be shown completely (over 64 KiB of characters or 256 KiB of text, control or bidirectional formatting characters other than newline, tab and carriage return, or an over-long title) is refused before any prompt. The workspace must be trusted. Allowing an `execute` call never allows what its code calls.

## Languages and runtimes

| `language` | Runtime | Source |
| --- | --- | --- |
| `py` | CPython 3.9 to 3.14 | the interpreter CodeMCP finds, or a verified CPython the editor downloads when the machine has no usable one |
| `js`, `ts` | Bun | the Bun release the editor downloads and verifies into private storage; `js` and `ts` cells of one session share a kernel |

`execute_status` reports each runtime as `ready`, `provisioning` (being downloaded, retry later), `unavailable`, `unsupported` (no build for this platform) or `disabled` (turned off in settings), with a version and a path-free reason. A cell for a runtime still being downloaded waits up to 90 seconds for it, and the download goes on afterwards; a runtime that cannot be used makes `execute` fail with `UnsupportedCapability` and the reason. The other runtime is unaffected. Check `execute_status` before choosing a language when unsure.

## Arguments that change behavior

- `sessionId` (default `default`), `root` (default 0, multi-root workspaces, must be on a real file system), `reset: true` (fresh globals before this cell), `persistent: false` (throw-away kernel; cannot be combined with `sessionId` or `reset`), `timeoutMs` (default 120000, at most 600000), `background` and `foregroundMs` (see `codemcp://help/execute/jobs`).
- Cells of one session run one at a time in submission order; at most 8 wait. Different sessions run concurrently, at most 4 at once in the whole editor.
- A kernel belongs to its owner: caller, subagent run, workspace activation, root, runtime and `sessionId`. Another caller never sees or resets it, and a foreign session looks like a missing one. `kernelId` is an opaque name that grants nothing.

## State, failure and death

- A cell that raises keeps the globals it set before the error; nothing is rolled back or replayed.
- If the kernel process goes away during a cell the result is state `died` with `stateLost: true`. The cell is NEVER run again, and cells queued behind it fail with `Conflict`. The next cell starts a fresh kernel and its result says the earlier one ended and its globals are gone (the same after an idle stop, an eviction, a kill after an interrupt, or an outside kill). Reload data and redefine helpers; do not assume old variables exist.
- Limits: 8 kernels per caller and 16 per editor. At a limit the least recently used idle kernel is stopped; if all are busy the call fails with `RateLimited`. A kernel idle for 30 minutes is stopped. Every kernel stops when the workspace activation ends (handoff, window close, disconnect); a call whose activation changed gets `WorkspaceChanged`.

## Interrupt, timeout, reset

- `timeoutMs` expiry and `execute_interrupt` ask the cell to stop. If it does not end within 2 seconds (Python) or 1.5 seconds (Bun), 3 at the latest, the kernel's whole process tree is killed. The result then says `stateLost: true` and `termination.outcome`: `gone` (demonstrably gone), `survivors` (with a count) or `unknown`. An unproven stop is never reported as confirmed. If the cell unwound in time, globals are kept (`stateLost: false`). A cell whose kernel is still starting, or that waits for a place to run, is stopped too: it fails with `Cancelled` and never runs. Cells waiting in the queue still run after an interrupt.
- `execute_reset {language, sessionId}` stops a running cell, drops waiting cells and restarts that session empty; other sessions and the other runtime are untouched. `execute_interrupt` and `execute_reset` only end your own work and never ask. They cannot be called from a cell, and a managed child cannot call them (it has `timeoutMs` and `reset` on `execute`).
- `execute_sessions` lists your kernels (runtime, `sessionId`, root, `kernelId`, state, queued cells, age, idle time).

## Output

Results have `state` (`completed`, `failed`, `cancelled`, `timedOut`, `died`), `exitCode`, `elapsedMs`, `stateLost`, `error`, `stdout`, `stderr`, `displays`, `chunks` (arrival order), `artifactId`, `warnings`, `termination`. Secrets are masked line by line. Up to 64 KiB of output is returned whole; beyond that the full transcript goes to an artifact (read with `artifact_read`, expires after an hour, capped at 8 MiB) and the result keeps the first 24 KiB and last 8 KiB of each stream with an omission marker. Displays are `text`, `json`, `markdown`, `table`, `image` or `artifact`; at most 50 displays and 512 KiB of display data per cell, text-like displays cut at 16 KiB. Images in a format other than png, jpeg, gif, webp or svg, or too large, are left out and said so.

## Environment and files

The kernel starts in the chosen workspace root with the same allow-list environment as `run_command`, minus anything that looks like a CodeMCP, gateway, OAuth, tunnel, token, key, secret, password, credential, cookie or session value. A private scratch directory (removed when the kernel ends) holds package installs; nothing is written into the project. A file a cell writes with `open()` or `Bun.write` is attributed to nobody: `changes_list` does not list it and `git_draft` does not mark it as yours. A file written through `write` or `tool.write_file` is journalled like a direct `write_file`.

## Choosing execute

Use `execute` for computation, parsing and transforming data, loops over many tool calls, or keeping intermediate results across steps. Use `read_file`, `edit_file`, `run_command` and the dedicated tools for ordinary file or command work: they are reviewed more precisely.

## Troubleshooting

| Symptom | Meaning |
| --- | --- |
| `UnsupportedCapability` | runtime not `ready`; read `execute_status` |
| `died`, `stateLost: true` | kernel ended; state gone; cell not re-run |
| `RateLimited` | kernel or job limit with every kernel busy |
| `Conflict` | a queued cell was behind a cell that died |
| `WorkspaceChanged` | the workspace activation changed during the call |
| refusal before any prompt | cell too large or contains control/bidirectional characters |
