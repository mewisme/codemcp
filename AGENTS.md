# Repository Guidelines

## Project Overview
CodeMCP exposes the **one active workspace** of Microsoft VS Code (Stable) to MCP clients (local HTTP, OpenAI Secure MCP Tunnel, Cloudflare tunnels). It is an extension, not a standalone program: a managed Rust gateway, a UI extension half (local machine) and a workspace extension half (where the project lives: local, SSH, WSL, container) with a NAPI module. Both halves ship in `extensions/codemcp` (`extensionKind: ["workspace","ui"]`). The default branch `main` is an independent history; `legacy` is a discontinued, unrelated Go product (its tags end in `-legacy`) and must not be touched.

## Architecture & Data Flow
```text
MCP client → optional loopback HTTP (off by default; random bearer) / crates/cf-tunnel (embedded, in-memory handler, no origin port) / OAuth origin
  → crates/mcp (dispatcher, Backend trait)
  → crates/gateway HubBackend::run  (rate limit → bind to CURRENT lease → review → permission → spawned dispatch + audit)
  → Hub::execute → IPC (user-only named pipe / 0600 unix socket, token auth, window id)
  → extensions/codemcp/src/ui (IPC client, approval pages, supervisor) → BridgeClient (in-process typed envelope, pairing proof)
  → src/workspace WorkspaceHost.handle (lease fence) → CATALOG[tool].run(args, ToolCtx) → editor APIs / native module
```

- **Transport:** NDJSON, 1 MiB frame cap, protocol `v` = 1. Gateway stdio is a control channel only (`ready`, `ping`, `status`). The typed envelope between the two extension halves is delivered in-process, not by extension commands.
- **Single tool-call path:** `HubBackend::run` → `run_with` (`gateway/src/backend.rs`) → `review` (`governance.rs`). `bind` builds the `ExecutionEnvelope` from the CURRENT lease and is the only place that picks the workspace.
- **Generation fencing:** each call is bound to window + workspace identity + activation generation at admission and re-checked at dispatch (`crates/coordinator`), by the UI and by the host. Stale calls fail (`NotActive`/`WorkspaceChanged`), never re-routed. A dispatched write of unknown fate blocks the lease and never re-runs. One gateway per state dir (owner lock; `Busy` → exit 3).
- **Host side:** `WorkspaceHost.handle` validates (native codec, TS fallback) → deadline → pairing → window → method. `setLease` must `drain()` before accepting a new lease; `exec` re-checks lease/window/generation/category/trust.
- **Policy lives only in Rust** (`crates/gateway/src/`): `governance.rs` (approval fingerprint over principal/tool/args/workspace/generation/operation, session grants, `review()` refusing calls the prompt cannot show completely, rate limits, metadata-only audit), `policy.rs` (permission modes `ReadOnly|Ask|AutoExecute|TrustedWorkspace|FullControl`, default `Ask`), `plan_mode.rs` (restricts a planning session), `subagent/authority.rs` (what a subagent run may call), `pending.rs` (slow approval returns a ticket collected with `wait`; the call runs once), `wait.rs` (the read-only `wait` tool, one entry of `ACTIONS` per thing to wait for). TS only displays prompts and executes approved calls. Approval fails closed. Approvals can also be decided from Telegram (`gateway/src/telegram/approvals.rs`, first answer wins).
- **MCP modes:** `code` (default) or `direct` (`codemcp.mcp.mode`, `crates/mcp/src/mode.rs`). Code mode lists `search` + `execute` (`mcp/src/facade.rs`); `execute action:"call"` is rewritten to the canonical tool before scope checks and dispatch. Nested calls from code cells go through `eval.toolCall` (`gateway/src/nested.rs`). Mode changes what is listed, never permissions.
- **Ownership:** subagent runs, browser sessions, memories and plans belong to a principal; foreign ids are indistinguishable from unknown ids.
- **Protocol:** one envelope in `crates/protocol/src/lib.rs` ⇄ `packages/protocol/src/index.ts`, identical validation order, shared fixtures `packages/protocol/fixtures/*.json`. New fields go into **both** codecs; the native module validates frames too, so also run the host suite.
- **IPC namespaces** (`subagent.*`, `model.*`, `auth.*`, `eval.*`, `trace.*`, `viewer.*`, `telemetry.*`, …) are window-only, never MCP tools or resources.

