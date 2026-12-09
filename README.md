# CodeMCP for Visual Studio Code

Give MCP clients controlled access to the workspace you have open in VS Code: read, search, edit and run commands through
the editor's own APIs, with your approval for anything that changes state.

![CodeMCP Control Center overview next to the sidebar views](docs/audit/ui-evidence/after/04-cc-overview-real-dark-1440x900.png)

CodeMCP is a single VS Code extension (`mewisme.codemcp`) that runs where your project lives (local, WSL, SSH or a
Dev Container) and manages a Rust gateway process next to it. It supports **Microsoft Visual Studio Code only** (Stable and
Insiders). Cursor, Windsurf, VSCodium and other editors built from VS Code's source are not supported.

> [!IMPORTANT]
> **Status: internal candidate, version `0.1.0`.** Nothing is published to a marketplace, signed or released. Packages are
> built locally or in CI. What was tested, and what was not, is recorded in the [support matrix](docs/support-matrix.md).
> Approvals and Workspace Trust are policy, not an OS sandbox: read the [security model](docs/security.md) before exposing
> anything to a network. The Go product on the `main` branch is unrelated.

## Contents

- [Features](#features)
- [Requirements](#requirements)
- [Quick start](#quick-start)
- [Connect a client](#connect-a-client)
- [How it works](#how-it-works)
- [Documentation](#documentation)
- [Build from source](#build-from-source)
- [Troubleshooting](#troubleshooting)
- [Contributing, security and license](#contributing-security-and-license)

## Features

| Area | What you get | Details |
| --- | --- | --- |
| Editor-native tools | Read (unsaved buffers preferred), search, diagnostics, symbols, definitions and references, structural AST search, verified multi-file edits, Git status, hunks and atomic commits, debug and test tools, `run_command` in a visible terminal | [Tools](docs/tools.md) |
| One active workspace | One workspace per machine is active at a time. Every call is bound to window, workspace and activation generation; stale calls fail and are never re-routed | [Coordination](docs/coordination.md) |
| Approvals and permission modes | Writes, commands, network and control actions ask in the editor by default. Five modes (Read Only, Ask for Approval, Auto Execute, Trusted Workspace, Full Control) change whether a category asks, runs or is refused | [Operations](docs/operations.md), [Tools](docs/tools.md) |
| Transports | Local loopback HTTP (off by default), OpenAI Secure MCP Tunnel, Cloudflare Named and Quick Tunnels (embedded connector, nothing to install) | [MCP](docs/mcp.md), [OpenAI](docs/openai-tunnel.md), [Cloudflare](docs/cloudflare.md) |
| OAuth for hosted clients | OAuth 2.1 ingress with consent in the editor, scoped grants and revocation | [OAuth](docs/oauth.md) |
| Browser tools | The editor's Integrated Browser (default) or, only if you opt in, an installed Chromium-based browser. No fallback between them | [Browser](docs/browser.md) |
| Chat tasks | Conversations in ChatGPT Web or Claude Chat that **you** carry out (send the prompt, paste the reply). Replies are untrusted text | [Agents](docs/agents.md), [Provider terms](docs/provider-terms.md) |
| Intelligence | Read-only skills and project context, plus SQLite/FTS5 memory in private extension storage | [Intelligence](docs/intelligence.md) |
| Operations view | Shows running calls, processes, tests, debug and browser sessions; stops them on request; lists what blocks releasing the workspace | [Operations](docs/operations.md) |

Not provided: persistent eval cells, OS automation and web search (deferred by decision, see the
[support matrix](docs/support-matrix.md)).

## Requirements

| | |
| --- | --- |
| Editor | Visual Studio Code **1.147.0 or newer** (Stable or Insiders) |
| Platforms with a package | `win32-x64`, `linux-x64`. macOS, ARM64 and other targets are not built |
| Remote hosts | Remote - WSL was tested. Remote - SSH and Dev Containers were not (the package for the remote platform must be installed on the remote host) |
| Rust toolchain | Not needed to use a package; only to [build from source](#build-from-source) |

## Quick start

1. Install `codemcp-<version>-<platform>.vsix` with **Extensions: Install from VSIX…** (or
   `code --install-extension <file>`), then reload the window. Verify the file against `SHA256SUMS.txt` first when you
   have it. There is no other extension to install; see [Releasing](docs/release.md) for how packages are produced.
2. Open a folder and **trust the workspace** (in an untrusted workspace the extension only reports status).
3. Open the **CodeMCP** view in the Activity Bar and run **Activate Here**.
4. Open the **Control Center** (button in the Workspace view, or the status bar item) and check **Overview**: the gateway
   should be `Ready` and the permission mode `Ask for Approval`.

## Connect a client

Nothing listens and nothing is exposed until you turn a transport on.

**Local MCP client (loopback HTTP):**

1. Control Center → **Connections → Local MCP**, turn on **Local MCP HTTP** (setting `codemcp.localHttp.enabled`,
   machine scope, default `false`).
2. Choose **Copy connection…** and paste it into your client. It is Streamable HTTP at
   `http://127.0.0.1:<port>/mcp` with a per-run bearer token.

**Remote or hosted clients:**

| Transport | Direction | Authentication | Intended use |
| --- | --- | --- | --- |
| OpenAI Secure MCP Tunnel | outbound only | your API key (secret storage) and tunnel ID | OpenAI clients |
| Cloudflare Named Tunnel | public hostname | Cloudflare Access JWT checked by the gateway plus a caller allow-list, or the OAuth server (`authMode: oauth`) | your own clients |
| Cloudflare Quick Tunnel | random public URL | bearer token only | development only |

Secrets are entered through native prompts and stored in the editor's secret storage, never in settings, logs or
diagnostics. Settings and environment variables are listed in the [configuration reference](docs/configuration.md).

## How it works

```mermaid
flowchart LR
  C1[Local MCP client] --> G
  C2[OpenAI / Cloudflare / OAuth clients] -->|tunnel| G
  subgraph Host["Host where the project lives: local, WSL, SSH, container"]
    E["CodeMCP extension<br/>UI side + workspace side"]
    G["Rust gateway<br/>MCP, policy, tunnels, browser, providers"]
    N["Native module<br/>edit, AST, Git, memory, chat tasks"]
    E <-->|IPC| G
    E --- N
  end
  E -->|public debug API| B[Integrated Browser]
  E -.->|only if you choose one| X[Installed browser]
```

Every call passes through the gateway (rate limit, binding to the current workspace lease, review, permission mode,
approval, audit) before the extension executes it. Policy lives only in Rust; the TypeScript side displays prompts and
executes approved calls. Details: [Architecture](docs/architecture.md).

## Documentation

The full index, organised by intent, is [docs/README.md](docs/README.md).

| I want to… | Read |
| --- | --- |
| Understand the design | [Architecture](docs/architecture.md), [Coordination](docs/coordination.md), [Decisions (ADRs)](docs/adr/) |
| Configure CodeMCP | [Configuration reference](docs/configuration.md), [Storage](docs/storage.md) |
| Know what a tool does and when it asks | [Tools and approvals](docs/tools.md), [Operations and permission modes](docs/operations.md) |
| Use the UI | [Editor UI](docs/ui.md) |
| Assess risk | [Security](docs/security.md), [Provider terms](docs/provider-terms.md) |
| Check what was verified | [Support matrix](docs/support-matrix.md), [Traceability](docs/traceability.md), [Verification record](docs/audit/verification.md) |
| Build and release | [Releasing](docs/release.md), [CONTRIBUTING.md](CONTRIBUTING.md), [CHANGELOG.md](CHANGELOG.md) |

## Build from source

Prerequisites: Node 22+, pnpm (version pinned by `packageManager`), Rust 1.100.0 (pinned by `rust-toolchain.toml`) and
**CMake** on `PATH` (the WebAssembly grammars in `crates/ast` build the wasmtime C API).

```sh
pnpm install --frozen-lockfile
pnpm build            # release Rust (build paths remapped) + TypeScript bundles
pnpm lint             # eslint, rustfmt, clippy -D warnings
pnpm typecheck
pnpm test             # vitest + cargo test
pnpm test:host        # real VS Code hosts: 1.147.0 (oldest supported), Stable, Insiders
pnpm package          # per-platform VSIX into dist-vsix/
pnpm verify:vsix      # scan packages for developer paths, credentials, private references
pnpm release:manifest # SHA256SUMS.txt, CycloneDX SBOM, release-manifest.json (publishes nothing)
pnpm audit            # pnpm audit --prod + cargo deny (needs cargo-deny installed)
```

For faster local Rust builds use `node scripts/build-native.mjs --debug`. After Rust changes rebuild native before running
tests; after TypeScript changes run `pnpm build:ts`. See [CONTRIBUTING.md](CONTRIBUTING.md) for conventions.

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| A window says "inactive" | Another window is the active workspace. Activate this one; the other window's running operations finish first, or the handoff blocks and asks you to reconcile ([Coordination](docs/coordination.md)) |
| A command or write was refused without a prompt | The prompt must show everything that will run. Split long commands or edit sets and avoid control or bidirectional text characters |
| A client cannot read `.env` | Credential files are never returned by read and search tools |
| Browser tools report Unavailable | The Integrated Browser needs VS Code's public `editor-browser` debug type (1.147 and newer). Alternatively opt in to an installed browser in Control Center → Browser; it is never used automatically |
| Memory or chat tasks are unavailable | The native module did not load on that host; file, search, edit, Git and command tools keep working. See Diagnostics in the Control Center |
| Chat tasks wait for me | By design: ChatGPT and Claude forbid unattended use of their consumer chat, so CodeMCP never sends a prompt or reads a reply itself ([Agents](docs/agents.md)) |
| Version mismatch (`incompatible`) | The extension, gateway and native module must match exactly in version and protocol; reinstall one consistent package |

## Known limitations

- Tunnels were verified against local doubles. The embedded Cloudflare connector also ran once against the real Edge as a
  Quick Tunnel (Windows). A real OpenAI service run and a real Named Tunnel with Access are still open.
- Chat tasks are person-mediated, and the live provider sites' selectors are not verified by automated runs.
- The gateway and the single active workspace are per host machine: a local window and a WSL window each have their own.
- Packages are unsigned. macOS, ARM64, Remote - SSH and Dev Containers were not tested.

## Contributing, security and license

- Contributions: [CONTRIBUTING.md](CONTRIBUTING.md). Work happens on the `vscode` branch.
- Security: the threat model and residual risks are in [docs/security.md](docs/security.md). Report suspected
  vulnerabilities privately to the repository owner, not in a public issue.
- License: [MIT](LICENSE). Third-party and upstream notices: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
