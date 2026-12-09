# Repository Guidelines

## Project Overview
CodeMCP for VS Code exposes the **one active workspace** of a VS Code-compatible editor to MCP clients (local HTTP, OpenAI Secure MCP Tunnel, Cloudflare tunnels). It is an *extension*, not a standalone program: a managed Rust gateway, a UI extension (local machine) and a workspace extension (where the project lives: local, SSH, WSL, container) with a NAPI native module. Branch `vscode` is an independent history; `main` is an unrelated Go product and must not be touched.

## Architecture & Data Flow
```
MCP client / tunnel → crates/mcp (dispatcher, Backend trait)
  → crates/gateway HubBackend::run  (rate limit → bind to CURRENT lease → review → approval → spawned dispatch + audit)
  → Hub::execute → IPC (named pipe / 0600 unix socket, token auth, window id)
  → extensions/codemcp/src/ui  (IPC client, approvals modal, supervisor) → BridgeClient (in-process typed envelope, pairing proof)
  → extensions/codemcp/src/workspace WorkspaceHost.exec (lease fence) → CATALOG[tool].run(args, ToolCtx) → editor APIs / native module
```
- **Single active workspace; generation fencing.** Every call is bound to window + workspace identity + activation generation at admission, re-checked at dispatch (`crates/coordinator`), by the UI and by the host. Stale calls fail (`NotActive`/`WorkspaceChanged`); they are never re-routed. A dispatched write of unknown fate blocks the lease, never re-runs.
- **Policy lives only in Rust** (`crates/gateway/src/governance.rs`): approvals (fingerprint over principal/tool/args/workspace/generation/operation), session grants (`grant_scope`/`grant_label`), `review()` (refuse calls the prompt cannot show completely), rate limits, metadata-only audit. TS extensions only display prompts and execute approved calls.
- **Gateway-local features** (browser sessions, agent task ops) run in the gateway/host, not through `host.exec`: `crates/browser` (isolated Chromium sessions, owner + generation bound), `crates/agents` (engine on the workspace host via NAPI `AgentEngine`), `crates/memory` (SQLite/FTS5 via NAPI `MemoryStore`).
- **Ownership:** agents, tasks, browser sessions, memories belong to a principal; foreign ids are indistinguishable from unknown ids.
- **Protocol:** one envelope (`crates/protocol/src/lib.rs` ⇄ `packages/protocol/src/index.ts`), identical validation order, shared fixtures `packages/protocol/fixtures/*.json`. New envelope fields must be added to **both** codecs (the native module validates frames too).

## Key Directories
- `crates/{protocol,mcp,coordinator,gateway,native-workspace,openai-tunnel,cloudflare,memory,agents,browser}` — Rust workspace.
- `extensions/codemcp` — the one VS Code extension (`src/ui`, `src/workspace`; bundled with esbuild to `dist/extension.js`).
- `packages/protocol` — TS twin of the protocol crate. `integration-tests` — real VS Code / WSL / smoke runners.
- `scripts/` — build, bundle, package, verify, release tooling. `docs/` — per-feature docs; `docs/adr/` decisions; `docs/security.md` threat model.

## Development Commands

Building needs CMake on `PATH` (wasmtime C API for the WebAssembly grammars in `crates/ast`).

```sh
pnpm install --frozen-lockfile
pnpm build                      # release Rust (paths remapped) + TS bundles
node scripts/build-native.mjs --debug   # fast Rust build; stages gateway + .node into the extensions
pnpm build:ts                   # tsc -b + esbuild bundles (host suites read dist/)
pnpm lint                       # eslint + cargo fmt --check + clippy -D warnings
pnpm typecheck                  # tsc -b
pnpm test                       # vitest (builds fake-codex first) + cargo test --workspace
pnpm test:host                  # real VS Code 1.93.0 + stable (integration-tests/run.mjs)
node integration-tests/smoke.mjs        # clean install of dist-vsix/*.vsix, no Rust on PATH
node integration-tests/run-remote.mjs <editor-exe> <wsl-distro>   # UI local, workspace host in WSL
pnpm package && pnpm verify:vsix && pnpm release:manifest   # nothing is published or signed
pnpm audit                      # pnpm audit --prod + cargo deny check
pnpm versions:set 0.2.0         # one version everywhere (versions:check in CI)
```
After **any Rust change** rebuild native (`build-native.mjs --debug`) before vitest or host suites; after TS changes run `pnpm build:ts`. Linux: build in WSL with `CARGO_TARGET_DIR` outside the Windows mount.

