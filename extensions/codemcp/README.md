# CodeMCP for Visual Studio Code

Let ChatGPT, Claude and any other MCP client work in the workspace you have open in VS Code. The client reads, searches, edits,
runs, tests and debugs through the editor's own APIs, and anything that changes state asks for your approval in the editor first.

![The CodeMCP Control Center overview next to the sidebar views in VS Code](https://raw.githubusercontent.com/mewisme/codemcp/vscode/docs/images/control-center-overview-dark.png)

CodeMCP is one extension (`mewisme.codemcp`). It runs where your project lives (local, WSL, SSH or Dev Container) and manages a
Rust gateway next to it. It supports **Microsoft Visual Studio Code only** (1.147 or newer, Stable or Insiders); Cursor, Windsurf,
VSCodium and other VS Code derivatives are not supported.

## Highlights

- **Editor-native:** tools use your open buffers, language servers, diagnostics and debugger, not a parallel copy of the project.
- **You approve what changes state:** the prompt shows the exact command, diff or arguments before anything runs.
- **Nothing exposed by default:** no port, tunnel or login until you turn one on.
- **One active workspace:** every call is bound to the window and workspace that were active when it was admitted.
- **No toolchain to install:** the gateway and native module ship inside the platform package.

## How it works

```text
MCP client → (local HTTP | tunnel | OAuth) → managed Rust gateway
  → approval, rate limit, audit → CodeMCP extension in the window that holds the workspace
  → editor APIs and a native module
```

- The gateway decides policy: approvals, session grants, per-call review and rate limits. The extension only shows prompts and
  executes approved calls.
- Calls are bound to one window, workspace and activation. If you switch workspaces mid-call, the call fails with
  `WorkspaceChanged` and is never re-routed. A write whose outcome is unknown blocks the workspace and is never re-run.
- Only one gateway runs per state directory.

## Code tools

| Area | What the client can do |
| --- | --- |
| Read and search | `read_file` (unsaved text first, line ranges, paging, outlines), `list_files`, `search_text` (literal or regex), `workspace_info`, `project_context` |
| Language intelligence | Diagnostics, symbol search, go to definition, references, implementations, hover and code actions from your installed language extensions |
| Structural search | `ast_search` with `$A` / `$$A` metavariables over 57 languages (18 built in, 39 downloaded on demand, pinned and checksum-verified) |
| Refactoring | `lsp_rename` and `ast_rewrite` return a preview with diffs; `edit_apply` applies it as one all-or-nothing change and refuses if any file changed since |
| Editing | `edit_file`, `edit_lines` (hash-anchored: one stale anchor refuses the edit), `write_file`, `delete_path` (to the trash), `rename_path`. Undo, formatting and unsaved buffers behave normally |
| Changes | `changes_list` shows what CodeMCP applied for this client, verified by reading it back from the editor. No source text is stored |

## Git

- `git_status`, `git_diff`, `git_log`, `git_show` and `git_hunks` run with fixed read-only options (no pager, no external diff).
- **Merge conflicts:** list every region with its three texts and preview a resolution of a single region.
- **Commit planning:** `git_draft` classifies uncommitted hunks as yours, the client's, mixed or unattributed. `git_commit_plan`
  validates messages and grouping; `git_commit_apply` builds each commit in an alternate index, so your staged changes are never
  touched. It runs your hooks and never pushes, amends or resets.

## Run, test, debug and eval

- **Commands:** `run_command` and `process_start` run in a visible `CodeMCP:` terminal with the real exit code. Cancelling stops
  the whole process tree. Output is masked for secrets, and long output is pageable with `artifact_read`.
- **Tests:** `test_discover` finds npm, cargo, go and pytest entry points; `test_run` reads JUnit or TAP reports and reports only
  results the run actually produced.
- **Debugging:** launch a `launch.json` configuration, adopt a session you started, step, inspect scopes and variables, set
  breakpoints and evaluate expressions, all through the public Debug API.
- **Eval:** persistent Python and Bun (JS/TS) kernels. Code in a cell can call other CodeMCP tools through a bridge, and each
  nested call needs its own approval.
- **Embedded shell:** optional bash engine for the same behaviour on every platform; native shell stays the default.

## Browser, chat tasks, memory and skills

- **Browser:** open, navigate, click, type, snapshot and screenshot pages in VS Code's Integrated Browser, or in an installed
  Chromium browser you opt in to. There is no silent fallback between them, and page content is marked as untrusted.
- **Chat tasks:** carry out conversations from ChatGPT Web or Claude Chat from the **Chat Tasks** view. An opt-in managed ChatGPT
  Web agent is also available.
- **Memory:** private per-workspace memory (SQLite full-text search) with provenance. Anything an MCP client writes is marked as
  an unverified claim.
- **Skills and project context:** read-only skills and attributed, budgeted, secret-masked project guidance.
- **Operations view:** running calls, processes, tests, debug and browser sessions, with stop and release-blocker reporting.

## Approvals and permission modes

Reads never ask. Effectful tools follow the workspace's permission mode:

| Mode | Read | Write | Execute | Network | Control |
| --- | --- | --- | --- | --- | --- |
| Read Only | allow | deny | deny | deny | deny |
| Ask for Approval (default) | allow | ask | ask | ask | ask |
| Auto Execute | allow | ask | auto | ask | ask |
| Trusted Workspace | allow | auto | auto | ask | ask |
| Full Control | allow | auto | auto | auto | auto |

Approval and OAuth consent are full pages in the editor, never toasts. They show the exact subject, with read-only previews of
changed files. Closing the page, expiry, a lost connection or an unopenable page all answer **Deny**. Sign-in, scopes, Workspace
Trust, argument validation, rate limits and the audit trail apply in every mode.

## Connect a client

| Transport | Notes |
| --- | --- |
| Local HTTP | Streamable HTTP at `http://127.0.0.1:<port>/mcp` with a per-run bearer token. Off by default |
| OpenAI Secure MCP Tunnel | For ChatGPT |
| Cloudflare Quick and Named Tunnels | Embedded connector: no `cloudflared` process and no origin port |
| OAuth 2.1 | For hosted clients such as ChatGPT and Claude. Consent in the editor, scoped grants, revocation |

Each client is its own principal: its tasks, browser sessions and memories are invisible to other clients.

## Security

- Policy lives in the Rust gateway; the extension only shows prompts and runs approved calls. Approval fails closed.
- Credential files (`.env*`, `.npmrc`, keys, `.git/config`) are never returned by read or search.
- Secrets are kept in SecretStorage, never in settings, logs or command lines. The call history masks credentials before anything is stored, is private to you and is never uploaded.
- **Approvals and Workspace Trust are policy, not an OS sandbox.** An approved command or `eval` cell runs with your full
  privileges. In an untrusted workspace the extension only reports status; virtual workspaces are not supported.

## Get started

1. Open a folder and trust the workspace.
2. Open **CodeMCP** in the Activity Bar (Workspace, Chat Tasks, Providers) and run **Activate Here**.
3. Open the **Control Center** and check **Overview**: the gateway should be `Ready`.
4. Under **Connections**, turn on **Local MCP HTTP** and choose **Copy connection…**, or set up a tunnel, then paste it into
   your MCP client.

## Commands and settings

Open the Command Palette and type **CodeMCP**.

| Command | Use |
| --- | --- |
| Open Control Center | Overview, connections, permissions, runtimes, About |
| Activate Here / Deactivate | Make this window's workspace the active one, or release it |
| Local MCP HTTP: Enable | Start the loopback endpoint and copy the connection |
| Cloudflare: Start Quick Tunnel | Temporary public address (development only) |

| Setting | Purpose |
| --- | --- |
| `codemcp.localHttp.enabled` | Loopback HTTP endpoint (off by default) |
| `codemcp.approvals.timeoutSeconds` | How long an approval waits before it answers Deny |
| `codemcp.browser.backend` | Integrated Browser or an installed browser |
| `codemcp.eval.python.enabled`, `codemcp.eval.bun.enabled` | Enable the eval runtimes |
| `codemcp.assets.autoDownload` | Allow background download of Bun |
| `codemcp.ast.downloadGrammars` | Allow downloading structural-search grammars |
| `codemcp.language` | `auto`, `en` or `vi` |

Everything else is in the Control Center and the Settings editor under **CodeMCP**.

## Troubleshooting

- **Gateway reports `Busy`:** another gateway owns the state directory, often a leftover one from a Remote window. Close it or
  stop the stale process.
- **Status shows only "reporting":** the workspace is not trusted. Trust it, then run **Activate Here**.
- **Client says `NotActive` or `WorkspaceChanged`:** another window took over or the workspace changed. Activate the
  workspace you want and retry.
- **Tunnel returns 502:** the tunnel must forward to the OAuth origin port, not the MCP port; a restarted Quick Tunnel has a new
  address you must give the client again.
- **`eval` says a runtime is missing:** open Control Center → Runtimes and Assets to install Bun or choose a Python interpreter.
- Copy diagnostics from the Control Center About page when you report an issue. More cases: [Troubleshooting](https://github.com/mewisme/codemcp/blob/vscode/docs/troubleshooting.md).

## Requirements

- Visual Studio Code 1.147.0 or newer (Stable or Insiders).
- Platform packages: `win32-x64`, `linux-x64` and `darwin-arm64` (Apple silicon). For remote windows the package for the remote platform is installed on the
  remote host. Remote - WSL is tested.
- Optional: Python and Bun for `eval` (Bun is downloaded on demand into extension storage).
- Available in English and Vietnamese; the `codemcp.language` setting overrides the editor language.

## Learn more

- [Quick start](https://github.com/mewisme/codemcp/blob/vscode/docs/getting-started/quick-start.md)
- [Tool catalogue and approvals](https://github.com/mewisme/codemcp/blob/vscode/docs/reference/tools.md)
- [Connections: local HTTP, OpenAI tunnel, Cloudflare, OAuth](https://github.com/mewisme/codemcp/blob/vscode/docs/connections/overview.md)
- [Permissions and operations](https://github.com/mewisme/codemcp/blob/vscode/docs/guides/permissions-and-operations.md)
- [Security model](https://github.com/mewisme/codemcp/blob/vscode/docs/concepts/security.md)
- [Configuration reference](https://github.com/mewisme/codemcp/blob/vscode/docs/reference/configuration.md)
