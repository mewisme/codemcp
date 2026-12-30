<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/branding/svg/dark/codemcp-wordmark-dark.svg">
    <img src="assets/branding/svg/light/codemcp-wordmark-light.svg" width="360" alt="CodeMCP for Visual Studio Code">
  </picture>
</h1>

<p align="center">
  <a href="https://marketplace.visualstudio.com/items?itemName=mewisme.codemcp"><img src="https://vsmarketplacebadges.dev/version-short/mewisme.codemcp.svg?style=flat-square&amp;label=VS%20Marketplace" alt="VS Marketplace version"></a>
  <a href="https://marketplace.visualstudio.com/items?itemName=mewisme.codemcp"><img src="https://vsmarketplacebadges.dev/installs-short/mewisme.codemcp.svg?style=flat-square&amp;label=VS%20Installs" alt="VS Marketplace installs"></a>
  <a href="https://open-vsx.org/extension/mewisme/codemcp"><img src="https://img.shields.io/open-vsx/v/mewisme/codemcp?style=flat-square&amp;label=Open%20VSX" alt="Open VSX version"></a>
  <a href="https://open-vsx.org/extension/mewisme/codemcp"><img src="https://img.shields.io/open-vsx/dt/mewisme/codemcp?style=flat-square&amp;label=OVSX%20Downloads" alt="Open VSX downloads"></a>
</p>

<p align="center">
  <strong>Language:</strong> English · <a href="docs/vi/README.md">Tiếng Việt</a> · <a href="docs/README.md">Documentation</a>
</p>

Connect ChatGPT, Claude or any other AI client to the project you have open in VS Code. It can read and search your code, make
edits, run commands and tests, use Git and debug, all through your editor, and every change waits for your approval first.

<p align="center">
  <a href="https://youtu.be/71zWcGyt2Cw"><img src="docs/images/codemcp-once-cover.jpg" alt="Watch the 75-second CodeMCP film: a customer was charged twice, and your AI chat fixes it" width="49%"></a>
  <a href="https://youtu.be/dvyUQpAX8Hc"><img src="docs/images/codemcp-getting-started-cover.jpg" alt="Watch the CodeMCP Getting Started tutorial" width="49%"></a>
</p>
<p align="center">
  <a href="https://youtu.be/71zWcGyt2Cw">The 75-second film</a> · <a href="https://youtu.be/dvyUQpAX8Hc">Getting Started tutorial</a> (8:40), from a fresh install to a working, tested feature
</p>

Works with **Microsoft Visual Studio Code** (Stable), on your machine, WSL, SSH or a Dev Container.

> [!IMPORTANT]
> Approvals and Workspace Trust are policy, not an OS sandbox: an approved command runs with your full privileges. Read
> the [security model](docs/concepts/security.md) before exposing the workspace to any network.

## Features

| Area | What it provides | Details |
| --- | --- | --- |
| MCP tool modes | Code mode (default): clients see only `search` and `execute`: they find native tools, call them or run Python/JavaScript/TypeScript. Direct mode lists every tool. A Cloudflare-inspired discovery and code execution model on CodeMCP's own local runtimes and authorization; not Cloudflare Workers, and code is not sandboxed | [MCP modes](docs/reference/mcp-modes.md) |
| Editor-native tools | Read (unsaved buffers preferred), search, diagnostics, symbols, definitions and references, structural AST search, verified multi-file edits, Git status, hunks and atomic commits, debug and test tools, `run_command` in a visible terminal | [Tools](docs/reference/tools.md) |
| One active workspace | One workspace per machine is active at a time. Every call is bound to window, workspace and activation generation; stale calls fail and are never re-routed | [Coordination](docs/concepts/coordination.md) |
| Approvals and permission modes | Writes, commands, network and control actions ask in the editor by default. Five modes (Read Only, Ask for Approval, Auto Execute, Trusted Workspace, Full Control) decide whether a category asks, runs or is refused | [Permissions and operations](docs/guides/permissions-and-operations.md) |
| Transports | Loopback HTTP (off by default), OpenAI Secure MCP Tunnel, Cloudflare Named and Quick Tunnels through an embedded connector | [Connections](docs/connections/overview.md) |
| OAuth for hosted clients | OAuth 2.1 with consent in the editor, scoped grants and revocation | [OAuth](docs/connections/oauth.md) |
| Telegram (opt-in) | A private 1:1 bot chat that works as a control center: notifications, monitoring, approving or denying tool calls and stopping work, each opt-in per account, paired with one code that you approve in VS Code | [Telegram](docs/integrations/telegram.md) |
| Browser tools | Camoufox, CodeMCP's own privacy-hardened Firefox, installed from Runtimes & Assets; no other browser engine exists | [Browser](docs/guides/browser.md) |
| Subagent (opt-in) | A client hands one bounded task to a model API you configured. Each run has its own scopes, tool and path limits and budget, and every effectful call it makes is approved like any other | [Subagent](docs/guides/subagent.md) |
| Skills, context and memory | Read-only skills and project context, plus SQLite/FTS5 memory in private extension storage | [Memory and skills](docs/guides/memory-and-skills.md) |
| Operations view | Running calls, processes, tests, debug and browser sessions, with stop and release-blocker reporting | [Permissions and operations](docs/guides/permissions-and-operations.md) |

