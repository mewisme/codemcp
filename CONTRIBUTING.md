# Contributing

* Work on the `vscode` branch; do not change `main` (it holds the unrelated Go product).
* Conventional Commits with a component scope (`gateway`, `mcp`, `coordinator`, `workspace`, `ui`, `tunnel`, ...);
  describe what the diff changes. One logical change per commit, tests with the code.
* Before committing: `pnpm lint && pnpm typecheck && pnpm test` (and `pnpm test:host` for extension changes).

## Build prerequisites

Rust (stable, edition 2024), Node with pnpm, and **CMake**: structural search loads WebAssembly grammars through wasmtime,
whose C API is built with CMake. `cargo build` fails early with "failed to spawn `cmake`" when it is missing. The
`wasm` feature of `codemcp-ast` can be turned off to build without it; languages whose grammar is not linked then
report their grammar as invalid.

## No secrets, no local data

Never commit tunnel keys, tokens, credentials, personal paths, logs or fixtures taken from real projects. Secrets live in
VS Code SecretStorage on the local UI host and reach the gateway over local IPC; they are never put in argv, URLs, settings or logs (the Cloudflare tunnel token lives in the gateway's memory only).
`scripts/package.mjs` fails when a VSIX contains developer paths, source maps or secret-looking files.

## Compatibility rules

* CodeMCP supports **Microsoft Visual Studio Code only** (Stable and Insiders). Do not add code, tests or documentation for Cursor, Windsurf, VSCodium or other derived editors, and do not add editor-brand detection.
* `engines.vscode` is `^1.147.0`. A proposed API is never required; anything newer than the pinned `@types/vscode` is feature-detected inside a guard (members may throw, not just be undefined).
* The extension, the protocol package, the integration tests and the Cargo workspace share one version
  (`pnpm versions:check`, `pnpm versions:set <x.y.z>`); components refuse to talk across versions at runtime.
* There are no extension commands between the UI side and the workspace side (they are one extension); hidden test hooks `_codemcp.*` exist only outside Production mode.

## Testing

* `pnpm test` runs vitest and `cargo test --workspace`; `pnpm test:host` runs the suites inside real VS Code (1.147.0, Stable and Insiders).
* After a Rust change run `node scripts/build-native.mjs --debug` before vitest or the host suites; after a TypeScript change run `pnpm build:ts`. A stale gateway shows up as "unknown method".
* New envelope fields go into both `crates/protocol` and `packages/protocol`; the native module validates frames too, so run the host suite, not only vitest.
* Opt-in real runs skip silently or print SKIPPED when unset: `CODEMCP_NET_TESTS=1` (grammar downloads), `CODEMCP_BENCH=1` (benchmarks), `CODEMCP_LIVE_QUICK_TUNNEL=1` (a real Cloudflare Quick Tunnel). Browser tests skip without Chrome, Edge or Chromium.
* Give each test gateway its own `CODEMCP_STATE_DIR`; one gateway owns a state directory.

## Documentation

* Documentation is Markdown under `docs/`, indexed by [docs/README.md](docs/README.md). Add a new page to that index and link to it from the page that introduces it; keep the root README short and move detail into `docs/`.
* Write professional technical English. Use sentence-case headings, one `#` title per file, and relative links to files and anchors.
* Annotate every fenced code block with a language (`sh`, `json`, `ts`, `rust`, `mermaid`, `text`). Use placeholders such as `<port>` and `<token>`; never real credentials, hostnames, usernames or absolute local paths.
* Terminology: *CodeMCP* is the extension and its runtime; the *gateway* is the Rust process; an *MCP client* is a caller; a *chat task* is the workflow the person carries out by hand.
* State only what the source, tests or recorded verification support. Mark anything unverified as such, as [docs/support-matrix.md](docs/support-matrix.md) does, and never describe experimental or unrun behavior as production-ready.
* Screenshots live under `docs/audit/ui-evidence/`, are named `NN-subject-theme-WxH.png`, and need meaningful alt text.
* A decision with lasting consequences gets an ADR in `docs/adr/` (`Status:` line, Context, Decision, Consequences, Alternatives).
* User-visible changes go into [CHANGELOG.md](CHANGELOG.md).
