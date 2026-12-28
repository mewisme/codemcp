# Eval: the Python kernel

**Language:** English · [Tiếng Việt](../vi/reference/eval-python.md).

`execute` with `language: "py"` runs cells in one retained CPython process per session. This page describes what that process is, how it is chosen and started, what the magics do, and what it cannot protect you from.

> **A Python cell is arbitrary code.** It runs with the permissions of the user that started the editor: it can read any file that user can read, start programs, and use the network. The control channel below keeps *protocol integrity* (output can never be mistaken for a control message); it is not a sandbox. Approval of an `execute` call is approval of that code.

## Which Python

The first usable candidate wins:

1. The explicitly configured interpreter. It must be an absolute path to an existing, executable file whose version probe passes. If it is configured and unusable, the kernel is unavailable (no silent fallback). A path that comes from *workspace* settings is ignored unless the workspace is trusted for it.
2. The environment the editor was started in: `VIRTUAL_ENV`, then `CONDA_PREFIX`.
3. The project's `.venv` or `venv` (it must contain `pyvenv.cfg`) in the workspace folder that contains the cell's directory.
4. `python3`, then `python` on `PATH`, then the Windows launcher `py -3`. The Microsoft Store stub in `WindowsApps` is skipped.

Each candidate is asked for its version with a bounded (8 s) probe that never goes through a shell; results are cached by the executable's path, size and modification time. **Supported: CPython 3.9 to 3.14.** Other versions and other implementations (PyPy) are reported as unavailable. When no interpreter is configured and none of these is usable, CodeMCP downloads the newest supported CPython from the [`astral-sh/python-build-standalone`](https://github.com/astral-sh/python-build-standalone) releases (`install_only_stripped` builds), verified, kept up to date and kept from cleanup while a kernel runs on it (source `managed`). It follows `codemcp.assets.autoDownload`; with it off and nothing downloaded, the status says why (without any path) and the rest of the extension, including the Bun runtime, is unaffected. See [Runtimes & Assets](../guides/runtimes-and-assets.md#python).

## How the kernel runs

`python -u -X utf8 runner.py` (the runner is one standard-library-only file shipped as `dist/eval/python/runner.py`), started in its own process group on POSIX. It receives the environment the manager already filtered, plus `PYTHONUNBUFFERED=1` and `PYTHONIOENCODING=utf-8`. The user site-packages directory is *not* disabled, so a user's `--user` installs stay importable (the kernel never writes there).

**Control channel.** Two inherited pipes, descriptor 3 (host → kernel) and 4 (kernel → host), carry newline-delimited JSON frames `{"v":1,"n":<nonce>,"q":<seq>,"t":<type>,…}`. The host verifies version, nonce, strictly increasing sequence, size (`maxFrameBytes`) and nesting depth; any violation kills the kernel and fails the cell with `ProtocolViolation`. The kernel validates the same things on frames it receives and exits on a violation. The nonce is sent inside the first frame on that private channel, never through argv or the environment. stdin is the null device, so `input()` raises `EOFError` and can never read a frame. The runner moves the channel to non-inheritable descriptors, so programs a cell starts never see it.

**Output.** Python-level `print`, `sys.stdout`, `sys.stderr` and `sys.stdout.buffer` are carried as `stdout`/`stderr` frames, in order with everything else, so text that looks like a frame is just text. Output of child processes (`os.system`, `subprocess`, native code writing to descriptors 1 and 2) goes to the real stdout/stderr pipes, which the host reads but never parses as frames; the runner writes a random end-of-cell marker to both pipes before it reports `done` so child output is attributed to the cell that started it. A forked child (`os.fork`, `multiprocessing` with the fork method) gives up the control channel: what it prints, logs or displays goes to those pipes as text, it cannot call CodeMCP tools, and it exits if it reaches the end of the cell. Text is delivered in chunks of at most 16 KiB; the kernel blocks when the host is not reading (back-pressure), and a per-cell budget (default 32 MiB) drops the rest and reports `output_truncated` with the dropped byte count. Frame-sized limits apply to displays: an image or table larger than a frame is replaced by a text note saying it was omitted.

