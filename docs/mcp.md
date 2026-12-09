# MCP surface

The gateway serves MCP at `http://127.0.0.1:<port>/mcp` (Streamable HTTP, POST only). The port is random unless
`CODEMCP_MCP_PORT` is set. Connection details are written to `mcp-endpoint.json` in the state directory (owner-only on
Unix; the directory is per-user on Windows) and removed on shutdown.

## Protocol versions

| Era | Versions | Lifecycle |
| --- | --- | --- |
| Modern | `2026-07-28` | stateless; `server/discover`; `MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name` headers must mirror the body |
| Legacy | `2024-11-05` … `2025-11-25` | `initialize` → `notifications/initialized` → `Mcp-Session-Id`, bound to the caller |

Unsupported versions answer `-32022`; header/body mismatches answer `-32020`. Tasks, prompts, resource subscriptions
and completion are not advertised and answer method-not-found.

## Local listener security

* Loopback only; `Host` and `Origin` must be loopback names on the listener port (DNS-rebinding defence, 403).
* `Authorization: Bearer <token>` is required (401 with `WWW-Authenticate`); the token is per gateway run.
* `Content-Type: application/json`, request bodies up to 1 MiB, `GET` answers 405.
* A second, optional ingress serves the same dispatcher behind OAuth 2.1 on its own loopback origin (`docs/oauth.md`): per-grant principals, category scopes, `401`/`403` challenges with `resource_metadata`, no CORS. It shares nothing with the local bearer token.

## Tools and resources

| Name | Category | Purpose |
| --- | --- | --- |
| `workspace_info` | read | roots, trust, editor/remote facts, lease generation of the active workspace |
| `read_file` | read | text file under a workspace root; unsaved editor text preferred (`source: editorBuffer`) |
| `codemcp://workspace/info` | resource | same data as `workspace_info` |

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
