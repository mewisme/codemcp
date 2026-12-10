# Eval: code kernels for MCP clients

`eval` runs a cell of Python or JavaScript/TypeScript in a retained kernel and returns its ordered output. Globals persist
between cells of the same session, so a client can load data once and keep working with it. Four small tools manage the
kernels. Everything runs in the workspace host (local, SSH, WSL or container), never in the VS Code extension host process
itself.

## Trust: this is arbitrary code execution

`eval` is category **execute**. A cell runs with the operating-system rights of the user who runs the editor. It can read and
write every file that user can, start programs and use the network. CodeMCP does **not** sandbox it, and the environment
filter below reduces accidental exposure only.

- The permission mode decides whether the user is asked. When asked, the prompt names the runtime and shows the **complete
  code**, taken from the validated arguments and not from a shortened summary. A cell that cannot be shown completely (more than
  64 KiB of characters or 256 KiB of text, control or bidirectional formatting characters other than newline, tab and carriage
  return, or an over-long title) is refused before any prompt.
- Allow once covers that call. Allow for the session covers only the identical cell, for `eval` alone: it never authorizes any
  other tool.
- The workspace must be trusted, as for every execute tool.
- Calling other CodeMCP tools from inside a cell is **not available yet**: a cell that asks for a tool gets an
  `UnsupportedCapability` error. When the bridge exists, every nested call will go through the same approval and policy path as a
  direct MCP call; approving a cell will never approve what it calls.

## Tools

| Tool | Category | Asks | Purpose |
| --- | --- | --- | --- |
| `eval` | execute | per permission mode | run one cell |
| `eval_sessions` | read | no | list the caller's own kernels |
| `eval_status` | read | no | runtime states, versions, limits; optionally one session |
| `eval_interrupt` | control | never | stop the running cell of one of the caller's sessions |
| `eval_reset` | control | never | discard one session's globals |

`eval_interrupt` and `eval_reset` end only the caller's own work and start nothing, so, like `process_cancel`, they never ask
and no permission mode refuses them. A managed agent can use `eval` and the two read tools within its delegated scopes; it cannot
call the control tools (it has `timeoutMs` and `reset` on `eval` itself).

### `eval` arguments

| Argument | Meaning |
| --- | --- |
| `language` | `py` (Python) or `js` / `ts` (Bun). `ts` is typed JavaScript on the same Bun kernel. Required. |
| `code` | 1 to 65 536 characters. Required. |
| `title` | Optional label (up to 120 characters) shown in the operations list. |
| `root` | Workspace root index the kernel starts in (default 0). The root must be on a real file system. |
| `sessionId` | Name of the caller's session (`A-Za-z0-9._:-`, up to 64 characters, default `default`). |
| `timeoutMs` | 1 to 600 000 (default 120 000). |
| `reset` | Start the session with fresh globals before this cell. |
| `persistent` | Default `true`. `false` runs the cell in a throw-away kernel; it cannot be combined with `sessionId` or `reset`. |

The gateway validates these exactly as the workspace host does (a shared fixture, `crates/gateway/tests/fixtures/eval-args.json`,
is checked by both test suites).

## Languages and runtimes

| Language | Runtime | Provided by |
| --- | --- | --- |
| `py` | CPython | The interpreter CodeMCP finds (never installed by CodeMCP) |
| `js`, `ts` | Bun | The Bun release the Asset Manager downloads, verifies and keeps in private storage |

`eval_status` reports each runtime as `ready`, `provisioning`, `unavailable`, `unsupported` or `disabled` (turned off in `codemcp.eval.<runtime>.enabled`), with a version and a short reason
that never contains a path. A runtime that is not ready makes `eval` fail with `UnsupportedCapability` and that reason; one runtime
being unavailable never affects the other or any other tool. The person sees the same states, the downloaded Bun with its verification, the live kernels and the settings on the Control Center's [Runtimes & Assets](../guides/runtimes-and-assets.md) page.

## Sessions and state

A kernel belongs to its **owner**: the workspace identity and activation, the authenticated caller, the managed agent and attempt
when there is one, the workspace root, the runtime and the `sessionId`. None of these is taken from the arguments except the
alias and the root index inside the caller's own namespace, so another caller, another managed-agent attempt, another
activation or another root never sees, reaches or resets the kernel; a foreign session looks exactly like a missing one. The
`kernelId` in results is an opaque name; it grants nothing.

