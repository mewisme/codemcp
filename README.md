# CodeMCP for VS Code

An MCP server that runs inside VS Code-compatible editors. A Rust gateway (managed by the extension) speaks MCP to
clients, workspace operations use native editor APIs, and a single workspace per machine is active at a time.

> Status: early development on the `vscode` branch. The gateway process, the UI and workspace companions and the
> typed bridge between them work; MCP tools, tunnels, approvals, agents and the management UI are still being built.
> The Go product on `main` is unrelated and unaffected.

## Components

| Component | Runs on | Role |
| --- | --- | --- |
| `extensions/ui` (`mewisme.codemcp-ui`) | local machine | owns the gateway child process, status UI, bridge client |
| `extensions/workspace` (`mewisme.codemcp-workspace`) | where the project lives (local, SSH, WSL, container) | answers bridge requests, loads the native module |
| `crates/gateway` | local machine, child of the UI extension | process lifecycle and protocol loop |
| `crates/native-workspace` | workspace host, loaded via NAPI-RS | Rust core for the workspace extension |
| `crates/protocol`, `packages/protocol` | both | one versioned, bounded message envelope |

Install the UI extension: it carries the workspace companion as an extension pack. No Rust toolchain is needed by users.

## Build

Prerequisites: Node 22+, pnpm (see `packageManager`), Rust 1.100 (pinned by `rust-toolchain.toml`).

```sh
pnpm install
pnpm build          # Rust (release) + TypeScript bundles
pnpm lint           # eslint, rustfmt, clippy -D warnings
pnpm typecheck
pnpm test           # vitest + cargo test (needs a prior build for the real-process tests)
pnpm test:host      # real VS Code 1.93.0 and stable extension hosts
pnpm package        # per-platform VSIX files into dist-vsix/
```

Use `node scripts/build-native.mjs --debug` for faster local Rust builds.

## Security model (short)

Workspace Trust, URI containment and approvals are policy, **not an OS sandbox**: shell commands and native code run with
your user's permissions. Do not commit credentials, tokens or local data; see [CONTRIBUTING.md](CONTRIBUTING.md).

More: [architecture](docs/architecture.md) · [feasibility evidence](docs/phase-0/README.md) · [ADRs](docs/adr/).
