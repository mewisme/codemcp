# Support and test matrix

Legend: **passed** (executed here), **partial** (executed with a stated gap), **not tested** (possible, not run),
**environment-blocked** (needs something unavailable here: hardware, account, credentials). Nothing is claimed beyond
what the evidence column says.

## Editors and hosts

Minimum declared editor: `engines.vscode ^1.93.0`.

| Environment | Status | Evidence |
| --- | --- | --- |
| VS Code 1.93.0 (declared minimum), Windows x64, local | **passed** | extension-host suite (tools, agents, browser, views, bridge impostor refusal, tunnels) and clean-install smoke of the release-candidate VSIX files |
| VS Code stable 1.149.x, Windows x64, local | **passed** | same suites |
| VS Code 1.100.0, Windows x64, local | **partial** | tool/memory/skills suites passed during development; not rerun for the release candidate |
| Cursor 1.147.0, Windows x64 UI host + WSL (Debian 13, linux-x64) workspace host | **passed** | `integration-tests/run-remote.mjs` with the release-candidate Linux workspace package installed into the WSL server, run in the user's own logged-in Cursor session |
| Cursor 1.147.0, Windows x64, local only (no remote) | **partial** | feasibility spike and early suites; not rerun for the release candidate |
| Remote-SSH | **environment-blocked** | no disposable SSH host; the WSL run proves the UI-local / workspace-remote split but not SSH network behaviour |
| Dev Containers, Codespaces | **environment-blocked** | no container host configured |
| Windsurf, VSCodium | **environment-blocked** | not installed; no compatibility is claimed |
| macOS (x64, arm64), Windows arm64, Linux arm64 | **environment-blocked** | no hardware; no packages are built |
| Linux x64 as the local UI host (gateway running on Linux) | **partial** | Rust test suite passes on Debian; the TypeScript suites and an editor run were not executed on Linux |
| Simultaneous VS Code and Cursor windows on one gateway | **not tested** | multi-window election, handoff and 100+ randomized races are covered with simulated windows of different editors |

## Packages

| Package | Built | Binaries | Verified |
| --- | --- | --- | --- |
| `win32-x64` | yes (release, build paths removed) | gateway, native module | `verify-vsix` (paths, credentials, private references, manifest), clean-install smoke without a Rust toolchain on PATH (1.93.0 and stable) |
| `linux-x64` | yes (release, built in WSL Debian) | gateway, native module | `verify-vsix`; native module loads in the WSL extension host; Rust tests pass |
| other targets | no | | not built |

Packages are **unsigned**; integrity is by SHA-256 (`SHA256SUMS.txt`) and the CycloneDX SBOM next to them.

## Features

| Feature | Status | Evidence / gap |
| --- | --- | --- |
| Single active workspace, generation fencing, handoff/blocked states | **passed** | coordinator, gateway IPC and node end-to-end suites incl. randomized races; real hosts |
| Modern MCP (`2026-07-28`) and legacy revisions, Tasks extension | **passed** | own conformance tests plus the official TypeScript SDK and `rmcp` as independent clients |
| Editor-native tools, approvals, `run_command` terminal | **passed** | real editors (dirty buffers, diagnostics, definitions, git, tasks); the real approval **modal click** is not automated (a non-production hook answers it in suites) |
| OpenAI Secure MCP Tunnel | **partial** | wire protocol and client verified against a local control-plane double and the vendored OpenAPI; **real OpenAI service not run (no credentials)** |
| Cloudflare Quick Tunnel | **passed** | a real Quick Tunnel through Cloudflare's edge, from Rust tests and through the extension |
| Cloudflare Named Tunnel + Access | **partial** | Access JWT verification, supervisor and origin checks tested; **real Named Tunnel and Access policy not run (no account)** |
| Skills, project context, memory | **passed** | real SQLite/FTS5, real files and editors; no vector search, no skill installer (by design) |
| Agents: `codex` backend | **passed** | real `codex` CLI (spawn, result, resume, cancel) directly and through the whole MCP chain; scripted/fake program for deterministic tests |
| Agents: `claude` backend | **not implemented** | CLI login unavailable here |
| Browser tools (managed Chromium) | **partial** | real headless Edge on Windows incl. isolation, limits, crash and handoff; Linux/macOS real-browser runs and a visible interactive sign-in were not run |
| Integrated Browser API | **unsupported** | proposed API only (refused to published extensions); recorded by the host suite on 1.93.0 and 1.149 |
| Management views and diagnostics | **passed** | view-model unit tests, real-editor checks of data paths; no screenshots, contrast or screen-reader measurement; no Webviews exist |
| Chaos: handoff during in-flight writes, owner close, restart grace, SQLite corruption/contention, tunnel retries, cancellation | **passed** | `crates/*/tests`, node end-to-end suites |
| Chaos: editor crash/restart, WSL stop, network loss on SSH, container restart | **not tested** | no automated fault injection against real editors/hosts |

## Commands executed for this release candidate

`cargo fmt --all --check`, `cargo clippy --workspace --all-targets --locked -- -D warnings`,
`cargo test --workspace --no-fail-fast` (Windows and Debian), `pnpm exec eslint .`, `pnpm exec tsc -b`,
`pnpm exec vitest run`, `node integration-tests/run.mjs --versions 1.93.0,stable`,
`node integration-tests/run-remote.mjs <Cursor> Debian`, `node integration-tests/smoke.mjs --versions 1.93.0,stable`,
`node scripts/verify-vsix.mjs`, `node scripts/release.mjs`, `cargo deny check`, `pnpm audit --prod`.
Opt-in runs (`CODEMCP_REAL_CODEX=1`, `CODEMCP_REAL_CLOUDFLARED=<path>`) were executed during development.
