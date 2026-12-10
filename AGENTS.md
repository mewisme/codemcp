# Repository Guidelines

## Project Overview
CodeMCP for VS Code exposes the **one active workspace** of **Microsoft Visual Studio Code** (Stable and Insiders; no forks: not Cursor, Windsurf, VSCodium or other derivatives) to MCP clients (local HTTP, OpenAI Secure MCP Tunnel, Cloudflare tunnels). It is an *extension*, not a standalone program: a managed Rust gateway, a UI extension half (local machine) and a workspace extension half (where the project lives: local, SSH, WSL, container) with a NAPI native module. Both halves ship in one extension (`extensions/codemcp`, `extensionKind: ["workspace","ui"]`). Branch `vscode` is an independent history; `main` is an unrelated Go product and must not be touched.

## Architecture & Data Flow
```text
MCP client → optional loopback HTTP (off by default; random bearer) / Cloudflare Edge → crates/cf-tunnel (embedded connector, in-memory handler, no origin port) / OAuth origin → crates/mcp (dispatcher, Backend trait)
  → crates/gateway HubBackend::run  (rate limit → bind to CURRENT lease → review → approval → spawned dispatch + audit)
  → Hub::execute → IPC (named pipe w/ user-only DACL / 0600 unix socket, token auth, window id)
  → extensions/codemcp/src/ui  (IPC client, approvals modal, supervisor) → BridgeClient (in-process typed envelope, pairing proof)
  → extensions/codemcp/src/workspace WorkspaceHost.handle (lease fence) → CATALOG[tool].run(args, ToolCtx) → editor APIs / native module
```
- **Transport:** NDJSON envelopes, 1 MiB frame cap, protocol `v` = 1. Gateway stdio is a control channel only (`ready`, `ping`, `status`). There are no extension commands for the UI side to call the workspace side: it is one extension and the typed envelope is delivered in-process.
- **Single active workspace; generation fencing.** Every call is bound to window + workspace identity + activation generation at admission, re-checked at dispatch (`crates/coordinator`), by the UI and by the host. Stale calls fail (`NotActive`/`WorkspaceChanged`); they are never re-routed. A dispatched write of unknown fate blocks the lease, never re-runs. One gateway per state dir (owner lock; `Busy` → exit 3).
- **Policy lives only in Rust** (`crates/gateway/src/governance.rs`): approvals (fingerprint over principal/tool/args/workspace/generation/operation), session grants (`grant_scope`/`grant_label`), `review()` (refuse calls the prompt cannot show completely), rate limits, metadata-only audit. TS extensions only display prompts and execute approved calls. Approval fails closed.
- **Gateway-local features** (browser sessions, agent task ops) run in the gateway/host, not through `host.exec`: `crates/browser` (two backends, Integrated Browser and an explicitly enabled installed browser; owner + generation bound; no fallback between them), `crates/agents` (engine on the workspace host via NAPI `AgentEngine`), `crates/memory` (SQLite/FTS5 via NAPI `MemoryStore`).
- **Ownership:** agents, tasks, browser sessions, memories belong to a principal; foreign ids are indistinguishable from unknown ids.
- **Protocol:** one envelope (`crates/protocol/src/lib.rs` ⇄ `packages/protocol/src/index.ts`), identical validation order, shared fixtures `packages/protocol/fixtures/*.json`. New envelope fields must be added to **both** codecs (the native module validates frames too; vitest alone will not catch drift, run the host suite).
- **Provenance, drafts, output.** `workspace/changes.ts` wraps the editor adapter per call (`journalled`) and keeps per-line salted digests and authors (envelope principal and gateway-attested agent attempt only) in memory for the activation; `drafts.ts` classes hunks `own|other|review|unattributed` and feeds `git_commit_plan` via `draftId` (the ordinary plan, approval and alternate-index apply stay the only commit path); `artifacts.ts` spills long masked command output to a private directory read by `artifact_read`. None of them stores source text in coordinator SQLite, audit or the VSIX. `crates/ast/src/cache.rs` is a bounded content-keyed parse cache (incremental reparse behind a path hint) behind the NAPI `AstCache`; the uncached functions stay the reference.
- **Degradation:** `workspace/native.ts` `loadNative` never throws; it copies the `.node` content-addressed into storage, checks `.sha256` + version/protocol, and returns `state: "unavailable"` on failure.

