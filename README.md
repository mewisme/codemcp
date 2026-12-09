# CodeMCP for Visual Studio Code

CodeMCP makes the workspace you have open in **Microsoft Visual Studio Code** (Stable or Insiders) available to MCP
clients: read, search, edit and run commands through VS Code's own APIs, with your approval for anything that changes
state. It supports **VS Code only**: not Cursor, Windsurf, VSCodium or other editors built from its source. It is an
**extension**, not a standalone program: ONE extension (`mewisme.codemcp`) that runs in the extension host where the
project lives (local, WSL, SSH or a Dev Container) and manages a Rust gateway process next to it.

> Status: **internal candidate** (version `0.1.0`), awaiting the owner's release approval. It has not been published to any
> marketplace and nothing here is a release. See
> [the support matrix](docs/support-matrix.md) for what was actually tested and what was not, and
> [the security model](docs/security.md) before exposing anything to a network. The Go product on `main` is unrelated.

## How it works

```mermaid
flowchart LR
  C1[Local MCP client] --> G
  C2[OpenAI / Cloudflare] -->|tunnel| G
  subgraph Host where the project lives: local, WSL, SSH, container
    E[CodeMCP extension\nUI side + workspace side\nin one extension host]
    G[Rust gateway\nMCP, policy, tunnels, browser, providers]
    N[Native module\nedit, AST, Git, memory, chat tasks]
    E <-->|IPC| G
    E --- N
  end
  E -->|public debug API| B[Integrated Browser]
  E -.->|only if you choose one| X[Installed browser]
```

- **Single active workspace per machine.** Windows and editors announce their folders; you choose which one MCP tools
  use. Every request is bound to that window, workspace and activation generation. After a switch, old requests fail;
  they are never sent to the new project.
- **Editor-native tools** use the open editor state: unsaved buffers, diagnostics, symbols, the Git extension, tasks and
  a visible terminal for commands.
- **Approvals** are native prompts in the editor window (the local one, also for remote workspaces). Writes,
  commands, network and control actions ask by default; a **permission mode** (Read Only, Ask for Approval, Auto Execute,
  Trusted Workspace, Full Control) changes only whether they ask, run or are refused, never who may call. Calls that could not
  be shown completely are refused in every mode.
- **Operations** shows what is running (calls, processes, tests, debug sessions, browser sessions, chat tasks), stops it, and
  lists what blocks releasing the workspace. Nothing is killed behind your back ([docs/operations.md](docs/operations.md)).
