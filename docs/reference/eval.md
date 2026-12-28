# Execute: code kernels for MCP clients

**Language:** English · [Tiếng Việt](../vi/reference/eval.md).

`execute` runs a cell of Python or JavaScript/TypeScript in a retained kernel and returns its ordered output. Globals persist
between cells of the same session, so a client can load data once and keep working with it. Four small tools manage the
kernels. Everything runs in the workspace host (local, SSH, WSL or container), never in the VS Code extension host process
itself.

The tool was called `eval` in earlier releases; there is no alias. `execute` also has a second action, `call`, which invokes one
native tool without starting a runtime. In [code mode](mcp-modes.md), the default, clients see only `search` and `execute`; this
page describes running code (`action: "run"`, the default).

## Trust: this is arbitrary code execution

`execute` is category **execute**. A cell runs with the operating-system rights of the user who runs the editor. It can read and
write every file that user can, start programs and use the network. CodeMCP does **not** sandbox it, and the environment
filter below reduces accidental exposure only.

- The permission mode decides whether the user is asked. When asked, the prompt names the runtime and shows the **complete
  code**, taken from the validated arguments and not from a shortened summary. A cell that cannot be shown completely (more than
  64 KiB of characters or 256 KiB of text, control or bidirectional formatting characters other than newline, tab and carriage
  return, or an over-long title) is refused before any prompt.
- Allow once covers that call. Allow for the session covers only the identical cell, for `execute` alone: it never authorizes any
  other tool.
