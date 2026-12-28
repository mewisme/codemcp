# Eval: JavaScript and TypeScript on Bun

**Language:** English · [Tiếng Việt](../vi/reference/eval-bun.md).

The Bun backend of `execute` runs `js` and `ts` cells in a retained Bun process per session. It uses the managed Bun binary provisioned by
the asset manager and a worker script that ships inside the extension. It never runs
a global `node` or a global `bun`, and no Bun binary is part of the extension package.

A cell is arbitrary code. `Bun.spawn`, file access, network access and `process.exit` are available to it exactly as they are in any
Bun script; the backend is not a sandbox. What it does protect is the control channel between the editor and the worker, the
workspace's own project files, and the lifetime of the process tree.

## Availability

`probe` asks the runtime resolver for the managed Bun and maps the answer to a status. It never installs anything by itself and never
falls back to another runtime. Starting a kernel installs a missing Bun when downloads are allowed.

| State | Meaning | Retry |
| --- | --- | --- |
| `ready` | the managed Bun and the bundled worker exist | |
| `provisioning` | the runtime is being downloaded or installed | yes |
| `unavailable` | not installed and the download failed (offline, rate limit), could not be verified (digest missing or mismatching), automatic downloads are off, or the worker script is missing from this installation | yes for offline and transient failures, no for verification and installation problems |
| `unsupported` | no Bun build exists for this platform | no |

Starting a kernel waits up to 90 seconds for the installation, which goes on when that wait or the cell ends. When Bun cannot be used the
start fails with the reason. Python cells and every other tool keep working.

The worker needs Bun's REPL transform (`Bun.Transpiler` option `replMode`), which keeps declarations alive between cells. It is
present in Bun 1.4.4 and 1.4.5, the versions this backend was tested with; a Bun without it is refused when the kernel starts.

## Cell semantics

- `js` and `ts` cells are evaluated by one worker process per session. TypeScript types are erased by Bun's transpiler; JSX is not
  supported.
- Top-level `await`, dynamic `import()`, ESM `import` statements and `require()` work. `import` statements and `import()` in a cell
  resolve bare package names in the managed package directory first, and relative paths against the working directory of the
  cell. `import.meta` is not available.
- Variables, functions, classes and imports declared by a cell stay in the session: `let counter = 0` in one cell and
  `counter++` in the next. A name can be declared again by a later cell (`const x` twice is not an error). A cell that fails keeps
  everything it defined before the failing statement; globals are never rolled back.
- The value of the last expression is shown as a result: strings as text, arrays of flat objects as a `table`
  (`{ columns, rows }`), other plain data as `json`, bytes as a short hex summary, everything else through `util.inspect` as text.
- `console.log/info/debug` go to stdout and `console.warn/error` to stderr, formatted like Node's `console`. `print(...)` is
  `console.log`. Output keeps its order relative to results.
- Helpers: `print`, `log(message, data?)`, `phase(title)` (progress statuses), `env(key?, value?)`, and
  `display.text/markdown/json/table/image(...)` for explicit results. `display.image(bytes | base64, mime)` sends an image.
- Bun APIs (`Bun.file`, `Bun.spawn`, `Bun.serve`, ...) are available because the cell is arbitrary code.
- Errors report the error name, message and a traceback whose frames name the cell (`cell-3.ts:4`). Bun runs a transformed
  version of the cell, so line numbers are mapped back to the original source by aligning tokens; they are exact for ordinary code
  and best effort for code that the transpiler rewrites heavily. Syntax errors point at the cell's own source. Frames of the worker
  and of the managed directory never appear.
- An unhandled rejection or uncaught exception while a cell runs fails that cell. One after the cell ended is reported on stderr
  of the next cell.
- Long texts are cut before they travel: a `log` message at 2000 characters, a `phase` title at 500, an error message at 8000 and a
  traceback at 64 KiB. Log data too large for a frame is left out.
- The working directory of a cell is the workspace root chosen by the manager. The worker itself starts in the managed
  directory with `--no-env-file` and `--no-install`, so a `.env`, a `bunfig.toml` or a `package.json` in the workspace never
  influences the runtime and Bun never downloads a missing package at import time.
- Output is limited to 16 MiB per cell (stdout and stderr together). The rest is dropped and a status `output-truncated` says so.
  `process.stdout.write` returns `false` under pressure and emits `drain`, so producers that honour it are paced by the channel.
  A display larger than half of the frame limit (an image: larger than nearly the whole frame) is dropped with a note on stderr.

## Control channel

The host and the worker talk over Bun's `child_process` IPC (`serialization: "json"`). Every message is one string holding one NDJSON
frame of the common codec (`{"v":1,"n":<nonce>,"q":<seq>,"t":<type>,...}`), decoded on the host by `FrameDecoder`: version, per-kernel
nonce, strictly increasing sequence, frame size and nesting depth are checked, and any violation stops the kernel and ends the cell as
`died` with a `ProtocolViolation` error. The same rules are mirrored by the worker for host frames.

Why IPC rather than an extra pipe: it behaves the same on Windows, Linux and macOS (an extra file descriptor only works for synchronous
calls in Bun on Windows, which cannot give backpressure), it is message framed, and the user's stdout and stderr are different pipes that
are never parsed as frames. Grandchildren started by a cell do not inherit the channel.

