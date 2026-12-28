# MCP modes: code and direct

**Language:** English · [Tiếng Việt](../vi/reference/mcp-modes.md).

CodeMCP presents its tools to MCP clients in one of two modes. A mode decides which tools a client sees and may name in
`tools/call`. It never changes what a caller is allowed to do.

| Mode | Public tools | Use it when |
| --- | --- | --- |
| `code` (default) | `search` and `execute` | you want less tool-list context: the client finds a tool when it needs it, and can batch calls in code |
| `direct` | every native tool, including [`execute`](eval.md) | the client prefers to invoke each tool by name |

The design follows the discovery plus code execution idea that Cloudflare described as Code Mode. It is CodeMCP's own
implementation, on CodeMCP's local Python and Bun runtimes and its own authorization. It is not Cloudflare Workers, and it has
no equivalent sandbox: **a code cell runs with the rights of the user who runs the editor** (see [Execute](eval.md#trust-this-is-arbitrary-code-execution)).

## Choosing the mode

- The setting `codemcp.mcp.mode` (`code` or `direct`, machine scope) is what you change, in Settings or in the Control Center. A
  window pushes a value you set explicitly to the gateway when it attaches, and pushes every later change. A window that only
  has the default changes nothing.
- The gateway keeps the effective mode in the file `mcp-mode` in its state directory, so every window and a restart agree. A
  fresh install is `code`.
- `CODEMCP_MCP_MODE=code|direct` forces the mode a gateway starts in. It is meant for CI and tests.

The Control Center (Settings and Connections) shows the effective mode, the number of native and publicly exposed tools, and
whether clients still have to reconnect.

## Switching

- New MCP sessions and stateless requests use the new mode immediately.
- An existing legacy MCP session (one that used `initialize`) keeps the mode it started with until it reconnects, so its tool
  list, its instructions and its calls stay consistent.
- Clients must reconnect to refresh the instructions and the tool list they cached. The server does not send a list-changed
  notification.
- The gateway remembers which tool list each client fetched last. The Control Center (Overview, Settings, Connections,
  What's New) names a client that has not fetched the current one, until it lists the tools again or you choose
  **Mark as done**. A remote connector that was already in use before an update is named too; local clients are named only
  once they have listed tools. ChatGPT keeps the list it fetched: refresh the connector there, then enable and save any new
  actions, which CodeMCP cannot see.
- Nothing that is running is cancelled. Plan mode, permission mode, scopes, approvals and the limits of subagents are not
  affected.

## `search`

Read-only discovery over the native tool catalogue. It runs nothing and grants nothing: it lists only tools the caller's
credential and role may discover.

| Argument | Meaning |
| --- | --- |
| `query` | Required, 1 to 256 characters: what you want to do, or an exact tool name |
| `limit` | 1 to 20, default 5 |
| `category` | Only `read`, `write`, `execute`, `network` or `control` tools |
| `detail` | `summary` (default) or `schema`, which adds each result's input schema |

The text answer has one line per match (`name({required, optional?}) [category] summary`) and says how to invoke it.
`structuredContent` is `{results, total}`; each result has `name`, `title`, `category`, `summary` and `signature`, plus
`inputSchema` with `detail: "schema"`. A `query` that is exactly a tool name returns that one tool with its `description` and
`inputSchema`. `total` counts all matches, not only those returned. The schemas of one ranked answer share 64 KiB: a result beyond
that comes without `inputSchema`, the text says how many, and a search for the exact name returns it.

```json
{ "query": "find text in files", "limit": 3 }
```

## `execute`

| `action` | Arguments | What happens |
| --- | --- | --- |
| `run` (default) | the [cell arguments](eval.md#execute-arguments): `language`, `code`, ... | a cell of Python, JavaScript or TypeScript runs in a retained kernel |
| `call` | `tool`, `args` (an object, default `{}`) | that one tool is called; no runtime is started |

`call` is exactly a call of the named tool: its own input schema validates `args`, its own category decides scopes, permission
mode and approval, and the prompt names it. `search` and `execute` cannot be targets. A credential with only the `read` scope can
use `call` for read tools; it cannot run code or call tools of other categories. Plan mode applies to the target tool: reading
works, writes and code cells are refused.

```json
{ "action": "call", "tool": "read_file", "args": { "path": "README.md" } }
```

The runtime controls are ordinary tools, reached through `call` in code mode:

```json
{ "action": "call", "tool": "execute_status", "args": {} }
{ "action": "call", "tool": "execute_interrupt", "args": { "sessionId": "default", "language": "py" } }
```

The same applies to `execute_sessions` and `execute_reset`. See [Execute](eval.md#tools) for their arguments.

So does `wait`, which among others [waits for an approval](../guides/permissions-and-operations.md#waiting-for-an-approval). A
`pending_approval` answer carries the exact call to make in `next`, worded for the mode of the request:

```json
{ "action": "call", "tool": "wait", "args": { "action": "approval", "approvalId": "ask-..." } }
```

### Errors

- A request that is not well formed (`tool` or `args` with `run`, extra arguments with `call`, a missing `tool`, an unknown tool,
  arguments the target's schema rejects) is a JSON-RPC invalid-parameters error.
- In code mode, naming a native tool directly in `tools/call` is an unknown-tool error that asks you to use `execute` (reconnect
  if your tool list is old).
- A refused or failed call is a tool result with `isError`: `Forbidden`, `ApprovalDenied`, plan mode, `NotActive` and so on,
  the same as in direct mode.

### Running code

Inside a cell, `tool.<name>(...)` calls native tools, and `read`, `write` and `sh` wrap `read_file`, `write_file` and
`run_command`. Each nested call is decided and approved on its own; approving the cell approves nothing it calls. See
[Calling CodeMCP tools from a cell](eval.md#calling-codemcp-tools-from-a-cell).

Python:

```json
{ "language": "py", "code": "hits = await tool.search_text(query=\"TODO\", glob=\"src/**/*.ts\", maxResults=50)\nprint(hits.text)" }
```

```python
status = await tool.git_status()
print(status.text)
print(len(read("package.json")))
```

JavaScript:

```js
const hits = await tool.search_text({ query: "TODO", glob: "src/**/*.ts", maxResults: 50 });
console.log(hits.text);
```

TypeScript:

```ts
const paths: string[] = ["package.json", "README.md"];
const sizes = await Promise.all(paths.map(async (p) => ({ path: p, length: (await read(p)).length })));
console.log(sizes);
```

## Subagents and problem prompts

The [subagent tools](tools.md#subagent-tools) are ordinary native tools: in code mode they are found with `search` and called with
`execute {"action":"call",...}`. The copied [problem prompt](../guides/editor-ui.md#problem-prompts) names `problem_trace` and `get_diagnostics` as direct calls in
direct mode and as `execute` calls in code mode; when the window does not know the mode, it describes both.

## Migrating from `eval`

- The runtime tool `eval` is now `execute`, and `eval_sessions`, `eval_status`, `eval_interrupt` and `eval_reset` are
  `execute_sessions`, `execute_status`, `execute_interrupt` and `execute_reset`. There is no alias: a call to an old name fails.
- The resources follow the tool: `codemcp://eval/kernels` is now `codemcp://execute/kernels`, and the guides `codemcp://help/eval/...` are
  `codemcp://help/execute/...`. The old addresses fail like any unknown one.
- The settings `codemcp.eval.*` are unchanged.
- Stored agent tool policies that name an `eval` tool still apply to the matching `execute` tool.
- Code mode is the default. If your client depends on seeing every tool, set `codemcp.mcp.mode` to `direct` and reconnect it.