- **Order.** Cells of one session run one at a time in the order they were submitted; at most 8 may wait. Cells of different
  sessions run concurrently, at most 4 at a time in the whole editor; further cells wait their turn in order.
- **Success keeps state; failure may have changed it.** A cell that raises leaves the globals it had set before the error.
- **Reset.** `reset: true` on a cell, or `eval_reset`, gives that one session (that runtime) fresh globals. `eval_reset` also
  stops a running cell and drops the cells still waiting. The other runtime and the other sessions are untouched.
- **Death.** If the kernel's process goes away during a cell the result says `died` and `stateLost: true`. The cell is **never
  run again**, and the cells that were waiting behind it fail with `Conflict`. The next cell starts a fresh kernel and says that
  the earlier one ended and its globals are gone. The same message is given after an idle stop, an eviction to make room, a kill
  after an interrupt, or a kernel killed from outside.
- **Interrupt and timeout.** The cell is asked to stop. If its backend does not end it within 3 seconds, the kernel's whole
  process tree is killed. The result says whether the kernel survived (`stateLost: false`, globals kept) or was killed, and what
  the kill left behind: `termination.outcome` is `gone` (every process is demonstrably gone), `survivors` (with a count) or
  `unknown`. A stop that cannot be proved is never reported as confirmed.
- **Limits.** 8 kernels per caller and 16 in the editor. At a limit the least recently used idle kernel is stopped (its session
  is told on its next cell); when every kernel is busy the call fails with `RateLimited`. A kernel idle for 30 minutes is
  stopped.
- **Lifetime.** Every kernel and its process tree stop when the workspace activation ends (handoff, lease loss, deactivation,
  window close or remote disconnect). A kernel never moves to another workspace, and a call whose activation changed while it
  waited or ran gets `WorkspaceChanged` instead of a result.

## Environment and storage

A kernel starts in the chosen workspace root with the same allow-list environment as `run_command` (path, home, temporary
directory, locale), minus anything that looks like a CodeMCP, gateway, bridge, OAuth or tunnel value or any token, key, secret,
password, credential, cookie or session variable. Each kernel gets a private scratch directory (created `0700` where the platform
supports it) under the extension's private storage; it is removed when the kernel ends, and leftovers of a crashed host are
removed after a day. Nothing is written into the project. The control channel between the host and a kernel is private to the
process, carries a per-kernel random nonce and sequence numbers, and is separate from the pipes user code writes to: whatever a
cell prints can never be taken for a control message.

## Output

Results carry `structuredContent` with `runtime`, `language`, `sessionId`, `kernelId`, `state` (`completed`, `failed`,
`cancelled`, `timedOut` or `died`), `exitCode`, `elapsedMs`, `stateLost`, `error`, `stdout`, `stderr`, `displays`, `chunks`,
`artifactId`, `warnings` and `termination`.

- stdout and stderr are masked for secrets line by line (a secret split across chunks is still masked), so the interleaving of the
  two streams is exact at line boundaries. `chunks` records the order in which stdout runs (by character count), stderr runs and
  displays (by index) arrived.
- Up to 64 KiB of output (stdout, stderr and display text together) is returned whole. Beyond that the complete ordered
  transcript goes to a private artifact (`artifactId`, read with `artifact_read`; stderr and display parts are marked with
  `--- stderr ---` style lines) and the result keeps the first 24 KiB and the last 8 KiB of each stream with an explicit
  `…[N characters omitted; complete output: artifact …]…` marker and `stdoutTruncated` / `stderrTruncated`. The artifact belongs
  to the caller and the activation, expires after an hour and is capped at 8 MiB (a cut is said in `warnings`). Without private
  storage the result says that the rest is not kept.
- Displays are `text`, `json`, `markdown`, `table`, `image` or `artifact`. Text-like displays are cut at 16 KiB, images over
  256 KiB of base64 or in a type other than png, jpeg, gif, webp or svg are left out (and said so), at most 50 displays and
  512 KiB of display data are returned per cell.

## Operations

While a cell runs, the operations list shows an `eval_cell` (and its `eval_kernel`) as a child of the `eval` call that asked for it, with the
caller's principal and a label, never the code. Stopping either from the list goes through the same honest outcome states as
other processes: `cancelled` only when the kernel is demonstrably gone, `unknown` otherwise. Finished cells and kernels stay
listed with their outcome for ten minutes. Idle kernels are not listed (they do not block deactivation); `eval_sessions` shows them.

Bun (JavaScript and TypeScript) kernels: [Eval on Bun](eval-bun.md).
