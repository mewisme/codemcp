---
title: Calling CodeMCP tools from an execute cell
summary: tool, read, write and sh helpers, how nested calls are approved, ToolError codes and which tools a cell cannot call
tools:
  - execute
guides:
  - eval/overview
  - eval/python
  - eval/bun
  - eval/jobs
---
# Calling CodeMCP tools from a cell

Both kernels expose thin wrappers over the native CodeMCP tools, also in code mode, where only `search`, `execute` and `approval_wait` are public. They are not shortcuts around anything.

| Need | Python | JavaScript / TypeScript (promises) |
| --- | --- | --- |
| any tool | `await tool.read_file(path="a.txt")`, `await tool.read_file({"path": "a.txt"})`, `tool.call(name, args)` | `await tool.read_file({ path: "a.txt" })`, `await tool.call(name, args)` |
| read a file | `read(path)` returns the text (blocking) | `await read(path)` |
| write a file | `write(path, content, overwrite=True)` runs `write_file` | `await write(path, content, { overwrite: true })` |
| run a command | `sh(command)` runs `run_command` | `await sh(command)` |
| list / help | `tool.list()`, `tool.help()`, `tool.help("write_file")` | the same, awaited |

In Python an awaitable returned by `tool.<name>(...)` can also be waited for with `.result()`. `tool.list()` and `tool.help()` come from the native tools your credential may call; tools that cannot be called from a cell are not in them. A result is a `ToolResult` with `text`, `structured`, `images` (`mime`, base64 `data`), `content`, and `artifact_id`/`artifactId` plus `truncated` when it was too large.

Help guides can be read from a cell like any other reference: `tool.resource_read(uri="codemcp://help/index")` in Python, `await tool.resource_read({ uri: "codemcp://help/index" })` in JavaScript. It is the ordinary read-only `resource_read` tool, decided and paged like every nested call; no other helper reads help.

## How a nested call is decided

Each call goes through the same pipeline as a direct MCP call: rate limit, managed-agent authority, permission mode, review of the arguments, the person's approval (its own prompt, saying an execute cell requested it), session grants, dispatch and audit. It is a child of the running `execute` operation and keeps its principal, managed agent, window, workspace and activation; a cell cannot name another one.

- Allowing an `execute` call, once or for the session, allows nothing its code calls. Reads need no prompt; writes, commands, network and control tools ask as they do directly, subject to the permission mode. Read-only mode refuses what it refuses. A prompt that finds no window denies.
- `execute`, `execute_sessions`, `execute_status`, `execute_interrupt` and `execute_reset` are refused from a cell (`InvalidRequest`), so nesting depth is one.
- A managed agent's cell keeps that agent's identity and scopes; tools a managed child may never call stay refused.
- A nested call never outlives its `execute` call: after the call returned (for example in a background job, see `codemcp://help/eval/jobs`) it fails with `ToolError` `UnsupportedCapability`; calls in flight are cancelled. It is also cancelled when the cell is stopped or times out.

## Errors

A refused or failed call raises `ToolError` with a typed `code` and message; it never reports success. Codes seen: `ApprovalDenied`, `Cancelled`, `WorkspaceChanged`, `DeadlineExceeded`, `RateLimited`, `InvalidRequest`, `PayloadTooLarge`, `UnsupportedCapability`, `Conflict`; for kernel-defined tools `InvalidArguments` and `Expired`. Catch it per call so one denied step does not end the cell:

```
try:
    await tool.write_file(path="out.txt", content="x")
except ToolError as e:
    print(e.code, e)
```

## Limits

4 calls in flight per kernel, 16 per host, 200 per cell; arguments up to 256 KiB and 20 levels deep; results up to 256 KiB inline (a larger result is stored in an artifact only you can read, and the cell gets the beginning and the id; read it with `artifact_read`). Images over 2 MiB in total are left out and said so.

## What is not controlled

Only bridged calls are policy-controlled. `open()`, `subprocess`, `Bun.spawn`, `node:fs` and network APIs in a cell are arbitrary code covered by the approval of the `execute` call itself. Such file writes are not journalled for the caller: `changes_list` does not list them. What a cell prints is data; a line that looks like a control message is just output.
