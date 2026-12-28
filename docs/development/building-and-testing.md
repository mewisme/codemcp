# Building and testing

**Language:** English · [Tiếng Việt](../vi/development/building-and-testing.md).

## Toolchain

| Tool | Version | Notes |
| --- | --- | --- |
| Node.js | 22 or newer | |
| pnpm | the version in `packageManager` | |
| Rust | 1.101.0 (`rust-toolchain.toml`) | edition 2024, MSRV 1.101 |
| CMake | any recent | on `PATH`; structural search loads WebAssembly grammars through wasmtime, whose C API is built with CMake. Without it `cargo build` fails with "failed to spawn `cmake`". The `wasm` feature of `codemcp-ast` can be turned off, after which languages whose grammar is not linked report their grammar as invalid |
| VS Code | 1.82.0 or newer | only for host tests; they download the editors they need |

`cargo deny` is needed only for `pnpm audit`.

## Repository layout

| Path | Contents |
| --- | --- |
| `crates/` | Rust workspace: `protocol`, `mcp` (dispatcher), `coordinator` (lease and journal), `gateway`, `native-workspace` (NAPI module), `openai-tunnel`, `cf-tunnel` (embedded Cloudflare connector, `mock-edge` feature for tests), `cloudflare` (Access JWT verification), `oauth`, `browser`, `llm-api` (model protocols), `agent-runtime` (the loop of a subagent), `memory`, `ast`, `edit`, `diff`, `vcs` and more |
| `extensions/codemcp` | The VS Code extension: `src/ui` (UI side), `src/workspace` (workspace side and tool catalogue), `webview/`, `l10n/` |
| `packages/protocol` | TypeScript twin of the protocol crate |
| `integration-tests` | End-to-end vitest suites, real VS Code host suites, smoke and remote runners, visual capture |
| `scripts/` | Build, bundle, package, verify, release and version-sync tooling |
| `docs/` | This documentation |

## Commands

```sh
pnpm install --frozen-lockfile
pnpm build                      # release Rust (build paths remapped) + TypeScript bundles
node scripts/build-native.mjs --debug   # faster Rust build; stages the gateway and native module into the extension
node scripts/build-native.mjs --container   # release Rust as shipped; on Linux it compiles in a glibc 2.17 image (needs Docker)
pnpm build:ts                   # tsc -b + esbuild bundle
pnpm lint                       # eslint, rustfmt check, clippy -D warnings
pnpm typecheck                  # tsc -b, and no Node API newer than 18.15 in the extension host
pnpm test                       # vitest + cargo test --workspace
pnpm test:host                  # real VS Code: 1.82.0 (oldest supported), Stable, Insiders
node integration-tests/smoke.mjs        # clean install of dist-vsix/*.vsix, no Rust on PATH
node integration-tests/run-remote.mjs <wsl-distro> [stable|insiders|x.y.z]   # Remote - WSL with the linux-x64 VSIX
pnpm package                    # per-platform VSIX into dist-vsix/
pnpm verify:vsix                # scan packages for developer paths, credentials, missing licences, binaries that need too new a system
pnpm audit                      # pnpm audit --prod + cargo deny check
```

After any Rust change rebuild the native pieces before running vitest or the host suites; after TypeScript changes run
`pnpm build:ts`. A stale gateway shows up as "unknown method". On Linux build in a directory outside a Windows mount
(`CARGO_TARGET_DIR`). A plain `pnpm build` on Linux makes binaries for machines with the same or a newer glibc, which
`verify:vsix` refuses to pass as a release.

## Test layers

| Layer | Where | Notes |
| --- | --- | --- |
| Rust | `cargo test --workspace` (per-crate `tests/`) | |
| TypeScript | `vitest` over `packages/*/test`, `extensions/*/test`, `integration-tests/test` | needs the staged gateway and `.node` file and the bundles, otherwise `beforeAll` fails |
| Host | `integration-tests/host/suite-*.cjs` through `pnpm test:host` | runs inside real VS Code |
| Smoke and remote | `integration-tests/smoke.mjs`, `run-remote.mjs` | clean install; Remote - WSL |
| Real window | `integration-tests/visual/{approvals,oauth,eval}.mjs --out <dir>` | a real desktop VS Code on Windows driven over DevTools: approval and consent pages, previews, nested `execute` approvals, kernels and the Runtimes & Assets page; not run in CI |

Rules for tests:

- Give each test gateway its own `CODEMCP_STATE_DIR`; one gateway owns a state directory. Shorten
  `CODEMCP_TRANSFER_DEADLINE_MS` and `CODEMCP_HOLDER_GRACE_MS` for end-to-end tests.
