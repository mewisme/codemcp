---
title: Execute Python kernel
summary: What a py cell can do, its magics, built-in helpers, rich output and interrupt behavior
tools:
  - execute
guides:
  - execute/overview
  - execute/tools
  - execute/jobs
---
# Execute: the Python kernel

`execute {language: "py"}` runs cells in one retained CPython process per session (3.9 to 3.14; PyPy is unavailable). The interpreter is chosen from: an explicitly configured one, the active `VIRTUAL_ENV`/`CONDA_PREFIX`, the project's `.venv` or `venv`, then `python3`, `python`, the Windows `py -3` launcher. When none of these is usable, the editor downloads and verifies its own CPython. A cell is arbitrary code with the editor user's rights (see `codemcp://help/execute/overview`).

## Cells

- Globals persist for the session. Cells are compiled with top-level `await` allowed and run on one retained asyncio event loop; background tasks only progress while a cell is running.
- The value of a trailing expression is echoed as a display unless the cell ends with `;`; `None` is not echoed. JSON-safe `dict`/`list` become `json`; pandas or polars frames become `table` (first 200 rows, 50 columns, with `shape` and `truncated`); numpy arrays become `json` (at most 1000 elements); PIL images and Matplotlib figures (rendered after every cell with `Agg`) become PNG images; everything else is its `repr` as `text`. An integer beyond ±(2^53 - 1) inside these is shown as a string of its digits; as a tool argument it is refused (`InvalidRequest`), so pass a string. These libraries are detected, never required.
- Errors give a `failed` result with `name`, `message` and a traceback naming the cell (`<cell:N>`, or the `title`). Definitions made before the error stay. `sys.exit(n)` ends the cell (non-zero `n` is `failed` with `exitCode`) and keeps the kernel.
- `input()` raises `EOFError` (stdin is closed). `print`, `sys.stdout` and `sys.stderr` are captured in order; output of child processes is attributed to the cell that started them.

## Helpers that exist (builtins)

`display(obj)`, `display_markdown(text)`, `display_json(obj)`, `display_table(obj, title=None)` (a DataFrame or a list of dicts), `display_image(bytes_or_path, mime="image/png")`, `output` (same as `display`), `log(message, data=None)` and `phase(title)` (progress notes shown with the result), `runtime()` (kernel facts: version, cwd, bridge limits, defined tools; `completion.available` is false), `tool`, `ToolError`, `read(path)`, `write(path, content, overwrite=True)`, `sh(command)`, `subagent`, `wait`, `workpool`, `Abort`, `Subagent`, `WorkPool`. `tool`, `read`, `write`, `sh` call CodeMCP tools: see `codemcp://help/execute/tools`. `subagent`/`wait`/`workpool` start subagents: see `codemcp://help/subagent/overview`. A global of the same name in your own code hides a helper.

`completion()` and `judge()` do not exist; CodeMCP has no model-completion capability and nothing simulates them.

`@tool(name="add", parameters={...})` defines a tool that exists only in this kernel's `tool` namespace (names: lower-case letters, digits, underscores, up to 48 chars; at most 32 per kernel; a bounded JSON Schema subset; `ttl_ms` default one hour, at most 24 hours). It never becomes an MCP tool and ends with a reset or the kernel.

## Magics

A line starting with `%name` or `!` is a magic only when the cell is not valid Python without that treatment. Unknown names fail with `MagicError`.

| Magic | Behavior |
| --- | --- |
| `%pip install ...` | the kernel interpreter's own `pip` with no shell; also `uninstall`, `list`, `show`, `freeze`, `check` (these four print to stdout; an install reports in the result's `notes`). By default installs go to the kernel's private `site` folder on `sys.path`; the user's environment is untouched. `uninstall`, `show`, `check` need `--env project`, which targets only a virtual environment and only when project installs are allowed. `--user`, `--target`, `--prefix`, `--root`, `--home` are refused |
| `%load PATH` | executes a UTF-8 file (up to 4 MiB) in the session globals; it must resolve inside a workspace folder |
| `%run PATH [args]` | runs a script as `__main__` in its own namespace with `sys.argv`, then copies public names into the session |
| `%cd`, `%pwd`, `%ls` | change/print/list directory (a `%cd` sticks) |
| `%env`, `%env NAME`, `%env NAME=VALUE` | show, read or set environment variables of the kernel |
| `%time`, `%%time`, `%timeit`, `%%timeit` | timing |
| `%who`, `%whos` | names and a table of them |
| `%reset [-f]` | clear the globals |
| `%matplotlib` | accepted; figures are always rendered inline |
| `!command` | runs through the platform shell with stdin closed; a non-zero status is reported on stderr, not raised |
| `%%bash`, `%%sh` | runs the body with `bash`/`sh` found on PATH (on Windows it may be Git Bash or WSL, else the cell fails) |

Not supported: every other magic and cell magic, `%load_ext`, `%%writefile`, `%%capture`, `%debug`, `%edit`, `x = %magic`.

## Interrupt and timeout

A stop raises `KeyboardInterrupt` in the main thread. A cell that unwinds ends `cancelled` or `timedOut` with its globals kept (`stateLost: false`). If it has not ended after the grace period the process tree is killed (`stateLost: true`, with a `termination` outcome) and the next cell starts a fresh kernel. Tight native loops that never return control are the usual cause.

## Example

```
execute {language: "py", code: "import json\nrows = json.loads(read('data/items.json'))\nlen(rows)"}
execute {language: "py", code: "display_table(rows[:20], title='first rows')\nsum(r['qty'] for r in rows)"}
```
The second cell reuses `rows` from the first, as long as the kernel is alive; if the result says the earlier kernel ended, run the first cell again.