**Residual risk.** Cell code lives in the same process as the runner and could, with effort, locate the control descriptors or read the process's memory (including the nonce) and write forged frames. That is part of "arbitrary code"; the effect is limited to that kernel and its own cell. It cannot reach another session's kernel.

## Cells

- Globals persist for the session. Each cell is compiled with top-level `await` allowed and run on one retained asyncio event loop (so tasks and loop-bound objects survive between cells; background tasks only make progress while a cell is running).
- The value of a trailing expression is echoed as a display, unless the cell ends with `;`. `None` is not echoed. `dict`/`list` that are JSON-safe become a `json` display; a pandas or polars `DataFrame` becomes a `table` display (first 200 rows); a PIL image or a Matplotlib figure becomes a PNG `image`; anything else becomes the `repr` as `text`. Open Matplotlib figures are rendered after every cell (the `Agg` backend is the default). These libraries are detected, never required; if rendering fails the display falls back to text. Helpers (always available): `display(obj)`, `display_markdown(text)`, `display_json(obj)`, `display_image(bytes_or_path, mime="image/png")`.
- Errors produce a `failed` result with `name`, `message` and a traceback whose frames name the cell (`<cell:N>`, or `<title>` when a title was given) with correct line numbers; runner frames are hidden. Definitions made before the error stay; nothing is replayed. `sys.exit(n)` ends the cell (`failed` with `exitCode` for a non-zero `n`) and keeps the kernel. `KeyboardInterrupt` raised by an interrupt request ends the cell as cancelled or timed out.
- The kernel starts each cell in the directory the manager chose, but a `%cd` sticks until the manager picks a different directory.
- `%reset`, the manager's reset and a restart all clear the globals (`reset` also restores the working directory, environment and event loop; imported modules stay cached in `sys.modules`).

## Interrupt, timeout, escalation

Cancelling a cell or reaching its timeout sends an `interrupt` frame. The kernel raises `KeyboardInterrupt` in the main thread (POSIX: `pthread_kill(SIGINT)`, which also wakes blocked system calls; Windows: an in-process `SIGINT`, which also wakes `time.sleep`). A cell that unwinds ends `cancelled`/`timedOut` with `stateLost: false` and its globals intact. If it has not finished after the grace period (2 s by default), the host kills the kernel's process tree (`terminateTree`: process group on POSIX, `taskkill /T` plus verification on Windows) and reports `stateLost: true` with the proven `termination` outcome; the next cell on that handle reports `died`, and the manager starts a fresh kernel (nothing is ever replayed). On Windows a cell blocked inside a child process wait (`subprocess.run` of a long program) cannot be interrupted cooperatively and goes through the escalation. A kernel that dies on its own (killed, `os._exit`, crash) ends the running cell as `died` with `stateLost: true`; the processes it left running are stopped first and `termination` says what became of them. On Windows a process is found through its parents: one whose own parent ended before the kernel is not found and keeps running.

## Magics

A line that starts with `%name` or `!` is a magic only when the cell is not valid Python without that treatment, so ordinary code is never reinterpreted. Unknown names fail with `MagicError: unknown magic %name; supported: …`.

