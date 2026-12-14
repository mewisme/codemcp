# MCP surface

**Language:** English · [Tiếng Việt](../vi/connections/local-http.md).

The optional **local HTTP endpoint** serves MCP at `http://127.0.0.1:<port>/mcp` (Streamable HTTP, POST only). It is
**off by default**: while off there is no listening socket, no bearer token and no `mcp-endpoint.json`. Turn it on with the
machine-scoped setting `codemcp.localHttp.enabled` (or **CodeMCP: Turn On Local MCP HTTP**); the extension applies the
setting to the gateway whenever it attaches and whenever it changes, so several windows agree. The port is random unless
`CODEMCP_MCP_PORT` is set. Enabling binds loopback, creates a fresh random bearer token and writes the connection details
to `mcp-endpoint.json` in the state directory atomically (owner-only on Unix; the directory is per-user on Windows).
Disabling deletes that file, closes the listener (requests on connections that outlive it are refused with 503), revokes
the token and the sessions it authenticated; enabling again always issues a new token. If the port cannot be bound or the
file cannot be written nothing is left running and the status carries the reason. Toggling it never touches gateway IPC,
the OpenAI tunnel, the Cloudflare tunnels or the OAuth origin. A leftover `mcp-endpoint.json` from a crashed gateway is
deleted at start. For tests and CI the gateway honours `CODEMCP_LOCAL_HTTP=1` as its initial state; `localhttp.configure
{enabled}` and `localhttp.status` are the IPC methods, and `gateway.info` reports `localHttp`, `bindAddress` (null while
off) and `transports`.

## Protocol versions

| Era | Versions | Lifecycle |
| --- | --- | --- |
| Modern | `2026-07-28` | stateless; `server/discover`; `MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name` headers must mirror the body |
| Legacy | `2024-11-05` … `2025-11-25` | `initialize` → `notifications/initialized` → `Mcp-Session-Id`, bound to the caller |

Unsupported versions answer `-32022`; header/body mismatches answer `-32020`. Resource subscriptions
and completion are not advertised and answer method-not-found. Prompts (`prompts/list`, `prompts/get`) and help guides
(`codemcp://help/...`) are served in both eras ([Prompts and help](../reference/prompts.md)). The Tasks extension (`io.modelcontextprotocol/tasks`) is not a server
capability: a modern-era client that declares it gets a task handle from `agent_spawn` and `agent_send`; task methods without the
declaration fail with `-32021` ([agents.md](../guides/chat-tasks-and-managed-agents.md#tasks-mcp-extension-iomodelcontextprotocoltasks)).

## Local listener security (when enabled)

* Loopback only; `Host` and `Origin` must be loopback names on the listener port (DNS-rebinding defence, 403).
* `Authorization: Bearer <token>` is required (401 with `WWW-Authenticate`); the token is per gateway run.
* `Content-Type: application/json`, request bodies up to 1 MiB, `GET` answers 405.
* A second, optional ingress serves the same dispatcher behind OAuth 2.1 on its own loopback origin (`docs/connections/oauth.md`): per-grant principals, category scopes, `401`/`403` challenges with `resource_metadata`, no CORS. It shares nothing with the local bearer token. The Cloudflare tunnels serve their routers in memory with their own authentication (`docs/connections/cloudflare.md`); they do not use this listener.

## Tools and resources

| Name | Category | Purpose |
| --- | --- | --- |
| `workspace_info` | read | roots, trust, editor/remote facts, lease generation of the active workspace |
| `read_file` | read | text file under a workspace root; unsaved editor text preferred (`source: editorBuffer`) |
| `codemcp://workspace/info` | resource | same data as `workspace_info` |
| `codemcp://...` fixed resources and templates | resource | read-only workspace, Git, agent, process, change, artifact and help data, see [Resources](../reference/resources.md) |

`read_file` arguments: `path` (relative, forward slashes), `root` (multi-root index, default 0), `offset` or
`startLine`/`endLine` (not both), `maxBytes` (default 256 KiB, max 1 MiB) and `outline`. Every result carries `revision`
(`sha256:` of the exact text read, editor buffer or disk) and `lineCount`; a truncated read returns `nextOffset` or
`nextStartLine`. Line reads return whole lines within the budget. `outline` adds the language server's symbol tree, or
`outlineSource: unavailable` when no provider answers. Absolute paths, URIs, `..`, backslashes, encoded separators, control characters and
Windows device names are rejected; for `file:` roots the canonical target must stay inside the canonical root, so
symlinks and junctions cannot escape (`containment: canonical`; virtual file systems get `lexical` only).

## Workspace binding

Each call is bound at admission to the current window, workspace identity and generation. With no active workspace
the tool fails with `NotActive`; if the workspace changes while a call is in flight the call fails with
`WorkspaceChanged` and is never re-routed. Tool failures are `isError` results with `structuredContent.error`;
schema violations are JSON-RPC `-32602`.