### Subsystems
| Area | Where | Invariants |
|---|---|---|
| Subagent | `gateway/src/subagent/`, `crates/agent-runtime`, prompts `guides/subagent/` | one bounded run per `subagent_start`, in memory only; works as its CALLER (principal, scopes, transport), narrowed by the request, the owner ceiling and denied paths; every tool call goes through `Backend::call_tool`; fenced by `Hub::held_generation()`; a dispatched effectful call without an outcome ends the run as `unknown` and nothing is repeated; no follow-ups, no child runs |
| Model APIs | `gateway/src/model_api/`, `crates/llm-api` (OpenAI Chat/Responses, Anthropic), `ui/backends*.ts`, `ui/endpoint-credentials.ts`, `ui/routing/` | independent of what runs on them; state in `model-api/endpoints.json`, taken over once from `managed/`; a damaged, newer or conflicting file is a fault and is never overwritten; keys only in SecretStorage (ids `codemcp.endpoint.*` and their `.destination` never change); presets in `PROVIDER_PRESETS`, host quirks in `ChatDialect`; check a provider's multi-turn tool-call rules before adding a preset |
| Plans | `crates/plans` (per-workspace SQLite, immutable revisions, CAS), `workspace/plans.ts`, `gateway/src/{plan_tools,plan_mode}.rs`, `ui/plans*.ts` | plan tools except `plan_delete` skip the permission prompt |
| Browser | `crates/{browser,camoufox}`, `gateway/src/browser_tools.rs` | see below |
| Eval | `workspace/eval/` (+ `python/`, `bun/`), `bridge.ts` | one kernel per (owner, runtime, session); private nonce-checked control frames (`frames.ts`); every nested tool call gets its own approval |
| Runtime assets | `workspace/assets/`, `ui/camoufox-assets.ts`, `ui/presentation/runtimes-page.ts` | Bun, Python, Camoufox follow latest releases, single-flight install, never in the VSIX |
| Call history | `crates/trace` (`store.rs`, `redact.rs`), `gateway/src/trace.rs`, `ui/trace-feed.ts` | see below |
| OAuth | `crates/oauth`, `gateway/src/oauth_{origin,manager,hub}.rs` | see Authentication |
| Telegram | `crates/telegram`, `gateway/src/telegram/`, `gateway/src/switch.rs` (workspace switch from outside the editor) | private chat, paired owner |
| Telemetry, support reports | `crates/telemetry`, `gateway/src/product_telemetry.rs`, `ui/telemetry*.ts` | opt-in, codes only; endpoints baked at build from `CODEMCP_TELEMETRY_URL`/`CODEMCP_DIAGNOSTICS_URL` (release only) |
| Provenance/drafts/output | `workspace/{changes,drafts,artifacts}.ts` | per-line salted digests in memory only; never store source text in coordinator SQLite, audit or VSIX; `git_commit_plan` stays the only commit path |

Other crates: `isolation` (git worktrees of experiments), `memory` (SQLite/FTS5), `path-policy` (per-run globs), `edit` (`LINE#HASH` anchored edits), `diff` (Myers), `ast` (search/outline, bounded parse cache behind NAPI `AstCache`), `vcs` (hunk/commit-plan validation, runs no git), `native-workspace` (NAPI), `prompts`, `cloudflare` (Access JWT verification only).

