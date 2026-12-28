---
title: Execute JavaScript and TypeScript kernel
summary: What js and ts cells can do on Bun, built-in helpers, packages and interrupt behavior
tools:
  - execute
guides:
  - execute/overview
  - execute/tools
  - execute/jobs
---
# Execute: JavaScript and TypeScript on Bun

`js` and `ts` cells run in one retained Bun worker per session (they share the kernel; `ts` just erases types, JSX is unsupported). The Bun binary is the one the editor downloaded and verified; no global `node` or `bun` is used. A cell is arbitrary code with the editor user's rights (see `codemcp://help/execute/overview`). `execute_status` shows whether Bun is `ready`, `provisioning`, `unavailable` or `unsupported`.

## Cells

- Top-level `await`, `import` statements, dynamic `import()` and `require()` work (`import.meta` does not). Bare package names resolve in the kernel's managed package directory first; relative paths against the cell's working directory (the workspace root).
- Variables, functions, classes and imports stay in the session: `let counter = 0` in one cell, `counter++` in the next. A name can be declared again. A failing cell keeps everything defined before the failure.
- The value of the last expression is shown: strings as text, arrays of flat objects as a `table`, other plain data as `json`, bytes as a short hex summary, everything else through `util.inspect`.
- `console.log/info/debug` go to stdout and `console.warn/error` to stderr; `print(...)` is `console.log`. Output order is preserved. Output is limited to 16 MiB per cell.
- The worker starts with `--no-env-file` and `--no-install`: a `.env`, `bunfig.toml` or `package.json` in the workspace never influences it, and nothing is downloaded at import time.
- Errors report name, message and a traceback naming the cell (`cell-3.ts:4`); line numbers are mapped back to the original and are best effort for heavily rewritten code. An unhandled rejection during a cell fails that cell; one after the cell ended is reported on stderr of the next cell.

## Helpers that exist (globals)

`print`, `log(message, data?)`, `phase(title)` (progress notes shown with the result), `env(key?, value?)`, `output(x)`, `display.text(x)`, `display.markdown(x)`, `display.json(x)`, `display.table(rows)` (a non-empty array of flat objects), `display.image(bytes | base64, mime)`, `runtime()` (kernel facts; `completion.available` is false), `bun.version`, `bun.install(specs, { scripts? })`, `tool`, `ToolError`, `read(path)`, `write(path, content, { overwrite })`, `sh(command)`, `subagent`, `wait`, `workpool`, `Subagent`, `WorkPool`. The tool helpers (`tool`, `read`, `write`, `sh`) are async: always `await` them. See `codemcp://help/execute/tools` and `codemcp://help/subagent/overview`.

`completion()` and `judge()` do not exist (no model-completion capability). `await tool(fn, { name, parameters })` defines a tool that lives only in this kernel's `tool` namespace and never becomes an MCP tool; names, schema dialect and limits are as in the Python kernel (see `codemcp://help/execute/python`).

## Packages

```
const r = await bun.install(["zod@3"]);   // [{ name, version }], restartRequired
const { z } = await import("zod");
```
Installs go to a managed per-kernel environment (`bun add --ignore-scripts`); the workspace's `package.json`, lockfile and `node_modules` are never read or written. `{ scripts: true }` runs lifecycle scripts only if the install policy allows it. The install is bounded (180 s) and cancelled with the cell. If the new package is not visible or an already loaded package was updated, the worker is replaced after the cell: the result has `stateLost: true`, a `worker-restarted` status and the stderr line `Worker restarted; globals cleared`. Re-declare what you need.

## Interrupt and timeout

An async cell (awaiting a promise, timer or fetch) ends `cancelled` or `timedOut` and the worker and its globals stay; promises it left pending keep running until a reset, but can no longer call CodeMCP tools or install packages (`Cancelled`). A synchronous `while (true) {}` cannot be interrupted cooperatively: after the grace period the worker's process tree is killed (`stateLost: true`, `termination` outcome) and the next cell starts a new worker. A worker that exits or is killed ends the cell as `died`; it is never replayed.

## Example

```
execute {language: "ts", code: "const files: string[] = JSON.parse(await read('manifest.json')).files;\ndisplay.json({count: files.length});\nfiles.length"}
```
