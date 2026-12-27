<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/mewisme/codemcp/vscode/assets/branding/png/dark/codemcp-wordmark-dark-1024.png">
    <img src="https://raw.githubusercontent.com/mewisme/codemcp/vscode/assets/branding/png/light/codemcp-wordmark-light-1024.png" width="360" alt="CodeMCP for Visual Studio Code">
  </picture>
</h1>

<p align="center">
  <a href="https://marketplace.visualstudio.com/items?itemName=mewisme.codemcp"><img src="https://vsmarketplacebadges.dev/version-short/mewisme.codemcp.svg?style=flat-square&amp;label=VS%20Marketplace" alt="VS Marketplace version"></a>
  <a href="https://marketplace.visualstudio.com/items?itemName=mewisme.codemcp"><img src="https://vsmarketplacebadges.dev/installs-short/mewisme.codemcp.svg?style=flat-square&amp;label=VS%20Installs" alt="VS Marketplace installs"></a>
  <a href="https://open-vsx.org/extension/mewisme/codemcp"><img src="https://img.shields.io/open-vsx/v/mewisme/codemcp?style=flat-square&amp;label=Open%20VSX" alt="Open VSX version"></a>
  <a href="https://open-vsx.org/extension/mewisme/codemcp"><img src="https://img.shields.io/open-vsx/dt/mewisme/codemcp?style=flat-square&amp;label=OVSX%20Downloads" alt="Open VSX downloads"></a>
</p>

<p align="center">
  <strong>Language:</strong> English · <a href="https://github.com/mewisme/codemcp/blob/vscode/docs/vi/extensions/codemcp/README.md">Tiếng Việt</a> · <a href="https://github.com/mewisme/codemcp/blob/vscode/docs/README.md">Documentation</a>
</p>

Connect ChatGPT, Claude or any other AI client to the project you have open in VS Code. It can read and search your code, make
edits, run commands and tests, use Git and debug, all through your editor, and every change waits for your approval first.