- **Browser:** Camoufox is the only engine (no CDP, no installed Chrome/Edge, no Node/Python/Playwright). Two profile kinds (`tool-persisted`, `tool-private`), owner + generation bound. A `managed-agent` profile of earlier versions holds the owner's sign-ins: it stays on disk, no tool can reach it and only the owner deletes it; never open, reset, clean, copy or delete it, and never read, print or export its cookies or storage. Agents never script passwords, MFA, CAPTCHA or challenges. Private/loopback destinations refused unless `allowPrivateNetwork`, enforced by a filtering proxy (`browser/src/proxy.rs`). Evaluation runs in an Xray sandbox (page globals invisible; main world needs `allowMainWorld` and `mw:`). Windows: the exe is a Firefox launcher, so pass `--wait-for-browser` and kill the process tree. Live view: `gateway/src/viewer.rs`, `ui/browser-viewer*.ts`; one frame per ack, never logged, human control excludes the agent.
- **Call history:** capture only in `HubBackend::run_with`; redaction runs BEFORE queueing; bounded writer drops and reports rather than blocks. `trace.events` batches carry `{after, upTo, epoch}` and are accepted only when `after` equals the cursor. Never add a trace tool/resource, never store payload text in the index, never claim delivery or complete file-change observation. See `docs/guides/activity-and-call-history.md`.
- **Degradation:** `workspace/native.ts` `loadNative` never throws; it returns `state: "unavailable"`.

## Key Directories
- `crates/` — Rust workspace; packages are named `codemcp-*`. Code taken from elsewhere is rewritten in that namespace, never vendored.
- `crates/shell-*` — embedded bash engine, the default of `run_command` (`shell` absent or `auto`). `shell-worker` is CodeMCP code; the rest is ported (MIT) with own lint tables; `jaq`, `grep-searcher`, `iso` and `xutf` have `[lib] test = false`. **Never reformat or lint-fix them**; read `docs/development/shell-engine.md` first. The platform shell runs only for `shell: "native"` or on a host without the worker; a run is never retried on the other engine.
- `extensions/codemcp` — the extension: `src/{ui,workspace,webview,components,theme,lib}`, `l10n/`, `releases/`.
- `packages/protocol` — TS twin of the protocol crate.
- `integration-tests/` — vitest e2e, real VS Code/WSL/smoke runners, `visual/`; `dev-control/` is a dev-only helper extension, never packaged.
- `prompts/` — all model-facing text: `tools/<tool>.md`, `guides/`, `workflows/`, `instructions/`, `handoff/`; `manifest.json` generated.
- `scripts/`, `docs/` (indexed by `docs/README.md`; `docs/vi/` mirrors user docs, update both), `assets/branding/`.
- `marketing/` — films (Remotion), not part of the product build: the launch film in `launch/`, one package per revision (`launch/revision-01` = `codemcp-film-revision-01`, `launch/revision-02` = `codemcp-film-revision-02`), the tutorial `getting-started/` (`codemcp-getting-started`), and `shared/qa.mts`. Their dependencies stay in `devDependencies`.

## Development Commands
Building needs CMake on `PATH` (`crates/ast`); audit needs `cargo-deny`.

```sh
pnpm install --frozen-lockfile
pnpm build                               # release Rust + TS bundles
node scripts/build-native.mjs --debug    # fast Rust build; stages gateway + .node
pnpm build:ts                            # tsc -b + esbuild/Vite bundle
pnpm lint                                # eslint + cargo fmt --check + clippy -D warnings
pnpm typecheck                           # tsc -b && tsc -p extensions/codemcp/tsconfig.webview.json
pnpm test                                # test:ts && test:rust (a vitest failure skips Rust)
pnpm test:host                           # real VS Code 1.82.0 + Stable
pnpm package && pnpm verify:vsix && pnpm release:manifest   # publishes/signs nothing
pnpm run audit                           # pnpm audit --prod + cargo deny check
pnpm versions:check && pnpm verify:notices
pnpm validate:prompts                    # generate:prompts rewrites; verify:prompts needs Rust build
node scripts/check-l10n.mjs [--write]
node scripts/gen-icons.mjs [--check]     # components/app/icons.gen.ts
pnpm versions:set 0.6.0                  # all manifests + lock files
pnpm dev:webview                         # Vite HMR; run extension with CODEMCP_WEBVIEW_DEV=http://127.0.0.1:5173
node scripts/dev-ctl.mjs cycle           # build, install into the user's Stable, reload + activate
```
- After **any Rust change** run `build-native.mjs --debug` before vitest/host suites; after TS changes `pnpm build:ts`. A stale gateway shows as "unknown method". A running gateway exe blocks the copy (EBUSY): rename it to `.running-old`.
- `@codemcp/protocol` resolves to `dist/`: build before consumers import it.
- Linux: build in WSL with `CARGO_TARGET_DIR` outside the Windows mount; host tests/smoke need `xvfb-run -a`.
- `node integration-tests/smoke.mjs` (needs a VSIX) and `node integration-tests/run-remote.mjs <wsl-distro> [version]` (needs `node scripts/package.mjs --target linux-x64`).