| Magic | Behavior |
| --- | --- |
| `%pip …` | Runs the selected interpreter's own `python -m pip`, with no shell and `PIP_USER`/`PIP_TARGET`/… removed from its environment. What `install` and `uninstall` say is shown in the result's `notes` (`status` frames with `op: "pip"`); what `list`, `show`, `freeze` and `check` print is the cell's output. Commands: `install`, `uninstall`, `list`, `show`, `freeze`, `check`. **Managed (default):** `install` goes to `<kernel dir>/site`, which is put on `sys.path` and `PYTHONPATH` (so child Pythons see it); the user's environment is never changed. `list`/`freeze` read only that folder; `uninstall`, `show` and `check` need `--env project`. **`%pip --env project …`:** operates on the interpreter's own environment, only when it is a virtual environment (never a shared installation) and project installs are allowed. Refused: `--user`, `--target`/`-t`, `--prefix`, `--root`, `--home`, `--python`, `--break-system-packages`, other pip commands (`config`, `cache`, `download`, …). Installing needs network access to the configured index, or `--no-index --find-links DIR` offline. |
| `%load PATH` | Reads a UTF-8 file (≤ 4 MiB) and executes it in the session's globals, naming the file in tracebacks. The path (spaces allowed, quotes optional) must resolve, after symlinks, to a location inside a workspace folder; anything else is refused. |
| `%run PATH [args]` | Runs a script as `__main__` in its own namespace with `sys.argv` set, then copies its public names into the session. Not limited to the workspace (it is code execution anyway). |
| `%cd [dir]`, `%pwd`, `%ls [dir]` | Change/print the working directory; list a directory (`/` marks folders). |
| `%env`, `%env NAME`, `%env NAME=VALUE` | Show, read or set environment variables of the kernel (and its children). |
| `%time STMT`, `%%time` | Run and print CPU and wall time (the value is still echoed). |
| `%timeit [-n N] [-r R] STMT`, `%%timeit` | `timeit` with automatic loop count unless given; prints the best per-loop time. |
| `%who`, `%whos` | Names, and a table of name, type and short value. |
| `%reset [-f]` | Clear the session's globals (never prompts). |
| `%matplotlib [inline\|agg]` | Accepted and a no-op beyond selecting `Agg` (figures are always rendered inline). |
| `!command` | Runs the command through the platform shell (`/bin/sh` or `cmd.exe`) with stdin closed and streams its output; a non-zero status is reported on stderr, not raised. This is arbitrary code like the rest of a cell. |
| `%%bash`, `%%sh` | Runs the cell body with `bash`/`sh` **found on `PATH`**; on Windows that may be Git Bash or WSL, and when none exists the cell fails saying so. |

Not supported (fail with an explicit message): all other magics and cell magics, `%load_ext`, `%%writefile`, `%%capture`, `%debug`, `%edit`, `x = %magic`, and any input prompt.

## Helpers

The kernel installs `tool`, `ToolError`, `read`, `write`, `sh`, `output`, `display`, `log`, `phase`, `runtime`, `subagent`, `wait`, `workpool`, `Abort`, `Subagent` and `WorkPool` as builtins (the last six are described in [Subagents, `wait` and `workpool`](eval.md#subagents-wait-and-workpool); `wait` shadows nothing in the language, but a global of the same name in your own code hides it).
`await tool.<name>(...)` returns an awaitable that can also be waited for with `.result()`; `read`, `write` and `sh` block until
the call answers (a stop request ends the wait). They are described, with the approval semantics of every call, in
[Eval: calling CodeMCP tools from a cell](eval.md#calling-codemcp-tools-from-a-cell). The kernel reaches the host through the
same private control channel: a request is a `tool_request` frame, the answer a `tool_reply` frame (both carry the kernel nonce
and the cell id; the reader thread delivers the answer to the waiting call). Whatever the cell prints stays output.

## Backend API

`createPythonBackend(deps)` in `src/workspace/eval/python/index.ts` implements `EvalBackend`. `probe()` reports `ready` with the version or `unavailable` with a path-free reason; `start(spec)` resolves the interpreter for the spec's directory and returns a `KernelHandle`, or rejects with a `ProtocolError` (`UnsupportedCapability`). `resolve(cwd)` exposes the chosen interpreter and its source (`configured`, `active-env`, `project`, `system`) for the UI.

An abandoned wait (a cancelled `await`, a `KeyboardInterrupt` while blocked, an abort) sends one `tool_request` frame of kind `cancel` with the id of the request, and the host ends that nested call. Work pools are cancelled when the cell ends: the runner runs the loop until their tasks are done before it reports `done`.