- The gateway starts with the local HTTP endpoint off. Tests that read `mcp-endpoint.json` set `Config::local_http_enabled`
  (`CODEMCP_LOCAL_HTTP=1` for spawned binaries).
- Doubles are labelled: the `mock-edge` Cloudflare Edge (proves self-consistency, not compatibility with
  the real Edge), `fake-editor`, scripted backends. Product code never mocks success.
- The eval tests run real kernels: Python from the machine and a Bun binary found through `CODEMCP_TEST_BUN` or `PATH` (the
  product itself never reads `PATH`; it provisions Bun through the Asset Manager). Without them those tests skip, unless
  `CODEMCP_REQUIRE_RUNTIMES=1` is set, which CI does so a missing runtime fails instead.
- Opt-in real runs print `SKIPPED` or pass silently when unset: `CODEMCP_NET_TESTS=1` (grammar downloads and the real Bun release),
  `CODEMCP_BENCH=1` (benchmarks), `CODEMCP_LIVE_QUICK_TUNNEL=1` (a real Cloudflare Quick Tunnel). Browser tests skip without
  Camoufox (`CODEMCP_CAMOUFOX_EXE`). `CODEMCP_NET_TESTS=1 pnpm exec vitest run extensions/codemcp/test/assets-camoufox-live.test.ts`
  installs Camoufox and runs every Rust browser test on it (also the advisory `Live browser` CI job); symlink and file-mode tests skip where the platform cannot create them.
- Run timing-sensitive tests repeatedly and assert real properties, not exact ordering of concurrent starts.

## Dev loop in your own Stable (agent-driven reload)

`scripts/dev-ctl.mjs` lets a script (or the coding agent) build, install, reload a real VS Code window and make its
workspace the active CodeMCP workspace without anybody clicking. It uses your real Stable, so settings and SecretStorage
are the real ones. It needs a helper extension, `integration-tests/dev-control` (`codemcp-dev.dev-control`),
that is **never packaged** (`scripts/vsix-policy.mjs` fails `verify:vsix` on it).

```sh
node scripts/dev-ctl.mjs install-helper      # once: packages + installs the helper, creates the `enabled` flag; reload the window once
node scripts/dev-ctl.mjs windows             # live windows and their folders
node scripts/dev-ctl.mjs activate --open     # activate the window of --folder (default: cwd); opens one when none has that folder
node scripts/dev-ctl.mjs reload [--force]    # refused while anybody's execute sessions or subagents run, unless --force
node scripts/dev-ctl.mjs cycle [--skip-build] # build debug + package, stop the gateway, install the VSIX, reload, activate, verify
node scripts/dev-ctl.mjs disable             # helper goes inert (removes the flag)
```

Rules: the helper does nothing unless `<control dir>/enabled` exists (`%LOCALAPPDATA%\CodeMCP\dev-control`, or
`~/.local/state/codemcp/dev-control`; override with `CODEMCP_DEV_CONTROL`). Commands are files in that per-user directory, limited
to `reload`, `activate`, `reconcile` and `status`, consumed before they run and ignored after 30 s. Activation is the normal
handoff (`codemcp.activateHere`): a blocked lease or a handoff that does not settle is reported, never forced, and approval
pages are never answered. Verification goes through the gateway's loopback MCP endpoint, so the local HTTP endpoint must be on.
`CODEMCP_DEV_CODE` points to the `code`/`code.cmd` of the editor to drive (default: the standard Stable location). Windows opened
over Remote are not covered.

`reload` and `cycle` look for work of every client, not only their own. They also refuse when they cannot find out: the local HTTP
endpoint is off, the gateway answers with an error, or the helper in the window is older than the script (run `install-helper` again and
reload the window). `cycle` stops only the gateway of the extension installed in that editor, never one of a test run.

## Development browser

Camoufox is the only browser engine, for development and for live tests. Never script a login, and never read, print or commit
cookies or tokens from a profile. `<repo>/.local/chrome/` is a leftover of the removed Chrome path; nothing reads or deletes it.

Harnesses that provision Camoufox (`integration-tests/visual/*.mjs`, `integration-tests/run.mjs`, the live Asset Manager test) keep the verified
archive in `<repo>/.local/camoufox-cache/` (gitignored; override with `CODEMCP_ASSET_CACHE`), so only the first run downloads it. The Asset
Manager hashes a cached archive against the digest GitHub published before it installs it. The variable is unset in production.