## Code Conventions & Common Patterns
- **Rust:** edition 2024, `max_width = 100`, toolchain/MSRV 1.101; `unsafe_code = "deny"` (scoped allows only for Windows security/job objects, NAPI, test env setters with `// SAFETY:`); clippy `-D warnings` makes `missing_docs` fatal (`///` on public items, `#![allow(missing_docs)]` in integration test crates); `gen` is reserved. Wire fields are `camelCase` with `deny_unknown_fields`. Release is `panic = "abort"`: a panic kills the Node host, so return errors.
- **TS:** `strict`, `exactOptionalPropertyTypes` (host; off for Webview), `noUncheckedIndexedAccess`, `verbatimModuleSyntax`; ESLint bans `any`, `==`, `console` in sources, requires `consistent-type-imports`.
- **Errors:** wire taxonomy `ErrorCode` mirrored in both protocol codecs; coordinator `Denied::code()` maps onto it. Settings-file faults: `model_api/store.rs` (`StoreFault`). Sanitize messages (no secrets or absolute paths; `sanitizeDiagnostic`); convert native errors with `fromNativeError`/`fromMemoryError`. Fail closed.
- **Async:** tokio; bounded `mpsc`, `oneshot` correlation by `correlationId`, semaphores for caps; recover poisoned locks with `unwrap_or_else(PoisonError::into_inner)`; `OnceLock` for late-installed managers in `Hub` (`Arc::new_cyclic`, `Weak` back-references); `AbortController` in TS.
- **DI:** TS takes `*Deps` objects (`HostDeps`, `BridgeDeps`, `ToolCtx`); `extension.ts` only wires. Tools never import `vscode`; use `ToolCtx.editor/files/memory/regex`. Rust uses trait objects (`Backend: Send + Sync`).
- **State:** coordinator + audit in SQLite (corrupt DB quarantined); per-identity `globalStorage/memory/<id>.sqlite`; `Hub` state behind `std::sync::Mutex`.
- **Naming:** tools `snake_case`; wire methods dotted lowercase (`lease.set`); hidden hooks `_codemcp.*` only when `extensionMode !== Production`.
- **Security:** secrets only in SecretStorage or child env (never argv, URLs, settings, logs); paths only via `fsguard.splitRelative` + canonical containment; credential files (`.env*`, `.npmrc`, keys, `.git/config`) are never returned by read/search; user regex runs in the native linear-time engine; mark untrusted content (browser, agent output, memory); approvals bind exact arguments; no OS-sandbox claims (`docs/concepts/security.md`). No `cloudflared` or tunnel origin port; browsers are never bundled.

### Adding a tool
1. `ToolDef` in `crates/gateway/src/tools.rs` (category `read|write|execute|network|control`; description is `doc("<name>")`).
2. Summary/review/grant rules in `governance.rs` (`browser_tools.rs` has its own).
3. Classify in `subagent/authority.rs` (`TABLE` and `PATH_CLASSES`) and in `trace.rs` `COVERAGE` (tests fail otherwise); check `plan_mode.rs` for plan/subagent tools.
4. Implement in `CATALOG` (`src/workspace/catalog.ts`, same category; "catalogue parity" in `test/catalog.test.ts`). Gateway-local tools are excluded.
5. `prompts/tools/<name>.md` → `pnpm generate:prompts` → `docs/reference/tools.md`.