![The CodeMCP Control Center overview next to the sidebar in VS Code](https://raw.githubusercontent.com/mewisme/codemcp/vscode/docs/images/control-center-overview-dark.png)

Works with **Microsoft Visual Studio Code** (1.82 or newer, Stable or Insiders), on your machine, WSL, SSH or a Dev Container.

## What you get

- **Your editor, not a copy:** the AI sees your open files and unsaved changes, and uses your language extensions, diagnostics and debugger.
- **You stay in control:** before a command runs or a file changes, you see the exact command or diff and approve or deny it.
- **Edit code safely:** multi-file refactors and renames apply all at once or not at all, and refuse if a file changed underneath.
- **Run, test and debug:** commands run in a visible terminal; the AI can also run tests and drive the debugger.
- **Git without surprises:** it can review changes and split your work into commits without touching what you staged, and never pushes.
- **Connect the way you like:** use it with ChatGPT, Claude or any MCP client, locally or through a Cloudflare or OpenAI tunnel with sign-in.
- **Browse and remember:** browser tools, project skills and a private memory the AI can use between sessions.
- **Bring your own MCP servers:** servers defined in `mcp.json` stay off until you trust them, then run under the same
  approvals as the built-in tools.
- **A token per app:** give each client its own permissions, connections and expiry.
- **Several folders in one window:** writes and commands name the folder they target, or act on something already tied to one.
- **Off until you turn it on:** no port, tunnel or login is opened by default, and nothing is installed separately.

## MCP tool modes

- **Code mode** (default): the client sees three tools. `search` finds capabilities, `execute` calls one
  (`{"action":"call","tool":"read_file","args":{"path":"a.ts"}}`) or runs code that calls several, and `approval_wait`
  waits for your decision on a prompt. This keeps tool definitions out of the model's context.
- **Direct mode:** every native tool is advertised individually, for clients that prefer that.

Set `codemcp.mcp.mode`, then reconnect your client. Permissions and approvals are the same in both. The tool names below are
the native ones in either mode.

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

## Run, test, debug and execute

- **Commands:** `run_command` and `process_start` run in a visible `CodeMCP:` terminal with the real exit code. Cancelling stops
  the whole process tree. Output is masked for secrets, and long output is pageable with `artifact_read`.
- **Tests:** `test_discover` finds npm, cargo, go and pytest entry points; `test_run` reads JUnit or TAP reports and reports only
  results the run actually produced.
- **Debugging:** launch a `launch.json` configuration, adopt a session you started, step, inspect scopes and variables, set
  breakpoints and evaluate expressions, all through the public Debug API.
- **Execute:** persistent Python and Bun (JS/TS) kernels. Code in a cell can call other CodeMCP tools through a bridge, and each
  nested call needs its own approval.
- **Embedded shell:** optional bash engine for the same behaviour on every platform; native shell stays the default.

## Browser, chat tasks, memory and skills

- **Browser:** open, navigate, click, type, snapshot and screenshot pages in Camoufox, CodeMCP's own browser installed
  from Runtimes & Assets. There is no other browser engine, and page content is marked as untrusted.
- **Chat tasks:** carry out conversations from ChatGPT Web from the **Chat Tasks** view. Opt-in managed agents are
  also available on the backends you turn on in **Agent backends** (ChatGPT Web, Gemini Web or a model API endpoint
  you configure); every backend is optional and off by default.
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

**ChatGPT setup:** [English guide](https://github.com/mewisme/codemcp/blob/vscode/docs/connections/chatgpt-setup.md) · [Hướng dẫn tiếng Việt](https://github.com/mewisme/codemcp/blob/vscode/docs/vi/connections/chatgpt-setup.md).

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
- **Approvals and Workspace Trust are policy, not an OS sandbox.** An approved command or `execute` cell runs with your full
  privileges. In an untrusted workspace the extension only reports status; virtual workspaces are not supported.

## Get started

Install CodeMCP from [VS Marketplace](https://marketplace.visualstudio.com/items?itemName=mewisme.codemcp) or [Open VSX](https://open-vsx.org/extension/mewisme/codemcp), then:

1. Open a folder and trust the workspace.
2. Open **CodeMCP** in the Activity Bar (Workspace, Chat Tasks, Accounts) and run **Activate Here**.
3. Open the **Control Center** and check **Overview**: the gateway should be `Ready`.
4. Under **Connections**, turn on **Local MCP HTTP** and choose **Copy connection**, or set up a tunnel, then paste it into
   your MCP client.

## Commands and settings

Open the Command Palette and type **CodeMCP**.

| Command | Use |
| --- | --- |
| Open Control Center | Overview, connections, permissions, runtimes, About |
| Activate Here / Deactivate | Make this window's workspace the active one, or release it |
| Local MCP HTTP: Enable | Start the loopback endpoint and copy the connection |
| Cloudflare: Start Quick Tunnel | Temporary public address |

| Setting | Purpose |
| --- | --- |
| `codemcp.mcp.mode` | `code` (default) or `direct` tool surface; clients reconnect to apply |
| `codemcp.localHttp.enabled` | Loopback HTTP endpoint (off by default) |
| `codemcp.approvals.timeoutSeconds` | How long an approval waits before it answers Deny, for clients that cannot use `approval_wait` (others get 10 minutes) |
| `codemcp.approvals.notifyWhenUnfocused` | System notification when a decision waits and the window is in the background |
| `codemcp.browser.privateMode`, `codemcp.browser.agentMode`, `codemcp.browser.allowPrivateNetwork` | How private Camoufox sessions and the agent backends' browsers start, and whether private sessions may reach private networks |
| `codemcp.eval.python.enabled`, `codemcp.eval.bun.enabled` | Enable the `execute` runtimes |
| `codemcp.assets.autoDownload` | Allow background download and updates of Bun, Camoufox and, when the machine has none, Python |
| `codemcp.ast.downloadGrammars` | Allow downloading structural-search grammars |
| `codemcp.language` | `auto`, `en` or `vi` |

Everything else is in the Control Center and the Settings editor under **CodeMCP**.

## Troubleshooting

- **Gateway reports `Busy`:** another gateway owns the state directory, often a leftover one from a Remote window. Close it or
  stop the stale process.
- **Status shows only "reporting":** the workspace is not trusted. Trust it, then run **Activate Here**.
- **Client says `NotActive` or `WorkspaceChanged`:** another window took over or the workspace changed. Activate the
  workspace you want and retry.
- **Cloudflare tunnel cannot connect:** check the published hostname route and OAuth mode. The embedded Named connector has no origin port; a restarted Quick Tunnel has a new
  address you must give the client again.
- **`execute` says a runtime is missing:** open Control Center → Runtimes and Assets to install Bun or Python, or choose a Python interpreter.
- Copy diagnostics from the Control Center About page when you report an issue. More cases: [Troubleshooting](https://github.com/mewisme/codemcp/blob/vscode/docs/troubleshooting.md).

## Requirements

- Visual Studio Code 1.82.0 or newer (Stable or Insiders).
- Platform packages: `win32-x64`, `linux-x64` and `darwin-arm64` (Apple silicon). For remote windows the package for the remote platform is installed on the
  remote host. Remote - WSL is tested.
- Optional: Python and Bun for `execute` (Bun, and Python when the machine has none, are downloaded into extension storage).
- Available in English and Vietnamese; the `codemcp.language` setting overrides the editor language.

## Learn more

- [Documentation](https://github.com/mewisme/codemcp/blob/vscode/docs/README.md) · [Tài liệu tiếng Việt](https://github.com/mewisme/codemcp/blob/vscode/docs/vi/index.md)
- [Quick start](https://github.com/mewisme/codemcp/blob/vscode/docs/getting-started/quick-start.md)
- [Tool catalogue and approvals](https://github.com/mewisme/codemcp/blob/vscode/docs/reference/tools.md)
- [Connections: local HTTP, OpenAI tunnel, Cloudflare, OAuth](https://github.com/mewisme/codemcp/blob/vscode/docs/connections/overview.md)
- [Telegram integration (private bot chat, opt-in)](https://github.com/mewisme/codemcp/blob/vscode/docs/integrations/telegram.md)
- [Permissions and operations](https://github.com/mewisme/codemcp/blob/vscode/docs/guides/permissions-and-operations.md)
- [Security model](https://github.com/mewisme/codemcp/blob/vscode/docs/concepts/security.md)
- [Configuration reference](https://github.com/mewisme/codemcp/blob/vscode/docs/reference/configuration.md)