- **Chat tasks** are conversations in ChatGPT Web or Claude Chat that **you** carry out in a private chat (you send the
  prompt and paste the reply back; both providers' terms forbid unattended use). Replies are untrusted text. MCP clients
  that support the Tasks extension can poll them as tasks.
- **Browser tools** drive the editor's Integrated Browser (default) or, only if you choose one, an installed
  Chromium-based browser; there is no fallback between them and you sign in yourself.
- **Skills, project context and memory** are served read-only from the workspace and private extension storage.

## Install

You need **Visual Studio Code 1.147 or newer** (Stable or Insiders). No Rust toolchain is required: the platform packages carry the binaries.

1. Download the `.vsix` for your platform from a release (or build it, below) and verify `SHA256SUMS.txt`.
2. Install `codemcp-<version>-<platform>.vsix` (`Extensions: Install from VSIX…`). It is the only extension; in a WSL,
   SSH or Dev Container window VS Code installs it on the remote host, which needs the package for the remote platform.
3. Trust the workspace. Open the **CodeMCP** view and use **Activate Here**.
4. For a local MCP client, open the **Control Center** (the button in the Workspace view, or the status bar item), go to
   **Connections → Local MCP**, turn on **Local MCP HTTP** (setting `codemcp.localHttp.enabled`; it is off by default, so nothing listens
   until you do), then choose **Copy connection…** and paste it into your MCP client (streamable HTTP with a bearer token on
   a loopback address).

Supported package platforms: `win32-x64`, `linux-x64`. Other platforms are not built or tested yet.

## Tunnels (optional)

| | Direction | Authentication | Use |
| --- | --- | --- | --- |
| OpenAI Secure MCP Tunnel | outbound only | your API key (secret storage) | OpenAI clients |
| Cloudflare Named Tunnel | public hostname | Cloudflare Access JWT checked by the gateway + caller allow-list, or the OAuth server (`authMode: oauth`) | your own clients |
| Cloudflare Quick Tunnel | random public URL | bearer token only | development only |

The Cloudflare tunnels are built into the gateway: nothing to install, no process and no local port (`docs/cloudflare.md`).

Secrets are entered through native prompts and stored in the editor's secret storage; they never appear in settings, logs
or diagnostics. Nothing is exposed until you enable it. Read [docs/security.md](docs/security.md): approvals and trust are
**not an OS sandbox**.

## Documentation

[Architecture](docs/architecture.md) · [Coordination](docs/coordination.md) · [MCP](docs/mcp.md) ·
[Tools and approvals](docs/tools.md) · [Intelligence (skills, context, memory)](docs/intelligence.md) ·
[Agents](docs/agents.md) · [Browser](docs/browser.md) · [OpenAI tunnel](docs/openai-tunnel.md) ·
[Cloudflare](docs/cloudflare.md) · [UI](docs/ui.md) · [Operations and permission modes](docs/operations.md) · [Storage and upgrades](docs/storage.md) ·
[Security](docs/security.md) · [Support matrix](docs/support-matrix.md) · [Release](docs/release.md) ·
[Requirements traceability](docs/traceability.md) · [Decisions](docs/adr/)

## FAQ

**Why does a workspace window say “inactive”?** Another window is the active workspace. Activate this one; the other
window's running operations finish first, or the handoff blocks and asks you to reconcile.

**Why was my command or write refused without a prompt?** The prompt must be able to show everything that will run. Split
long commands or edit sets, and avoid control or bidirectional text characters.

**Why can't a client read `.env`?** Credential files are never returned by read and search tools; open them yourself.

**Browser tools say unavailable.** The Integrated Browser is VS Code's own built-in browser, reached through its public `editor-browser` debug type (VS Code 1.147 and newer). If it is disabled by policy or missing, choose an installed browser (Control Center → Browser, or *CodeMCP: Browser: Choose Installed Browser…*); it is never used automatically.

**Memory or chat tasks are unavailable.** The native module did not load on that host; file, search, editing, git and command
tools keep working. See Diagnostics.

**Why do chat tasks wait for me?** ChatGPT and Claude forbid unattended use of their consumer chat; CodeMCP therefore never sends a prompt or reads a reply by itself. Open the task in *Chat Agents*, copy the prompt, send it in a private chat and paste the reply back.

## Known limitations

- Tunnels were verified against local doubles; the embedded Cloudflare connector also ran once against the real Edge as a
  Quick Tunnel (Windows). A real OpenAI service run and a real Named Tunnel with Access (Edge-pushed routes) are still open
  (see `docs/cloudflare.md` for the exact procedure).
- Chat tasks are person-mediated: unattended provider automation is blocked by the providers' terms, and the live provider sites' selectors are not verified.
- The gateway and the single active workspace are per host machine: a local window and a WSL window each have their own.
- The Integrated Browser works through VS Code's public `editor-browser` debug type (verified on VS Code 1.147.0, Stable 1.149.1 and Insiders 1.150); a VS Code without it reports Unavailable.
- Packages are unsigned. macOS, ARM64, Remote-SSH and Dev Containers were not tested; Remote-WSL was.

## Build

Prerequisites: Node 22+, pnpm (see `packageManager`), Rust 1.100 (pinned by `rust-toolchain.toml`).

```sh
pnpm install
pnpm build            # Rust (release, build paths removed) + TypeScript bundles
pnpm lint             # eslint, rustfmt, clippy -D warnings
pnpm typecheck
pnpm test             # vitest + cargo test
pnpm test:host        # real VS Code extension hosts: 1.147.0 (the oldest supported), Stable and Insiders
pnpm package          # per-platform VSIX files into dist-vsix/
pnpm verify:vsix      # scan the packages for paths, credentials and private references
pnpm release:manifest # SHA256SUMS.txt, CycloneDX SBOM, release-manifest.json (nothing is published)
pnpm audit            # pnpm audit + cargo deny
```

Use `node scripts/build-native.mjs --debug` for faster local Rust builds. Contributions: [CONTRIBUTING.md](CONTRIBUTING.md).