The nonce is not in argv or the environment. The host sends it in the first message (`hello`); the worker keeps it in a closure, removes
`process.send` from the process object and the channel variables from `process.env` before any cell runs, and builds all frames itself.

What this does and does not stop:

- Frame-looking text printed with `console.log`, `process.stdout.write`, `fs.writeSync(1, ...)`, `fs.writeSync(2, ...)` or by a
  child process is plain output.
- Garbage written to the IPC descriptor, or a frame with a wrong nonce, tears the channel down; the kernel is reported as `died`.
- Code in the same process can still reach its own channel by other means (for example by guessing the descriptor), and can
  of course crash or kill the worker. It cannot make the host accept a frame without the nonce, but it is not isolated from it. Treat
  every cell as having the privileges of the user.

## Lifecycle

- `execute` enforces the cell's `timeoutMs` and the abort signal. Both first interrupt cooperatively: an async cell (waiting on a
  promise, a timer, a fetch) ends as `cancelled` or `timedOut` and the worker, with its globals, stays. If the worker does not answer
  within the grace period (a synchronous `while (true) {}`), the worker and all its descendants are killed
  with the shared process-tree killer. The result is then `cancelled` or `timedOut` with `stateLost: true` and the termination
  report (`gone`, `survivors` or `unknown`); the next cell starts a fresh worker. Promises that a cancelled cell left pending keep
  running in the surviving worker, as they would in any JavaScript process, until the session is reset. Work that an ended cell left
  behind can no longer call CodeMCP tools or install packages: such a request fails with `Cancelled` and is never sent under the cell
  that runs by then.
- A worker that exits on its own, or is killed from outside, ends the running cell as `died` (`stateLost: true`) and the handle's
  `exited` promise settles; the cell is never replayed. The processes it left running are stopped first and the result says what became
  of them (`termination`). On Windows a process is found through its parents: one whose own parent ended before the worker is not
  found and keeps running.
- `reset` replaces the worker with a new process; nothing leaks from the old globals. `dispose` kills the tree and releases the Bun
  lease.

## Packages

Packages live in a managed environment per kernel directory (`<kernel dir>/pkg`, with its own `package.json`, lockfile and
`node_modules`) and a private cache. The workspace's `package.json`, lockfile and `node_modules` are never read or written by an
install.

```ts
const r = await bun.install(["zod@3", "@scope/pkg@^1"]);   // [{ name, version }], restartRequired
const { z } = await import("zod");
```

- `bun.install(specs, { scripts? })` runs `bun add --ignore-scripts` in the managed directory. Specifiers that start with `-` or hold
  control characters are refused; paths, tarballs and URLs are allowed and are passed to the installer as they are. With
  `{ scripts: true }` the install runs with `--trust` and lifecycle scripts run; this needs a yes from the
  manager's install policy (`installPolicy` of `createBunBackend`). Without a policy, script installs are refused and plain installs
  are allowed.
- Progress lines from the installer arrive as `install` statuses and are shown in the result's `notes`. The install is bounded (180 s by default) and cancelled with the
  cell; the installer and everything it started are killed. An unreachable registry fails with a retryable "the package registry could not
  be reached" error instead of hanging. Registry settings come from the kernel environment and the user's Bun configuration.
- A package that is new to the managed directory is imported by the worker right away to prove it can see it. If a package was
  already installed (an update the worker may have loaded) or the new package is not visible, the worker is replaced after the
  cell: the cell completes with `stateLost: true`, a `worker-restarted` status and the line `Worker restarted; globals cleared` on stderr.
  Prior state is never silently kept.

## Helpers

The worker defines `tool`, `ToolError`, `read`, `write`, `sh`, `output`, `display`, `log`, `phase`, `runtime`, `print`, `env`, `bun.install`, `subagent`, `wait`, `workpool`, `Subagent` and `WorkPool` as globals (see [Subagents, `wait` and `workpool`](eval.md#subagents-wait-and-workpool)). `tool` is a
read-only proxy: `await tool.read_file({ path })` calls a CodeMCP tool, `await tool(fn, { name, parameters })` defines a tool of the
kernel. Calls are `tool_request` frames with `bridge: true` and the kind `call`, `list`, `register` or `unregister`; the host's
`tool_reply` carries the typed answer. The semantics are those of
[Eval: calling CodeMCP tools from a cell](eval.md#calling-codemcp-tools-from-a-cell); a cell's own use of `Bun.spawn` or `node:fs`
is not part of it. A wait that is abandoned (an aborted `signal`) sends a `tool_request` frame of kind `cancel` naming the request, and the host ends that nested call. A pool's jobs receive an `AbortSignal` and are cancelled at once when the pool is cancelled or the cell ends (a function that ignores the signal keeps running as any promise would, but the pool no longer counts it).

## Packaging and platforms

`scripts/bundle.mjs` bundles `src/workspace/eval/bun/worker.ts` to `dist/eval/bun-worker.js`; `scripts/package.mjs` ships it and
`scripts/verify-vsix.mjs` requires it and rejects any Bun or Node binary in the package. The host starts
`<managed bun absolute path> --no-install --no-env-file dist/eval/bun-worker.js` without a shell, in the managed directory, with the
environment the manager filtered plus private temp and cache directories.

Verified on: Windows 11 x64 with Bun 1.4.4 and Debian (WSL2, glibc) x64 with Bun 1.4.5. macOS and arm64 builds are provisioned
by the asset manager but have not been run by this backend's tests.