### Adding a `codemcp://` resource
One row in `gateway/src/resources.rs` `FAMILIES` + one `ResourceHandler` in `workspace/resources.ts` with the same id, template, MIME (`resources-parity.test.ts`). Handlers read only through `READ_DELEGATES` (all `read` tools; never pick a tool from the URI) or a store with owner checks. Paging/checksum/`Conflict` live in `resourceRead`. Unknown, foreign and expired ids fail identically. Update `prompts/guides/context/resources.md` and `docs/reference/resources.md`.

### Changelog, releases, commits
- New entries go under `## Unreleased` (Added/Changed/Fixed/Removed). A `## <ver> - <date>` section is created from it only when the release is cut. A section whose tag `v<ver>` exists is immutable, even for wording.
- A request to release or prepare the next version includes every step of **Cutting a release** below; see also `docs/development/releasing.md`.
- Conventional Commits with component scope (`gateway`, `mcp`, `workspace`, `ui`, `subagent`, `browser`, …); describe the diff; no phases/plans/roadmap; tests ship with code; never commit secrets, local paths, logs, `.local/`, `dist-vsix/`. The worktree is shared: commit only your own paths. Push/tag/release only when asked.
- With JS `String.replace`, use a replacer function when the replacement contains `$`. rustfmt reflows lines: re-read before patching.

#### Cutting a release
CHANGELOG is the source; What's New is derived from it. Do all steps in the same change, even if the user only mentions the version or the changelog.
1. Pick the version. If it changes, run `pnpm versions:set <ver>`.
2. CHANGELOG: move everything under `## Unreleased` into `## <ver> - <date>`; leave `## Unreleased` empty above it.
3. `extensions/codemcp/releases/<ver>.json`: create it, or rewrite an untagged one, from **that whole CHANGELOG section**. `highlights` are the user-visible Added/Changed/Removed/Fixed items in user terms (breaking changes and renames always; internal work never), each in `en` and `vi` (`docs/development/vietnamese-glossary.md`). No highlight may claim something the section does not contain.
4. `actions`: add or update for anything the user should set, open or read (`openSetting`, `openRoute`, `openDoc`, `note`; optional `when.connection`). Each setting, route and `docs/` path must exist.
5. `extensions/codemcp/src/releases.ts`: statically import the new file and add it to `RELEASES`. Never edit the file of a tagged version.
6. Entries added to CHANGELOG after the JSON was written: repeat steps 2–4 before tagging.
7. Verify: `pnpm versions:check`, `pnpm exec vitest run extensions/codemcp/test/whats-new.test.ts`, `node scripts/release-notes.mjs <ver>`.
8. Commit as `chore(release): <ver>`. **The commit that is tagged, whose `ci` run is the last one before the release, is such a commit**: its subject names the run in Actions and is what the tag points at, so it is never a `fix`, `test`, `ci` or `docs` commit, nor a "prepare" one. Land everything else before it. If `ci` fails on it or anything has to land after it, fix in ordinary commits, end with a new `chore(release): <ver>` commit (with the notes brought up to date, or `git commit --allow-empty` when nothing in them changes) and push them **in one push**, so the run is that commit's. Tag only that commit, after its `Release gate` job passed; hold unrelated commits back until the tag is pushed.

## Approvals, Consent, Authentication
- Approval and OAuth consent are **direct Webview pages**, never toasts or Quick Picks (`ui/approval-detail.ts` + `approval-vscode.ts`; `oauth-consent.ts`/`oauth-vscode.ts`). A page posts one exact shape, once, from the bound panel; close, expiry, lease loss, host disconnect or unopenable page = Deny. One page at a time.
- Previews are immutable snapshots under random ids, served as `codemcp-approval:` documents and revoked on settle; bytes come from the host (`workspace/approval-preview.ts`), never from the page or URI. Diff left documents are named `before-<name>`; the path pattern must allow it.
- Auth model (`gateway/src/auth.rs`): *require authentication*, *OAuth*, *Bearer* are independent; no exclusive "method". Preview, then atomic apply against `revision`; fail closed; a presented credential never falls back to another scheme. A Named Tunnel takes a managed token only when it names the `named` connection. UI reads `st.authPolicy`.