Persistent Python and Bun kernels behind `execute` are described in [Execute](docs/reference/eval.md). Not provided: OS automation and web search.

## Requirements

| | |
| --- | --- |
| Editor | Visual Studio Code **1.82.0 or newer** (Stable) |
| Platform packages | `win32-x64`, `linux-x64`, `linux-arm64`, `darwin-arm64` (Apple silicon) and `darwin-x64` (Intel). Other targets are not built |
| Remote hosts | The package for the remote platform is installed on the remote host. Remote - WSL is tested; SSH and Dev Containers use the same mechanism but are not tested ([compatibility](docs/development/compatibility.md)) |
| Building from source | Node 22+, pnpm, Rust 1.101.0 and CMake ([building and testing](docs/development/building-and-testing.md)) |

## Quick start

1. Install the published extension from [VS Marketplace](https://marketplace.visualstudio.com/items?itemName=mewisme.codemcp) or [Open VSX](https://open-vsx.org/extension/mewisme/codemcp). Alternatively, build a VSIX:
   Run `pnpm install --frozen-lockfile && pnpm build && pnpm package`, then install the resulting VSIX:

   ```sh
   code --install-extension dist-vsix/codemcp-<version>-<platform>.vsix
   ```

   Reload the window. The extension includes the gateway and native module; no separate install is needed.
2. Open a folder and **trust the workspace**. In an untrusted workspace the extension only reports status.
3. Open **CodeMCP** in the Activity Bar and run **Activate Here**.
4. Open the **Control Center** and check **Overview**: the gateway should be `Ready` and the mode `Ask for Approval`.
5. Turn on **Control Center → Connections → Local MCP → Local MCP HTTP**, choose **Copy connection** and paste it into
   your MCP client. It is Streamable HTTP at `http://127.0.0.1:<port>/mcp` with a per-run bearer token.

Nothing listens and nothing is exposed until you turn a transport on. Step-by-step: [Quick start](docs/getting-started/quick-start.md).

## How it works

```mermaid
flowchart LR
  C1[Local MCP client] --> G
  C2[OpenAI, Cloudflare and OAuth clients] -->|tunnel| G
  subgraph Host["Host where the project lives: local, WSL, SSH, container"]
    E["CodeMCP extension<br/>UI side + workspace side"]
    G["Rust gateway<br/>MCP, policy, tunnels, browser, subagents"]
    N["Native module<br/>edit, AST, Git, memory"]
    E <-->|IPC| G
    E --- N
  end
  G -->|automation pipe| B[Camoufox]
  G -->|HTTPS| M[Model APIs you configured]
```

Every call passes through the gateway (rate limit, binding to the current workspace lease, review, permission mode,
approval, audit) before the extension executes it. Policy lives only in Rust; the TypeScript side shows prompts and
executes approved calls. See [Architecture](docs/concepts/architecture.md).

## Documentation

The documentation index is [English](docs/README.md) · [Tiếng Việt](docs/vi/index.md).

| I want to… | Read |
| --- | --- |
| Install and connect a client | [Quick start](docs/getting-started/quick-start.md), [Connections](docs/connections/overview.md) |
| Connect ChatGPT (OpenAI Tunnel or Cloudflare Named + OAuth) | [Step-by-step (English)](docs/connections/chatgpt-setup.md) · [Hướng dẫn tiếng Việt](docs/vi/connections/chatgpt-setup.md) |
| Use the editor UI | [Editor UI](docs/guides/editor-ui.md) |
| Understand approvals and permission modes | [Permissions and operations](docs/guides/permissions-and-operations.md), [Tools](docs/reference/tools.md) |
| Configure CodeMCP | [Configuration](docs/reference/configuration.md), [Storage](docs/reference/storage.md) |
| Understand the design and risks | [Architecture](docs/concepts/architecture.md), [Security](docs/concepts/security.md) |
| Fix a problem | [Troubleshooting](docs/troubleshooting.md) |
| Build, test and release | [Building and testing](docs/development/building-and-testing.md), [Releasing](docs/development/releasing.md) |

## Known limitations

- Subagent runs are kept in memory: a gateway restart forgets them and their results ([Subagent](docs/guides/subagent.md)).
- The gateway and the single active workspace are per host machine: a local window and a WSL window each have their own.
- Packages are unsigned. macOS and Linux arm64 are tested only on CI runners; Remote - SSH and Dev Containers were not tested.
- The OpenAI tunnel was verified against a local control-plane double, and a Named Tunnel against a mock Cloudflare Edge
  ([compatibility](docs/development/compatibility.md)).

## Contributing, security and license

- Contributing: [CONTRIBUTING.md](CONTRIBUTING.md). Work happens on the default branch. Conduct: [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md). Security reports: [SECURITY.md](SECURITY.md). Help: [SUPPORT.md](SUPPORT.md).
- Security: report suspected vulnerabilities privately, not in a public issue ([SECURITY.md](SECURITY.md)).
- License: [MIT](LICENSE). Third-party and upstream notices: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
- Changes: [CHANGELOG.md](CHANGELOG.md).