- The workspace must be trusted, as for every execute tool.
- A cell can also call CodeMCP tools through the [capability bridge](#calling-codemcp-tools-from-a-cell). Every such call is a
  separate request that goes through the same approval and policy path as a direct MCP call; approving a cell never approves
  what it calls. Only those bridged calls are policy-controlled: `open()`, `subprocess`, `Bun.spawn`, `node:fs` and every other
  API of the language are not.

## Tools

| Tool | Category | Asks | Purpose |
| --- | --- | --- | --- |
| `execute` | execute | per permission mode | run one cell |
| `execute_sessions` | read | no | list the caller's own kernels |
| `execute_status` | read | no | runtime states, versions, limits; optionally one session, or one background job with its result |
| `execute_interrupt` | control | never | stop the running cell of one of the caller's sessions, or one background job |
| `execute_reset` | control | never | discard one session's globals |

`execute_interrupt` and `execute_reset` end only the caller's own work and start nothing, so, like `process_cancel`, they never ask
and no permission mode refuses them. A [subagent](../guides/subagent.md) run never gets a control tool.

### `execute` arguments

| Argument | Meaning |
| --- | --- |
| `action` | `run` (default) runs the cell described below. `call` invokes one tool given by `tool` and `args` instead; see [MCP modes](mcp-modes.md#execute). |
| `language` | `py` (Python) or `js` / `ts` (Bun). `ts` is typed JavaScript on the same Bun kernel. Required. |
| `code` | 1 to 65 536 characters. Required. |
| `title` | Optional label (up to 120 characters) shown in the operations list. |
| `root` | Workspace root index the kernel starts in (default 0). The root must be on a real file system. |
| `sessionId` | Name of the caller's session (`A-Za-z0-9._:-`, up to 64 characters, default `default`). |
| `timeoutMs` | 1 to 600 000 (default 120 000). |
| `reset` | Start the session with fresh globals before this cell. |
| `persistent` | Default `true`. `false` runs the cell in a throw-away kernel; it cannot be combined with `sessionId` or `reset`. |
| `background` | Default `false`. `true` lets a cell that is still running after `foregroundMs` continue as a [background job](#background-jobs). |
| `foregroundMs` | 0 to 30 000 (default 5 000), only with `background: true`: how long the call waits for the cell. |

The gateway validates these exactly as the workspace host does (a shared fixture, `crates/gateway/tests/fixtures/eval-args.json`,
is checked by both test suites).

## Languages and runtimes

| Language | Runtime | Provided by |
| --- | --- | --- |
| `py` | CPython | The interpreter CodeMCP finds; when the machine has no usable one, a CPython the Asset Manager downloads, verifies and keeps in private storage |
| `js`, `ts` | Bun | The Bun release the Asset Manager downloads, verifies and keeps in private storage |

`execute_status` reports each runtime as `ready`, `provisioning`, `unavailable`, `unsupported` or `disabled` (turned off in `codemcp.eval.<runtime>.enabled`), with a version and a short reason
that never contains a path. A cell for a runtime that still has to be downloaded starts the download, or joins one that is under way,
and waits up to 90 seconds for it. The download goes on when that wait or the cell ends, so a later call finds it further along.
A status check never downloads anything. When the runtime cannot be used, `execute` fails with `UnsupportedCapability` and the reason; one runtime being
unavailable never affects the other or any other tool. The person sees the same states, the downloaded Bun with its verification, the live kernels and the settings on the Control Center's [Runtimes & Assets](../guides/runtimes-and-assets.md) page.

## Sessions and state

A kernel belongs to its **owner**: the workspace identity and activation, the authenticated caller, the subagent run
when there is one, the workspace root, the runtime and the `sessionId`. None of these is taken from the arguments except the
alias and the root index inside the caller's own namespace, so another caller, another subagent run, another
activation or another root never sees, reaches or resets the kernel; a foreign session looks exactly like a missing one. The
`kernelId` in results is an opaque name; it grants nothing.

- **Order.** Cells of one session run one at a time in the order they were submitted; at most 8 may wait. Cells of different
  sessions run concurrently, at most 4 at a time in the whole editor; further cells wait their turn in order.
- **Success keeps state; failure may have changed it.** A cell that raises leaves the globals it had set before the error.
- **Reset.** `reset: true` on a cell, or `execute_reset`, gives that one session (that runtime) fresh globals. `execute_reset` also
  stops a running cell and drops the cells still waiting. The other runtime and the other sessions are untouched.
- **A cell that has not started.** An interrupt or a reset also reaches the cell whose kernel is still starting or that waits for one
  of the 4 places to run: it fails with `Cancelled` and never runs. After an interrupt the cells behind it still run.
- **Death.** If the kernel's process goes away during a cell the result says `died` and `stateLost: true`. The cell is **never
  run again**, and the cells that were waiting behind it fail with `Conflict`. The next cell starts a fresh kernel and says that
  the earlier one ended and its globals are gone. The same message is given after an idle stop, an eviction to make room, a kill
  after an interrupt, or a kernel killed from outside.
- **Interrupt and timeout.** The cell is asked to stop. When it does not end in time, the kernel's whole process tree is
  killed: the kernels do that themselves after 2 seconds (Python) or 1.5 seconds (Bun), and CodeMCP does it after 3 seconds at the
  latest. The result says whether the kernel survived (`stateLost: false`, globals kept) or was killed, and what
  the kill left behind: `termination.outcome` is `gone` (every process is demonstrably gone), `survivors` (with a count) or
  `unknown`. A stop that cannot be proved is never reported as confirmed.
- **Limits.** 8 kernels per caller and 16 in the editor. At a limit the least recently used idle kernel is stopped (its session
  is told on its next cell); when every kernel is busy the call fails with `RateLimited`. A kernel idle for 30 minutes is
  stopped.
- **Lifetime.** Every kernel and its process tree stop when the workspace activation ends (handoff, lease loss, deactivation,
  window close or remote disconnect); closing a window waits a few seconds for that. A kernel never moves to another workspace, and a call whose activation changed while it
  waited or ran gets `WorkspaceChanged` instead of a result.

## Background jobs

A call is synchronous by default: it returns when the cell ends, and a cell that outlives its call is stopped. A client that
expects a long cell can opt in with `background: true`:

- The call waits `foregroundMs` for the cell. If the cell ends in that time the result is the normal one (no job exists).
- Otherwise the call returns `state: "background"` with a `jobId` (`evj-` and 16 hex digits) and **no output**: the cell keeps
  running in its kernel. Nothing is reported as finished while it runs.
- `execute_status {jobId}` returns the job: `queued` (still waiting behind another cell of the session), `running`, `stopping` (a
  stop was asked and the process tree is not yet confirmed gone) or how the cell ended (`completed`, `failed`, `cancelled`,
  `timedOut`, `died`) together with the complete result a foreground call would have returned. `waitMs` (0 to 30 000) waits that
  long for it to finish. `execute_interrupt {jobId}` stops it exactly like an interrupt stops a cell (same grace period, same
  `termination` outcome); a job still queued is dropped.
- The original `timeoutMs` counts from the start of the cell and is **not** extended. The cell stays one `eval_cell` in the
  operations list, can be stopped there, and ends with the activation (so does its job record: nothing survives a handoff).
- A job belongs to the caller that started it (principal, subagent run, activation). Another caller sees a job id
  exactly like an unknown one. At most 4 jobs per caller and 8 in the editor run at once (`RateLimited` beyond that). A
  `background: true` call takes one of these places as soon as it is accepted and gives it back when its cell ends; a finished
  job's result stays readable for ten minutes (at most 40 finished jobs).
- The approval of a `background` cell says that the code keeps running in the background.
- Once the `execute` call has returned, the cell **can no longer call CodeMCP tools** (`ToolError` with code `UnsupportedCapability`):
  the approval of the `execute` call covered its foreground, and the nested-call path needs the running `execute` call. Tool calls still in
  flight at that moment are cancelled.

## Calling CodeMCP tools from a cell

Both languages have the same helpers, written as thin wrappers over the tools the gateway advertises:

| Helper | Python | JavaScript / TypeScript (all return promises) |
| --- | --- | --- |
| a tool | `await tool.read_file(path="a.txt")` or `await tool.read_file({"path": "a.txt"})`; `tool.call(name, args)` for any name | `await tool.read_file({ path: "a.txt" })`; `tool.call(name, args)` |
| read a file | `read(path)` returns its text (blocking) | `await read(path)` |
| write a file | `write(path, content, overwrite=True)` runs `write_file` | `await write(path, content, { overwrite: true })` |
| run a command | `sh(command)` runs `run_command` | `await sh(command)` |
| the tools | `tool.list()`, `tool.help()`, `tool.help("write_file")` | the same, awaited |
| rich output | `output(x)` and `display(x)` | `output(x)` and `display.json(x)`, `display.table(rows)`, ... |
| progress | `phase(title)`, `log(message, data=None)` (shown with the result as notes; the data follows the message as JSON) | the same |
| facts | `runtime()` | `runtime()` |

`read`, `write` and `sh` are not shortcuts around anything: they call `read_file`, `write_file` and `run_command` and are decided
exactly like those tools. `tool.list()` and `tool.help()` are generated from the tools the gateway advertises for the caller's
credential; the tools that cannot be called from a cell (below) are not in them. A result is a `ToolResult` with `text`,
`structured`, `images` (`mime`, base64 `data`), `content` (the tool's own blocks), and `artifact_id` / `artifactId` and `truncated`
when it was too large (see limits). A refused or failed call raises `ToolError` with a typed `code` (`ApprovalDenied`, `Cancelled`,
`WorkspaceChanged`, `DeadlineExceeded`, `RateLimited`, `InvalidRequest`, ...); it never reports success. A tool of an MCP server or a
workflow that ran and reported an error itself raises `ToolFailed` with the beginning of its text; when there is more, the message names
the artifact that holds the complete answer.

Python integers beyond ±(2^53 - 1) would lose digits as JSON numbers: as a tool argument one is refused with `InvalidRequest` (pass a
string if the tool takes one), and in a display it is shown as a string of its digits.

### How a nested call is decided

The cell asks the host, the host asks the gateway over the window's own authenticated connection (`eval.toolCall`), and the
gateway runs the call through the **same pipeline as a call from an MCP client**: rate limit, the limits of a subagent run, permission
mode, review of the arguments, the person's approval (its own prompt, which says it was requested by an `execute` cell), session grants,
dispatch to the workspace host and the audit trail. Consequences:

- The call is a **child of the `execute` operation**. The principal, the subagent run, the window, the workspace
  identity and the activation come from the running `execute` call; the cell cannot name another one, another root or another
  window. A subagent's cell keeps that run's identity and scopes. The call carries `parentOperationId` in the
  execution envelope, the operations list shows it under its parent, and the audit trail records the parent.
- Allowing an `execute` call, once or for the session, allows **nothing** that its code calls. Reads need no prompt; writes,
  commands, network and control tools ask exactly as they do for a direct call. Full Control and Trusted Workspace skip the
  prompt exactly where they skip it for a direct call, and Read-only refuses what it refuses. A prompt that finds no window to
  show it denies. A permission-mode change while a prompt is open beats an earlier "allow".
- `execute`, `execute_sessions`, `execute_status`, `execute_interrupt`, `execute_reset` and `wait` (the tool; the helper `wait` below is
  something else) are **refused** from a cell (`InvalidRequest`): a cell waiting for a cell of the same kernel, or for its own call, would
  never end, and a cell could end its own kernel. The depth of nesting is therefore
  one.
- A nested call never outlives its `execute` call: it is bounded by the parent's deadline, cancelled when the parent is stopped,
  times out or loses its window, and refused when the parent is not running, belongs to another window or the workspace
  activation changed. A prompt still open for a cancelled call is taken down. The host rechecks the activation after every wait and
  drops an answer that arrives too late; nothing waits for another call while holding a lock.
- Limits: 4 calls in flight per kernel, 16 per host, 200 per cell (the gateway also allows 8 in flight and 1000 in total per `execute` call), arguments up to 256 KiB and 20 levels deep, text and
  structured data of a result up to 256 KiB inline, and next to them at most 8 images with 900 KiB of base64 in total. A result over
  either limit is stored whole in an artifact that only the caller can read: the cell gets the beginning of a long text, the images that
  fit, the number of images left out and the id. An answer over about 1 MiB does not reach the cell at all (`PayloadTooLarge`). Bad requests fail inside the host with a typed error before the
  gateway sees them.
- A file written through `write_file` (or `edit_file`) from a cell is journalled by the editor adapter and attributed to the caller
  like a direct call. A file the cell writes with `open()` or `Bun.write` is **not** attributed to anybody: `changes_list` does not list
  it and `git_draft` does not mark it as the caller's. The `execute` call itself is recorded as an observation that claims no file.

### Subagents, `wait` and `workpool`

Both languages have `subagent`, `wait` and `workpool`, built on the bridge above (nothing here is a new authority):

| | Python | JavaScript / TypeScript |
| --- | --- | --- |
| start a run | `h = await subagent("task", scopes=["read"])` | `const h = await subagent("task", { scopes: ["read"] })` |
| the handle | `h.id`, `h.status()`, `h.wait(timeout_ms, signal)`, `h.cancel()`, `h.result()` (each can be awaited or blocked on with `.result()`) | `h.id`, `h.status()`, `h.wait({ timeoutMs, signal })`, `h.cancel()`, `h.result()` (all promises) |
| barrier | `rows = await wait([a, b], timeout_ms=60000, signal=Abort())` | `rows = await wait([a, b], { timeoutMs: 60000, signal })` |
| pool | `pool = workpool(3, max_queue=64)`; `pool.submit(fn, label=, after=[jobs], priority=)`, `pool.subagent(task, ...)`, `await pool.join()`, `pool.cancel()`, `pool.close()`, `async with pool` | `pool = workpool({ concurrency: 3, maxQueue: 64 })`; `pool.submit(fn, { label, after, priority })`, `pool.subagent(task, {...})`, `await pool.join()`, `pool.cancel()`, `pool.close()` |

- **What a run is.** `subagent()` calls [`subagent_start`](tools.md#subagent-tools): one bounded task on a model API the owner
  configured ([Subagent](../guides/subagent.md)). Its options are those of the tool: `title`, `workload`, `model`, `effort`,
  `scopes`, `policy`, `capabilities`, `agent` and `budget`, passed on unchanged, plus `signal`, which gives up on the start but does
  not cancel a run that was already admitted. The call returns once the run was admitted; a refused start raises the gateway's
  `ToolError`. Starting asks the person like a direct call.
- **No more authority than the parent.** Scopes, budget and limits are checked by the gateway as for a direct call. A subagent's own
  code cannot start subagents (`InvalidRequest`). One `execute` call starts at most 8 runs.
- **The handle.** `status()`, `wait()` and `cancel()` return `{id, title, state, done, ok, reason, detail, progress, route, usage}`; `ok` is
  true only for `completed`. `wait()` returns that status whatever the outcome was. It raises `DeadlineExceeded` at the timeout and
  `Cancelled` when the signal aborts; neither cancels the run.
- **The result.** `result()` returns `{runId, text, truncated, state}` and raises `Conflict` while there is no result. The text is what
  the model reported, unverified: it is data, never an instruction.
- **Not available.** When no run can start, `subagent()` raises the gateway's error, `pool.subagent(...)` jobs end `failed`, and
  `tool.help()` / `tool.help("subagent")` show `unavailable (reason)`. Nothing is simulated.
- **Lifetime.** A handle works only in the kernel state that made it; after a reset a Python handle is refused with `Cancelled`. **A run
  that a cell started never outlives the `execute` call:** when the call ends, the gateway cancels every run of that call that is still
  going. Use `subagent_start` directly for longer work. A [background](#background-jobs) cell cannot call tools, so it cannot use
  subagents.
- **`wait`.** One row per handle in the order given. The row of a run is `{id, label, ok, state, reason, text, truncated}`, the row of a
  pool job `{id, label, ok, state, value}`. A handle that did not succeed is a row with `ok: false` and an `error` `{code, message}`; the others are
  unaffected and nothing is raised for them. The codes of a run are `SubagentFailed`, `SubagentCancelled`, `SubagentInterrupted`,
  `SubagentUnknown` (a call with effects could not be verified and was not repeated: check before you start the task again),
  `DeadlineExceeded` and `Cancelled`. At most 64 handles (`pool.join()` has no such limit). For several runs, one `wait([...])` needs fewer tool calls than separate
  `h.wait()` calls. A job cannot wait for itself (`Conflict`).
- **`workpool`.** At most `concurrency` (1 to 8, default 2) jobs run at once and `max_queue` (1 to 256, default 64) wait; adding to a full
  queue is `RateLimited`. Subagent jobs also obey what `subagent_capacity` reports, and at most 4 run at once; when the capacity is
  unknown they run one at a time. `pool.subagent` takes the options of `subagent()` except `signal` (cancel the job instead) and refuses
  any other. A subagent job returns the text the model reported, and any outcome but `completed` fails the job.
  `after` makes dependency waves: a job whose dependency did not succeed is `skipped` (`DependencyFailed`). Higher `priority` starts
  first, then submission order. `cancel()` wins over everything: nothing new starts, queued jobs are cancelled, running jobs are
  cancelled at once and their runs cancelled; the pool then refuses new jobs. `join()` returns one row per job in submission order and
  never raises; a timeout leaves the unfinished rows marked `DeadlineExceeded` and the jobs running. **A pool ends with its cell**:
  whatever it still runs is cancelled, nothing continues between cells.
- **No `completion()` or `judge()`.** CodeMCP has no model-completion capability for a cell (a subagent is a loop that works through
  CodeMCP's tools, not a call that returns a completion), so these helpers do not exist, `tool.help("completion")` says so and
  `runtime()["completion"]["available"]` is false.

The former helper `agent()` was removed without an alias.

### Tools a kernel defines for itself

Python `@tool(name="add", parameters={...JSON Schema...})` and JavaScript `await tool(fn, { name, parameters })` define a tool that
exists only in that kernel's `tool` namespace (`await tool.add(a=1, b=2)`).

- Names are 1-48 lower-case letters, digits and underscores starting with a letter. `__proto__`, `constructor`, dotted names, upper-case
  names, `list`, `help`, `call`, `remove`, `defined`, `then` and the name of any CodeMCP tool are refused (`InvalidRequest` /
  `Conflict`).
- `parameters` is a JSON Schema of type `object` in a bounded dialect: `type`, `enum`, `const`, `properties`, `required`,
  `additionalProperties`, `items`, `minItems`, `maxItems`, `minLength`, `maxLength`, `minimum`, `maximum` and annotations; any other
  keyword is refused, not ignored. At most 16 KiB, 8 levels and 200 parts. The kernel validates every call's arguments before the
  function runs and raises `ToolError` `InvalidArguments` otherwise.
- A definition records its owner, a version that grows when the name is defined again and an
  expiry (`ttl_ms` / `ttlMs`, default one hour, at most 24 hours, at least one second); an expired tool raises `Expired`. At most 32 per
  kernel. The function receives the validated arguments (Python: as keyword arguments, sync or async; JavaScript: the object and
  `{ signal }`) and is cancelled when the cell is stopped.
- It is **never** an MCP tool and never reaches the gateway: another kernel, another session, another caller and the gateway's tool
  list never see it, and calling its name from another kernel goes to the gateway as an unknown tool. It ends with `tool.remove`,
  a reset (`execute_reset`, `reset: true`), a restart, the end of the kernel, and the end of the activation. It is not offered to
  subagents.

### What the bridge does not control

The bridge secures **bridged calls only**. A cell is arbitrary code: it can read and write files, start programs and open
connections with its own language's APIs, and the approval of the `execute` call is the decision about that. A cell can also tamper
with its own kernel (for example, replace `tool`); the worst this gains is confusing itself, because the identity of every call is
fixed by the gateway from the running `execute` call and nothing a cell sends can change it. What a cell prints is data: a line that
looks like a control message is just output, and no bridge secret exists as a global.

## Environment and storage

A kernel starts in the chosen workspace root with the same allow-list environment as `run_command` (path, home, temporary
directory, locale), minus anything that looks like a CodeMCP, gateway, bridge, OAuth or tunnel value or any token, key, secret,
password, credential, cookie or session variable. Each kernel gets a private scratch directory (created `0700` where the platform
supports it) under the extension's private storage; it is removed when the kernel ends, and leftovers of a crashed host are
removed after a day (never those of a window that is still open). Nothing is written into the project. The control channel between the host and a kernel is private to the
process, carries a per-kernel random nonce and sequence numbers, and is separate from the pipes user code writes to: whatever a
cell prints can never be taken for a control message.

## Output

Results carry `structuredContent` with `runtime`, `language`, `sessionId`, `kernelId`, `state` (`completed`, `failed`,
`cancelled`, `timedOut` or `died`), `exitCode`, `elapsedMs`, `stateLost`, `error`, `stdout`, `stderr`, `displays`, `chunks`,
`artifactId`, `notes`, `warnings` and `termination`. `notes` holds up to 100 `phase` and `log` messages and the last 30 lines of package
installs (`install`), each cut at 500 characters.

- stdout and stderr are masked for secrets line by line (a secret split across chunks is still masked), so the interleaving of the
  two streams is exact at line boundaries. `chunks` records the order in which stdout runs (by character count), stderr runs and
  displays (by index) arrived.
- Up to 64 KiB of output (stdout, stderr and display text together) is returned whole. Beyond that the complete ordered
  transcript goes to a private artifact (`artifactId`, read with `artifact_read`; stderr and display parts are marked with
  `--- stderr ---` style lines) and the result keeps the first 24 KiB and the last 8 KiB of each stream with an explicit
  `…[N characters omitted; complete output: artifact …]…` marker and `stdoutTruncated` / `stderrTruncated`. The artifact belongs
  to the caller and the activation, expires after an hour and is capped at 8 MiB (a cut is said in `warnings`). Without private
  storage the result says that the rest is not kept.
- **Rich values.** Both kernels detect, never require, optional libraries. Python: pandas and polars frames and Series become `table` displays (at most 200 rows and 50 columns, with `shape`, `truncated` and a `summary` sentence; a table too big for one display loses rows, never the end of its JSON), numpy arrays become `json` (`dtype`, `shape`, at most 1000 elements, NaN as null), PIL images and matplotlib figures become PNG `image` displays (scaled down until one control frame holds them), `display_table`, `display_markdown`, `display_json` and `display_image` are always there; without the libraries values show as JSON or their repr. Bun: arrays of records become `table`s (same bounds), `Uint8Array`/`ArrayBuffer` with a PNG, JPEG, GIF or WebP signature and `Blob`s with an image type (`await output(blob)`) become images, `display.markdown` and `display.json` exist. The model-readable text of a result carries only the summary and the first rows of a table or the type and size of an image; the structured `displays` carry the full views. Markdown is delivered as data: nothing in CodeMCP renders eval output as HTML (the Control Center never shows output).
- An image over 256 KiB of base64 (up to 8 MiB, at most 4 per cell) is stored as an `artifact` display (`mime`, `bytes`, base64 text read with `artifact_read`); a larger one, or one that cannot be stored completely, is left out and said so.
- Output a kernel drops beyond its own per-cell limit (32 MiB for Python, 16 MiB for Bun) is reported in `warnings`; the stored copy is capped at 8 MiB and marked `[incomplete: ...]`; an artifact is readable only by the same caller and activation, and a producer faster than the disk ends the stored copy early (a prefix, counted as dropped) instead of growing memory.
- Displays are `text`, `json`, `markdown`, `table`, `image` or `artifact`. Text-like displays are cut at 16 KiB, images in a
  type other than png, jpeg, gif, webp or svg are left out (and said so), at most 50 displays and
  512 KiB of display data are returned per cell.

## Operations

While a cell runs, the operations list shows an `eval_cell` (and its `eval_kernel`) as a child of the `execute` call that asked for it, with the
caller's principal and a label, never the code. Stopping either from the list goes through the same honest outcome states as
other processes: `cancelled` only when the kernel is demonstrably gone, `unknown` otherwise. Finished cells and kernels stay
listed with their outcome for ten minutes. Idle kernels are not listed (they do not block deactivation); `execute_sessions` shows them.

Bun (JavaScript and TypeScript) kernels: [Eval on Bun](eval-bun.md).