## Localization
English is source and default; `vi` ships. VS Code picks the language. Vietnamese terminology and writing rules: `docs/development/vietnamese-glossary.md`.
- `t("area.scope.slug", { name })` from `src/i18n.ts` (host) or `src/lib/i18n.ts` (Webview, `web.*` keys only). Key must be a **string literal**; named placeholders only; plurals are `x_one`/`x_other` keys called as `t("x", { count })`. Never compare logic against English text; wording constants are functions/getters; no automatic number formatting.
- New key: add to `l10n/en.json` and `l10n/vi.json`, then `node scripts/check-l10n.mjs --write` (sorts, regenerates `src/i18n-messages.gen.ts`). Manifest strings: `%key%` + `package.nls.json` and `package.nls.vi.json`. `vscode.l10n` is not used.
- Telegram text: `crates/gateway/locales/{en,vi}.toml` via `l.m`/`l.f`, never literals in Rust (`telegram/i18n.rs` test).
- Stays English: Rust/gateway text, MCP results, logs, provider content.

## Webviews (React)
- React 19 + Vite + Tailwind v4 + shadcn/ui on **Radix only** (no `@base-ui/*`, no Next.js nuqs adapter; tests and `verify-vsix` enforce it). `@/` = `extensions/codemcp/src`; `import { cn } from "cn"`.
- Entries: `control-center`, `approval-detail`, `browser-viewer`, `sidebar`, `form-editor`. A new page goes in `ENTRIES` (`vite.config.mts`), `scripts/bundle.mjs` and `scripts/verify-vsix.mjs`.
- Host is the authority: pages render host-built `Shell/Page/Block` snapshots (`ui/presentation/blocks.ts`) and send only decoded `WebviewMessage` shapes. Types-only imports from host code.
- Buttons send only wire ids matching `TARGET` (`presentation/protocol.ts`, `wire-ids.ts`, `targets.ts`); never widen it or decode page values. The sidebar sends back only opaque action keys.
- Connection state/wording comes only from `presentation/channels.ts` `channelFacts`; all four channels are always listed.
- `choose` dialog for multiple answers, `confirm` for risk (Cancel focused); both resolve once (`ui/dialog-types.ts`). `.cc-rows`/`.cc-list` share one subgrid (`theme/console.css`). Colours/sizes only from `theme/tokens.css`.
- Layout (`control-center/layout-widths.ts`, `test/layout-contract.test.ts`): width ≥ 640 (below that only the outer container scrolls), content ≤ 1440; compact 640–859, side-by-side from 860; container queries first. Only long prose is held to `--ds-reading-width`; forms and rows use the width there is. Visual QA at 640 and 1440 only.
- Form editors (`ui/editors/**`, `webview/editor/**`): a form that creates or changes a whole object is a tab over `codemcp://forms/<kind>/<id>.cmform`, not an inline page form. Apply is manual (footer button, Ctrl+S): never write from save/close/blur/backup callbacks or make the document dirty. Drafts live in host memory (30 min after close) and never hold secrets: ask those with `dialogs.input`, show one-time values with `dialogs.reveal`. Risky changes return `review` and need their own click. One writer per target: the adapter calls the existing host operation. To add a kind: `EDITOR_KINDS` (`protocol.ts`), an `EditorAdapter` in `ui/editors/kinds` (strict `decode`, `revision`, `home` page for the draft list), `service.register` (`ui/panels.ts`), a form in `webview/editor/kinds` listed in `FORMS`, `en`/`vi` strings, tests.
- Add components with `pnpm dlx shadcn@latest add <item> -y -o` inside `extensions/codemcp`, then grep for `base-ui`. See `docs/development/webview-components.md`.

## Brand (CodeMCP Monogram 06)
Canonical set and full rules: `assets/branding/README.md`. Use files unchanged; `light`/`dark` names the surface drawn on.

| Surface | File under `assets/branding/` |
|---|---|
| Extension icon | `png/light/codemcp-solid-light-512.png` |
| Activity Bar / status-bar font | `svg/native/codemcp-activitybar.svg` / `font/codemcp-icons.woff` |
| Editor tab, compact nav | `svg/{light,dark}/codemcp-outline-*.svg` |
| Webview glyph | `…/codemcp-regular-*.svg` |
| Neutral toolbar | `…/codemcp-monochrome-*.svg` |
| README, docs, About | `…/codemcp-wordmark-*.svg` (PNG in Marketplace README) |
| Large identity | `…/codemcp-solid-*.svg` |
| High contrast / inherit CSS colour | `svg/native/codemcp-{high-contrast-{light,dark},current-color}.svg` |