## Code Conventions & Common Patterns
- **Rust:** edition 2024, `max_width = 100`; `unsafe_code = "deny"` workspace-wide (scoped `#![allow(unsafe_code)]` only in Windows security/job-object code, NAPI crate, and test env setters); `missing_docs` warns, so public items need `///` and integration test crates need `#![allow(missing_docs)]`; clippy `all` is an error; `gen` is a reserved identifier. Wire fields are `camelCase` with `deny_unknown_fields`.
- **TS:** `strict`, `exactOptionalPropertyTypes` (never pass `undefined` to an optional prop), `noUncheckedIndexedAccess`, `verbatimModuleSyntax`; ESLint bans `any`, `==`, `console` in sources.
- **Errors:** one taxonomy `ErrorCode` (`NotActive`, `WorkspaceChanged`, `ApprovalDenied`, `InvalidRequest`, `UnsupportedCapability`, …) mirrored in Rust/TS. Messages are sanitized (no secrets, no absolute paths; `sanitizeDiagnostic`). Convert native JSON errors with `fromNativeError`/`fromMemoryError`-style helpers. Fail closed.
- **Async:** tokio tasks, `mpsc`/`oneshot` correlation, semaphores for caps; recover poisoned locks with `unwrap_or_else(PoisonError::into_inner)`; `OnceLock` for late-installed managers in `Hub`.
- **DI:** TS code takes `*Deps` objects (`HostDeps`, `BridgeDeps`, `ToolCtx`); `extension.ts` only wires. Tools never import `vscode` directly, they use `ToolCtx.editor/files/memory/agents/regex`.
- **Adding a tool:** `ToolDef` in `crates/gateway/src/tools.rs` (category decides approval) → summary/review/grant rules in `governance.rs` → implementation in `CATALOG` (`extensions/codemcp/src/workspace/catalog.ts`, same category) → docs `docs/tools.md`. Gateway-local tools (`browser_*`) are excluded from the host parity test; internal ops (`agent_task_*`) are not advertised.
- **Naming:** tools `snake_case`; wire methods dotted lowercase (`lease.set`); bridge commands versioned `codemcp.ws.v1.*` (never reuse an id); hidden test hooks `_codemcp.*` exist only when `extensionMode !== Production`.
- **Security rules:** secrets only in SecretStorage/env of the child (never argv, URLs, settings, logs); paths via `fsguard.splitRelative` + canonical containment; credential files are never returned by read/search; user regex runs in the native linear-time engine; untrusted content (browser, agent output, memory) is marked; no OS-sandbox claims (see `docs/security.md`).
- **Commits:** Conventional Commits with component scope (`gateway`, `mcp`, `workspace`, `ui`, `agents`, `browser`, …); describe the actual diff; never mention phases/plans/roadmap; tests ship with code; never commit secrets, local paths, logs, `.local/` or `dist-vsix/`.
- **Editing gotcha:** with JS `String.replace`, use a replacer function when the replacement contains `$` (`$'`, `$&` corrupt code). rustfmt reflows lines, so re-read before patching strings.

## Important Files
- Entry points: `crates/gateway/src/{main,run}.rs`, `extensions/codemcp/src/extension.ts`.
- Core: `gateway/src/{backend,hub,conn,governance,tools,config}.rs`, `coordinator/src/store.rs`, `mcp/src/server.rs`, `workspace/src/{host,catalog,fsguard,files,git,runner}.ts`, `ui/src/{bridge,coordination,approvals,models,panels}.ts`.
- Config: `Cargo.toml` (workspace lints), `rust-toolchain.toml` (1.100.0), `rustfmt.toml`, `tsconfig.base.json`, `eslint.config.mjs`, `deny.toml`, `pnpm-workspace.yaml`, `.github/workflows/vscode-ci.yml`, `extensions/*/package.json` (contributes, `engines.vscode ^1.93.0`, extensionKind).

## Runtime/Tooling Preferences
Node ≥ 22 with **pnpm 12.23** (`packageManager`), Rust **1.100.0** (pinned), esbuild bundles (cjs, node20, `vscode` external), `@types/vscode` pinned to 1.93.0. Use only public stable VS Code APIs; feature-detect newer ones inside try/catch (members may throw). Install scripts are allow-listed in `pnpm-workspace.yaml`. Platform packages exist for `win32-x64` and `linux-x64`; release builds remap build paths (`scripts/build-native.mjs`).

## Testing & QA
- **Layers:** Rust `cargo test --workspace` (per-crate `tests/`) · vitest (`packages/*/test`, `extensions/*/test`, `integration-tests/test`) · real VS Code host suites (`integration-tests/host/suite-*.cjs`) · smoke and WSL remote runs.
- **Labelled doubles only** in tests: `fake-codex`, `fake-cloudflared`, `supervisor-host` (bins with `test = false`), scripted backends, window responders. Never mock success in product code. Use `ENV_LOCK` when a test mutates env for a spawned fake.
- **Prerequisites:** staged gateway + `.node` (`build-native.mjs`), `cargo build -p codemcp-agents --bin fake-codex` (vitest agents tests), bundles (`build:ts`).
- **Opt-in real runs (silently pass when unset — check output):** `CODEMCP_REAL_CODEX=1`, `CODEMCP_REAL_CLOUDFLARED=<path>`; browser tests print `SKIPPED` without Chrome/Edge/Chromium.
- **Before committing:** `pnpm lint && pnpm typecheck && pnpm test` (+ `pnpm test:host` for extension/gateway changes). A change to returned output requires updating callers' tests. Run timing-sensitive tests repeatedly; assert real properties (e.g. FIFO of the first N, not exact order of concurrent starts).
- **Release gate:** `verify:vsix` scans every packaged file (binaries too) for developer paths, credentials and private references; keep it green.
