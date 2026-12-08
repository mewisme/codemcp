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
VS Code SecretStorage on the local UI host and reach the gateway over local IPC; they are never put in argv, URLs, settings or logs (the `cloudflared` child receives its tunnel token through its own environment only).
`scripts/package.mjs` fails when a VSIX contains developer paths, source maps or secret-looking files.

## Compatibility rules

* `engines.vscode` is `^1.93.0`. Optional newer APIs are feature-detected inside a guard; they may throw, not just be undefined.
* Both extensions, the protocol package, the integration tests and the Cargo workspace share one version
  (`pnpm versions:check`, `pnpm versions:set <x.y.z>`); components refuse to talk across versions at runtime.
* Command ids are versioned (`codemcp.ws.v1.*`); never reuse an id for a new contract.