## Approvals, OAuth consent, eval and runtimes
- **Approval and consent are direct Webview pages, never toasts or Quick Picks.** `ui/approval-detail.ts` (model, markup, `DecisionGate`) + `approval-vscode.ts` (`openThemedPage`) show the gateway's exact subject; `oauth-consent.ts` / `oauth-vscode.ts` do the same for `ui.oauth.consent` (`ConsentGate`: scopes are a subset of what the server offers, Control selects all). A page can post only one exact shape, once, from the bound panel; close, expiry, lease loss, host disconnect and an unopenable page all answer Deny. Requests queue one page at a time.
- **Previews:** `ui/approval-preview.ts` (`planPreviews`, `SnapshotRegistry`, `PreviewGate`) holds immutable per-request snapshots under random ids; `approval-preview-vscode.ts` serves them as read-only `codemcp-approval:/<32 hex>/<name>` documents beside the page and revokes them when the request settles. Bytes come from `workspace/approval-preview.ts` (`inspect.approvalPreview`), never from the page or the URI.
- **Eval:** `workspace/eval/{manager,registry,frames,output,bridge,schema}.ts` + `python/` (CPython runner.py) + `bun/` (worker.ts run by the provisioned Bun). One kernel per (owner, runtime, session); control frames travel on a private nonce-checked channel (`frames.ts`), user stdout can never forge one. `bridge.ts` brokers `tool.*` calls through the window's own gateway connection (`eval.toolCall`), so every nested call goes through the one gateway pipeline and gets its own approval. Kernel text artifacts go through `workspace/artifacts.ts`.
- **Assets:** `workspace/assets/` (`manager.ts` single-flight install with an inter-process lock, `github.ts` release resolution and digest rules, `net.ts` bounded HTTPS, `zip.ts` safe extraction, `bun.ts` the Bun definition). Bun is provisioned in the background into extension storage and is never in the VSIX (`verify-vsix` refuses it). The Runtimes & Assets page and its actions live in `ui/presentation/runtimes-page.ts`, `ui/runtimes-flow.ts`, `workspace/runtimes*.ts`.
- **Tests:** unit/property tests next to each (`approval-fuzz`, `assets-fuzz`, `eval-schema-fuzz`, `artifacts-faults`); real kernels via `test/support/{eval-python,bun-eval,eval-real}.ts` (set `CODEMCP_TEST_BUN`, or Bun on PATH, for the Bun cases; `CODEMCP_REQUIRE_RUNTIMES=1` turns a missing Python/Bun into a failure, CI sets it). The whole chain in a REAL VS Code window: `node integration-tests/visual/{approvals,oauth,eval}.mjs --out <dir>` (Windows, display 1; `oauth.mjs` seeds `oauth/config.json` with the gateway's development loopback origin through the harness `seed` option; `eval.mjs` provisions Bun from the live release unless `--no-bun`). The gateway-binary chain without a window: `integration-tests/test/eval-bridge-e2e.test.ts`.
- **Gotchas:** a diff's left document is named `before-<name>`, so the document-path pattern must allow it (it once made long file names show "Preview expired"); a cached release is data, revalidate it (`reviveRelease`); an artifact read error must not carry the private path; the visual scripts need a built `extensions/codemcp/dist` and gateway (`pnpm build:ts`, `build-native.mjs --debug`).

## Localization (i18n)
- English is the source language and the default; Vietnamese (`vi`) is the shipped translation. VS Code picks the language; nothing is configured by the user.
- **Runtime text:** `tr("English sentence {0}", arg)` from `extensions/codemcp/src/i18n.ts` (host; delegates to `vscode.l10n.t`, installed in `ui/activate.ts`) or `webview/i18n.ts` (browser; table embedded as `<script type="application/json" id="l10n">`). The English sentence IS the key, so the first argument must be a plain string literal (no template literal, no concatenation, no variable); plurals are two messages chosen by `if`. Wording constants must be functions/getters, never import-time values. Never compare logic against English text; compare against `tr(...)` of the same literal.
- **Files:** `l10n/bundle.l10n.vi.json` (every message must have an entry), `l10n/bundle.l10n.json` (English template, generated), `package.nls.json` + `package.nls.vi.json` (manifest strings referenced as `%key%` from `package.json`; a new command/setting needs both).
- **Stays English:** Rust/gateway text, MCP tool results, log lines, provider/task content.
- `scripts/check-l10n.mjs` (also run by `test/l10n.test.ts`) fails on missing/unused entries or placeholder mismatch; tests read English manifest strings through `test/support/manifest.ts`. `package.mjs`/`verify-vsix.mjs` ship and require the translation files. Adding a language: `bundle.l10n.<lang>.json` + `package.nls.<lang>.json`.

## Key Directories
- `crates/{protocol,mcp,coordinator,gateway,native-workspace,openai-tunnel,cf-tunnel,cloudflare,memory,agents,browser,ast,vcs,…}` — Rust workspace (`cf-tunnel` = embedded Cloudflare connector, QUIC + Cap'n Proto, `mock-edge` feature for tests; `cloudflare` = Access JWT verification only).
- `prompts/` — every model-facing text CodeMCP authors: `tools/<tool>.md` (the `tools/list` descriptions), `guides/` (`codemcp://help/<id>`), `workflows/` (MCP prompts); `manifest.json` is generated. `crates/prompts` embeds it (build.rs validates), `scripts/prompts.mjs` validates/generates, `docs/development/prompts.md` explains authoring.
- `extensions/codemcp` — the one VS Code extension (`src/ui`, `src/workspace`; esbuild → `dist/extension.js`; staged `bin/` gateway and `native/<platform>-<arch>.node`).
- `packages/protocol` — TS twin of the protocol crate. `integration-tests` — vitest e2e, real VS Code / WSL / smoke runners.
- `scripts/` — build, bundle, package, verify, release, version-sync tooling. `docs/` — user, concept, reference and development documentation, indexed by `docs/README.md` (`docs/concepts/security.md` threat model, `docs/reference/tools.md` tool catalogue).

## Development Commands

Building needs CMake on `PATH` (wasmtime C API for the WebAssembly grammars in `crates/ast`). `pnpm audit` also needs `cargo-deny` installed.

```sh
pnpm install --frozen-lockfile
pnpm build                      # release Rust (paths remapped) + TS bundles
node scripts/build-native.mjs --debug   # fast Rust build; stages gateway + .node into the extension
pnpm build:ts                   # tsc -b + esbuild bundle (host suites read dist/)
pnpm lint                       # eslint + cargo fmt --check + clippy -D warnings
pnpm typecheck                  # tsc -b
pnpm test                       # vitest + cargo test --workspace
pnpm test:host                  # real VS Code 1.147.0 (oldest supported) + Stable + Insiders (integration-tests/run.mjs)
node integration-tests/smoke.mjs        # clean install of dist-vsix/*.vsix, no Rust on PATH
node integration-tests/run-remote.mjs <wsl-distro> [stable|insiders|x.y.z]   # official VS Code, UI local, host in WSL (Remote - WSL); needs the linux-x64 VSIX
pnpm package && pnpm verify:vsix && pnpm release:manifest   # nothing is published or signed
pnpm audit                      # pnpm audit --prod + cargo deny check
pnpm versions:check && pnpm verify:notices   # CI runs both before build
pnpm validate:prompts                   # prompts/ files + generated manifest/bundle; `verify:prompts` after the Rust build adds exact tool coverage; `generate:prompts` rewrites the generated files
node scripts/check-l10n.mjs [--write]   # translation coverage; --write regenerates l10n/bundle.l10n.json
pnpm versions:set 0.2.0         # one version everywhere (versions:check in CI)
```
After **any Rust change** rebuild native (`build-native.mjs --debug`) before vitest or host suites; after TS changes run `pnpm build:ts`. A stale gateway shows up as "unknown method". Linux: build in WSL with `CARGO_TARGET_DIR` outside the Windows mount. Linux host tests/smoke need `xvfb-run -a` (as in CI); macOS CI does not run the smoke install. `@codemcp/protocol` resolves to `dist/`, so run `pnpm build:ts` before consumers import it at runtime.

## Code Conventions & Common Patterns
- **Rust:** edition 2024, resolver 3, `max_width = 100`; MSRV 1.100, toolchain 1.100.1; `unsafe_code = "deny"` workspace-wide (scoped `#![allow(unsafe_code)]` only in Windows security/job-object code, NAPI crate, and test env setters with a `// SAFETY:` comment); `missing_docs` warns but clippy `-D warnings` makes it fatal, so public items need `///` and integration test crates need `#![allow(missing_docs)]`; clippy `all` is deny; `gen` is reserved. Wire fields are `camelCase` with `deny_unknown_fields`. Release uses `panic = "abort"`: a panic kills the Node host, so return errors.
- **TS:** `strict`, `exactOptionalPropertyTypes` (never pass `undefined` to an optional prop), `noUncheckedIndexedAccess`, `verbatimModuleSyntax`; ESLint bans `any`, `==`, `console` in sources, and requires `consistent-type-imports`.
- **Errors:** one taxonomy `ErrorCode` (`NotActive`, `WorkspaceChanged`, `ApprovalDenied`, `InvalidRequest`, `UnsupportedCapability`, …) mirrored in Rust/TS. Messages are sanitized (no secrets, no absolute paths; `sanitizeDiagnostic`). Convert native JSON errors with `fromNativeError`/`fromMemoryError`-style helpers. Fail closed.
- **Async:** tokio multi-thread; bounded `mpsc`, `oneshot` correlation by `correlationId`, semaphores for caps; recover poisoned locks with `unwrap_or_else(PoisonError::into_inner)`; `OnceLock` for late-installed managers in `Hub`; `Weak` for back-references; `AbortController` for running TS work.
- **DI:** TS code takes `*Deps` objects (`HostDeps`, `BridgeDeps`, `ToolCtx`); `extension.ts` only wires. Tools never import `vscode` directly, they use `ToolCtx.editor/files/memory/agents/regex`. Rust uses trait objects (`Backend: Send + Sync`).
- **State:** coordinator + audit in SQLite (corrupt DB is quarantined to `coordinator.db.corrupt-<stamp>`); per-identity `globalStorage/{memory,agents}/<id>.sqlite`; `Hub` inner state behind `std::sync::Mutex`.
- **Adding a tool:** `ToolDef` in `crates/gateway/src/tools.rs` (category `read|write|execute|network|control` decides approval) → summary/review/grant rules in `governance.rs` → implementation in `CATALOG` (`extensions/codemcp/src/workspace/catalog.ts`, same category; a parity test fails on drift) → description file `prompts/tools/<name>.md` (the `ToolDef` description is `doc("<name>")`; then `pnpm run generate:prompts`) → docs `docs/reference/tools.md`. Gateway-local tools (`browser_*`) are excluded from the parity test; internal ops (`agent_task_*`) are not advertised.
- **Naming:** tools `snake_case`; wire methods dotted lowercase (`lease.set`, `coordinator.activate`); hidden test hooks `_codemcp.*` exist only when `extensionMode !== Production`.
- **Security rules:** secrets only in SecretStorage/env of the child (never argv, URLs, settings, logs); paths relative only via `fsguard.splitRelative` + canonical containment; credential files (`.env*`, `.npmrc`, keys, `.git/config`) are never returned by read/search; user regex runs in the native linear-time engine; untrusted content (browser, agent output, memory) is marked; approvals bind exact arguments; no OS-sandbox claims (see `docs/concepts/security.md`). No `cloudflared`: the Cloudflare connector is in-process (never spawn a tunnel process, never bind a tunnel origin port); browsers are never bundled.
- **Commits:** Conventional Commits with component scope (`gateway`, `mcp`, `workspace`, `ui`, `agents`, `browser`, …); describe the actual diff; never mention phases/plans/roadmap; tests ship with code; never commit secrets, local paths, logs, `.local/` or `dist-vsix/`.
- **Editing gotcha:** with JS `String.replace`, use a replacer function when the replacement contains `$` (`$'`, `$&` corrupt code). rustfmt reflows lines, so re-read before patching strings.

## Important Files
- Entry points: `crates/gateway/src/{main,run}.rs`, `crates/native-workspace/src/lib.rs` (NAPI), `extensions/codemcp/src/extension.ts` (→ `workspace/activate.ts`, `ui/activate.ts`).
- Core: `gateway/src/{backend,hub,conn,governance,tools,config}.rs`, `coordinator/src/{store,lock}.rs`, `mcp/src/server.rs`, `workspace/src/{host,catalog,fsguard,files,git,runner,native}.ts`, `ui/src/{bridge,coordination,approvals,models,panels,gateway}.ts`.
- Config: `Cargo.toml` (workspace lints/profiles), `rust-toolchain.toml`, `rustfmt.toml`, `tsconfig.base.json`, `eslint.config.mjs`, `vitest.config.mts`, `deny.toml` (licence allow-list, only crates.io), `pnpm-workspace.yaml`, `.github/workflows/vscode-ci.yml` (ubuntu/windows/macos matrix + audit job), `extensions/codemcp/package.json` (contributes as `%key%` NLS references, `l10n`, `engines.vscode ^1.147.0`).
- Scripts: `scripts/{build-native,bundle,package,verify-vsix,release,sync-versions,check-l10n,verify-notices}.mjs`; manual/live helpers `dev-chrome.mjs`, `live-managed.mjs`, `live-oauth.mjs` (need a signed-in profile or running editor; never in CI).

## Runtime/Tooling Preferences
Node ≥ 22 with **pnpm 12.23** (`packageManager`), TypeScript ~6.0, Rust **1.100.1** (pinned), esbuild bundles (cjs, node20, `vscode` external), `engines.vscode ^1.147.0` (the oldest VS Code whose built-in browser the Integrated Browser backend drives), `@types/vscode` pinned to 1.93.0. Use only public stable VS Code APIs; a proposed API is never required and anything newer than the types is feature-detected inside try/catch (members may throw). There is no editor-brand detection and no fork workaround. Install scripts are allow-listed in `pnpm-workspace.yaml` (`esbuild`, `@vscode/vsce-sign`). Platform packages exist for `win32-x64` and `linux-x64`; release builds remap build paths (`scripts/build-native.mjs`: RUSTFLAGS remap, CFLAGS `/d1trimfile` on Windows). Extension and gateway versions and protocol must match exactly (UI shows `incompatible`).

## Development browser (Chrome) and provider logins
- **Google Chrome is the default browser for development and live CDP tests.** The VS Code Integrated Browser stays a supported production target, but live provider work uses Chrome until that CDP path is verified.
- **One persistent profile: `<repo>/.local/chrome/`** (resolved from the repository root, never an absolute machine path; `--user-data-dir=<root>/.local/chrome --profile-directory=Default`). ChatGPT and Claude share it and keep their own website sessions. It is gitignored and sensitive.
- Tests and tools that touch `chatgpt.com` or `claude.ai` reuse that profile: no disposable, random or per-test user-data dirs, no re-login per run, and never reset, delete, recreate, clean or overwrite it. Contract tests against LOCAL fixture pages (never a provider) may use a throwaway profile under the OS temp dir.
- Exactly one Chrome instance owns the profile: attach to or reuse the running one instead of launching a second. Never attach automation to a personal Chrome profile.
- CDP is loopback only (`--remote-debugging-address=127.0.0.1`, ephemeral port); never expose it to the LAN/internet.
- Never read, print, log, export, commit or clear cookies, tokens or storage. Probes return booleans and short non-sensitive reasons.
- Interactive login is human-only (no passwords, passkeys, CAPTCHA, MFA or challenges by script): `node scripts/dev-chrome.mjs login` opens both sites visibly with NO remote-debugging flag at all (an enabled CDP endpoint triggers CAPTCHA/bot checks at login), waits until the person closes Chrome, then reopens the same profile and verifies each provider; `verify` only verifies.
- Live browser tests must prove authentication (valid server session AND the composer present), not an open page, a title, a cookie or an HTTP 200; report `authenticated`, `not_authenticated` or `unverified` with a reason per provider.

## Testing & QA
- **Layers:** Rust `cargo test --workspace` (per-crate `tests/`) · vitest (`packages/*/test`, `extensions/*/test`, `integration-tests/test`) · real VS Code host suites (`integration-tests/host/suite-*.cjs`, versions `1.147.0,stable,insiders`) · smoke and WSL remote runs.
- **Prerequisites:** staged gateway + `.node` (`build-native.mjs`) and bundles (`build:ts`); otherwise vitest fails in `beforeAll` ("native module missing"), and host runs fail with "missing build output".
- **Labelled doubles only:** `fake-browser` (bin with `test = false`), `codemcp_cf_tunnel::mock_edge` (labelled mock of the Cloudflare Edge: proves self-consistency, not compatibility with the real Edge), `fake-editor` (`extensions/codemcp/test/support`), gateway `common/mod.rs` IPC client + window responders, scripted backends. Never mock success in product code. Use an env lock (tokio mutex) when a test mutates env for a spawned fake. The gateway starts with the local HTTP endpoint **off**: gateway tests that read `mcp-endpoint.json` set `Config::local_http_enabled` (`CODEMCP_LOCAL_HTTP=1` for spawned binaries). E2E tests isolate state with `CODEMCP_STATE_DIR` and shorten `CODEMCP_TRANSFER_DEADLINE_MS`/`CODEMCP_HOLDER_GRACE_MS`.
- **Narrow runs:** `pnpm exec vitest run extensions/codemcp/test/<file>.test.ts`, `cargo test -p codemcp-gateway --test <name>`. Extension vitest needs staged `bin/codemcp-gateway` (gateway.test.ts throws otherwise) and the `.node`; a running gateway exe blocks the build copy (EBUSY): rename it to `.running-old`. Leftover Remote-WSL gateways make `gateway.test.ts` fail with `busy` (`pkill -f '[.]vscode-server'` in WSL).
- **Opt-in real runs (silently pass or print SKIPPED when unset — check output):** `CODEMCP_LIVE_QUICK_TUNNEL=1` (live Quick Tunnel through the real Cloudflare Edge), `CODEMCP_LIVE_QUICK_TUNNEL=1` also gates `suite-both.cjs`; `CODEMCP_NET_TESTS=1` (grammar downloads; `cargo test -p codemcp-ast --test registry -- --ignored`), `CODEMCP_BENCH=1`; browser tests skip without Chrome/Edge/Chromium. Symlink and file-mode tests skip on Windows.
- **Before committing:** `pnpm lint && pnpm typecheck && pnpm test` (+ `pnpm test:host` for extension/gateway changes). A change to returned output requires updating callers' tests. Run timing-sensitive tests repeatedly; assert real properties (e.g. FIFO of the first N, not exact order of concurrent starts).
- **Release gate:** `verify:vsix` scans every packaged file (binaries too) for developer paths, credentials and private references; keep it green.

<!-- CODEGRAPH_START -->
## CodeGraph

In repositories indexed by CodeGraph (a `.codegraph/` directory exists at the repo root), reach for it BEFORE grep/find or reading files when you need to understand or locate code:

- **MCP tool** (when available): `codegraph_explore` answers most code questions in one call — the relevant symbols' verbatim source plus the call paths between them, including dynamic-dispatch hops grep can't follow. Name a file or symbol in the query to read its current line-numbered source. If it's listed but deferred, load it by name via tool search.
- **Shell** (always works): `codegraph explore "<symbol names or question>"` prints the same output.

If there is no `.codegraph/` directory, skip CodeGraph entirely — indexing is the user's decision.
<!-- CODEGRAPH_END -->