### Manual live checks

`scripts/live-oauth.mjs <https-origin>` runs a generic OAuth client (dynamic registration and PKCE) against a real HTTPS MCP origin and prints sanitized results only; you approve the consent in the editor. It does not run in CI.

## Cargo build cache

```sh
pnpm cache:stats [--json]                    # read-only: size, free space, largest profiles and crates
pnpm cache:prune:dry-run [--json]            # lists what would be removed, why, and a plan id
pnpm cache:prune --plan <id> [--json]        # removes exactly the reviewed plan
pnpm cache:clean -p <package> [--profile <name>]   # cargo clean for a chosen package and/or profile
```

Sizes are advice only: below 30 GiB keep the cache, 30–50 GiB is reported, above 50 GiB selective pruning is proposed,
above 80 GiB review it before large builds. Nothing runs automatically (no hook or scheduled job), so there is nothing
to switch off.

`cache:prune` removes only what `cargo metadata` proves obsolete: build units of workspace packages whose target (for
example a merged integration test) no longer exists, and incremental directories of crates that no current target has.
Older builds of targets that still exist cannot be told apart safely, so they are reported and kept, as are registries,
shared caches, hot incremental state and release artifacts. It refuses while `cargo` or `rustc` is running (close
rust-analyzer checks too), when the target directory is not `<repo>/target` (a redirected or shared directory has unclear
ownership), on an unknown directory layout, and for paths that are links or junctions, hold unexpected files or files
tracked by git. If anything changed since the dry run, the plan id no longer matches and nothing is removed.

`cache:clean` needs an explicit selection, shows Cargo's own dry run and the directory it will clean, and asks you to
type the command back; it never runs a full `cargo clean`. Like prune, it refuses a target directory other than
`<repo>/target` (for example one set by `CARGO_TARGET_DIR` or `build.target-dir`); for such a directory run
`cargo clean -p <package>` yourself.

Recovery: everything removed is build output, so the next `cargo build` or `cargo test` recreates what it needs. If a
prune is interrupted (or a file is in use), run the dry run again: the leftover `*.codemcp-trash` directory is listed and
finished by the next prune.

### Debug info in test builds

Dev and test builds keep line tables (`debug = "line-tables-only"` in `.cargo/config.toml`), so backtraces name files
and lines. Both alternatives are per command, with an environment variable; nothing needs editing:

- Full symbols for a debugger: `CARGO_PROFILE_TEST_DEBUG=2 cargo test -p codemcp-gateway --test runtime` (for the
  gateway and the native module, `CARGO_PROFILE_DEV_DEBUG=2`). Expect much larger `.pdb` files.
- No debug info: `CARGO_PROFILE_TEST_DEBUG=0`. On Windows this relinked the gateway test binaries about 15% faster
  and made a cold test build about 0.9 GiB smaller, but backtraces lose file and line, so it is not the default.

Changing the value rebuilds the workspace crates once, and again when you switch back.

## Versions and protocol

The extension, the protocol packages, the integration tests and the Cargo workspace share one version
(`pnpm versions:check`, `pnpm versions:set <x.y.z>`). Components refuse to talk across versions at runtime. A new envelope
field must be added to both `crates/protocol` and `packages/protocol`; the native module also validates frames, so run the
host suite and not only vitest.

## Conventions

- Rust: `max_width = 100`, `unsafe_code = "deny"` (scoped exceptions carry a `// SAFETY:` comment), public items documented,
  wire fields `camelCase` with `deny_unknown_fields`. Release builds use `panic = "abort"`: return errors, do not panic.
- TypeScript: `strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`; ESLint bans `any`, `==` and `console` in
  sources. Tools never import `vscode` directly; they use `ToolCtx`.
- Adding a tool: `ToolDef` in `crates/gateway/src/tools.rs` (the category decides approval), summary and grant rules in
  `governance.rs`, the implementation in `extensions/codemcp/src/workspace/catalog.ts` with the same category (a parity test
  fails on drift), and an entry in [tools](../reference/tools.md).
- User-visible text goes through `t("area.scope.slug", { name })` (keys of `extensions/codemcp/l10n/en.json`, flat and dotted;
  `web.*` for the Webview pages); every key needs an English and a Vietnamese entry in `l10n/en.json` and `l10n/vi.json`.
  Plurals use `_one`/`_other` keys called with `count`. Run `node scripts/check-l10n.mjs --write` after editing a catalog
  (it sorts them and regenerates `src/i18n-messages.gen.ts`), and `node scripts/check-l10n.mjs` must pass.