Webview CSS switches on `body.vscode-dark`, `.vscode-high-contrast`, `.vscode-high-contrast-light` (that order); native tabs use `brandTabIcon`. A new runtime file goes into `scripts/bundle.mjs` **and** `verify-vsix.mjs`. Never alter paths/strokes, add backgrounds/effects/colours, recolour with filters, redraw, or put a "CodeMCP" title beside the wordmark.

## Important Files
- Entry points: `crates/gateway/src/{main,run}.rs`, `crates/native-workspace/src/lib.rs`, `extensions/codemcp/src/extension.ts` → `workspace/activate.ts`, `ui/activate.ts`.
- Core: `gateway/src/{backend,hub,conn,governance,tools,config}.rs`, `coordinator/src/{store,lock}.rs`, `mcp/src/{server,facade}.rs`, `extensions/codemcp/src/workspace/{host,catalog,fsguard,files,git,runner,native}.ts`, `extensions/codemcp/src/ui/{bridge,coordination,approvals,models,panels,gateway}.ts`.
- Config: `Cargo.toml`, `.cargo/config.toml`, `rust-toolchain.toml`, `tsconfig.base.json`, `eslint.config.mjs`, `vitest.config.mts`, `deny.toml`, `pnpm-workspace.yaml`, `.github/workflows/{ci,platform,release}.yml`, `extensions/codemcp/package.json`.
- Scripts: `scripts/{build-native,bundle,package,verify-vsix,verify-release-set,vsix-policy,release,release-notes,prompts,sync-versions,check-l10n,verify-notices,components,native-binaries,check-node-floor,workflow-policy,dev-ctl}.mjs`; `live-oauth.mjs` needs a running editor, never in CI.

## Runtime/Tooling Preferences
- Node ≥ 22, **pnpm 12.23** (workspaces `packages/*`, `extensions/*`, `integration-tests`, `marketing/getting-started`, `marketing/launch/*`), TypeScript ~6.0, Rust **1.101.0**, esbuild (cjs, node20, `vscode` external). Install scripts are allow-listed.
- `engines.vscode ^1.82.0` and `@types/vscode` 1.82.0: newer APIs don't compile; feature-detect in try/catch. Public stable APIs only; no editor-brand detection. Node 18.15 floor: `AbortSignal.any` via `workspace/abort-any.ts`, no `Promise.withResolvers`.
- Targets `win32-x64`, `linux-x64`, `linux-arm64`, `darwin-arm64`, `darwin-x64`; one `.node` + gateway per target. Release builds remap paths (`trim-paths`, `CFLAGS`). Extension and gateway versions and protocol must match.
- CI jobs: `checks`, `platforms` and `macos` (both call `platform.yml`: nextest Rust tests, Windows in two shards from one archive; `integration` on VS Code 1.82.0 and Stable; `build-test` push only), `audit`, `gate` ("Release gate": needs `checks`, `platforms`, `audit`; macOS never gates), advisory `live-provisioning`, `live-browser`; Python 3.12, Bun 1.4.5, `CODEMCP_REQUIRE_RUNTIMES=1`; actions SHA-pinned.
- `rerun-unacquired.yml`: after a failed `ci` or `release` run it re-runs the jobs while every failure is "not acquired by Runner" (scarce macOS runners), at most 6 attempts; any other failure is left alone.
- `release.yml`: tag `v<ver>` on the default branch, matching versions, a passed `Release gate` job of `ci` for the commit; publish gated by `vars.CODEMCP_RELEASE_ENABLED`; macOS packages are built and added to the release afterwards, each on its own.

## Testing & QA
- **Frameworks/layers:** `cargo test --workspace` · vitest (`packages/*/test`, `extensions/*/test`, `integration-tests/test`; no coverage config) · host suites (`integration-tests/host/suite-*.cjs`) · smoke and WSL runs.
- `cargo test --workspace` skips the inline tests of `shell-{iso,xutf,grep-searcher,jaq-*}` (`test = false`); upstream tests behind `cfg(any())` in the other shell crates are not built.
- **Narrow runs:** `pnpm exec vitest run extensions/codemcp/test/<file>.test.ts`, `cargo test -p codemcp-gateway --test <suite> <module>::` (suites are `crates/gateway/tests/<suite>/main.rs`).
- **Prerequisites:** staged gateway + `.node` and `build:ts`, else "native module missing" / "missing build output". Leftover Remote-WSL gateways make `gateway.test.ts` fail with `busy`.
- **Drift tests (change both sides):** `catalog`, `resources-parity`, `pathclass-parity`, `l10n`, `manifest`, `layout-contract`, `webview-css-contract` tests; `gateway/tests/fixtures/eval-args.json`; `prompts/tests/render-cases.json`; `gateway/tests/protocol/prompt_catalogue.rs`; `bridge-contract.test.ts`.
- `exclusions.test.ts` bans, among others: spawning codex/claude, naming other editors, direct model API calls from the extension, proposed/private VS Code APIs, browser-runtime downloads, a second extension.
- **Test env:** always isolate with `CODEMCP_STATE_DIR`; `CODEMCP_LOCAL_HTTP=1` (endpoint is off by default; in-process tests set `Config::local_http_enabled`); shorten `CODEMCP_TRANSFER_DEADLINE_MS`/`CODEMCP_HOLDER_GRACE_MS` (~800); `CODEMCP_OPENAI_BASE_URL`, `CODEMCP_TELEGRAM_BASE_URL`, `CODEMCP_PROMPTS_ROOT`. Lock env mutation when spawning fakes.
- **Opt-in / skipped (check output; a silent pass is not green):** `CODEMCP_LIVE_QUICK_TUNNEL=1`, `CODEMCP_NET_TESTS=1` (grammars, live assets), `CODEMCP_BENCH=1`, `CODEMCP_CAMOUFOX_EXE` (browser cases), `CODEMCP_TEST_BUN` or Bun on PATH, `CODEMCP_REQUIRE_RUNTIMES=1`. Symlink/file-mode tests skip on Windows.
- **Camoufox cache:** `.local/camoufox-cache/` (`CODEMCP_ASSET_CACHE`) seeds harness runs; don't re-download per run.
- **Real-window visual checks** (Windows, not CI): `node integration-tests/visual/<approvals|oauth|eval|browser-hub|layout|plans|telegram|…>.mjs --out <dir>`; needs built `dist` and gateway.
- **Dev loop:** `node scripts/dev-ctl.mjs install-helper` once, then `windows|status|reload|activate|cycle`. Never add a production command, URI handler or setting for it; approval pages are never auto-answered.
- **Doubles only in tests:** `fake-telegram`, `codemcp_cf_tunnel::mock_edge` (self-consistency only), `extensions/codemcp/test/support` fake editor, gateway `tests/common`. Never mock success in product code.
- **Before committing:** `pnpm lint && pnpm typecheck && pnpm test` (+ `pnpm test:host` for extension/gateway changes). Changed output → update callers' tests. Keep `verify:vsix` green (scans for developer paths and credentials).

<!-- CODEGRAPH_START -->
## CodeGraph

In repositories indexed by CodeGraph (a `.codegraph/` directory exists at the repo root), reach for it BEFORE grep/find or reading files when you need to understand or locate code:

- **MCP tool** (when available): `codegraph_explore` answers most code questions in one call — the relevant symbols' verbatim source plus the call paths between them, including dynamic-dispatch hops grep can't follow. Name a file or symbol in the query to read its current line-numbered source. If it's listed but deferred, load it by name via tool search.
- **Shell** (always works): `codegraph explore "<symbol names or question>"` prints the same output.

If there is no `.codegraph/` directory, skip CodeGraph entirely — indexing is the user's decision.
<!-- CODEGRAPH_END -->
