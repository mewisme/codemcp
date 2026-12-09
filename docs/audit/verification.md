# Verification record (internal candidate, version 0.1.0)

What was run, on what, and what came out. `passed`, `failed`, `not_run` and `environment_blocked` are kept apart; a row is
`passed` only when the command ran against this tree and exited 0. The commit and the VSIX checksums are in
`dist-vsix/release-manifest.json` (generated, not committed). The per-case view is `evidence-matrix.md`.

Machine: Windows 11 x64, WSL Debian 13 (git 2.47.3, Node 24, Rust 1.100.0) for Linux. Editors: VS Code 1.93.0 (declared minimum)
and stable 1.149.1 downloaded by `@vscode/test-electron`; Cursor 1.147.0 for the Remote-WSL run.

## Results

| Check | Command | Result |
| --- | --- | --- |
| Rust format | `cargo fmt --all --check` | passed |
| Rust lint | `cargo clippy --workspace --all-targets --locked -- -D warnings` | passed |
| Rust tests, Windows | `cargo test --workspace --locked` | passed: 57 test binaries, 276 tests, 0 failed, 1 ignored (network, opt-in) |
| Rust tests, Debian | same, in WSL with the target directory outside the Windows mount | passed: 57 binaries, 275 tests, 0 failed, 1 ignored |
| TypeScript lint and types | `pnpm exec eslint .`, `pnpm exec tsc -b` | passed |
| TypeScript tests, Windows | `pnpm exec vitest run`, three consecutive runs | passed each time: 35 files, 397 tests, 5 skipped (opt-in network and benchmark tests, and POSIX-only symlink and mode tests) |
| TypeScript tests, Debian | `pnpm install --frozen-lockfile`, `pnpm exec vitest run` in WSL | passed: 35 files, 399 tests, 3 skipped (the POSIX-only tests run here, including `native-real.test.ts` and `gitops.test.ts`) |
| Real VS Code 1.93.0 | `node integration-tests/run.mjs --versions 1.93.0,stable` | passed; Integrated Browser **Unavailable** as designed; installed-browser path passed |
| Real VS Code stable 1.149.1 | same command | passed; Integrated Browser ran end to end through real MCP calls |
| Clean install of the packages | `node integration-tests/smoke.mjs --versions 1.93.0,stable` | passed: exactly one CodeMCP extension, installed from the VSIX, gateway exits with the window |
| Remote-WSL | `node integration-tests/run-remote.mjs <Cursor> Debian cursor` | passed (twice in a row): the Linux VSIX in the Cursor server inside WSL, one CodeMCP extension, gateway and native module answer. A first attempt failed because the server's extension registry still listed a version the harness had deleted; the harness now clears that registry |
| Package content | `node scripts/verify-vsix.mjs` | passed: 2 VSIX files (one per target; single extension; integrity record matches; notices present; no developer paths, credentials, private references; no embedded renderer, runtime downloader or agent CLI) |
| Upstream inventory and notices | `pnpm run verify:notices` | passed |
| Version lock | `pnpm run versions:check` | passed: `0.1.0` in every manifest, `Cargo.toml` and the first-party `Cargo.lock` entries |
| Dependencies | `pnpm audit --prod`, `cargo deny check` | passed: no known vulnerabilities; advisories, bans, licenses, sources ok (one unused-licence-allowance warning) |
| Release manifest | `pnpm run release:manifest` | passed: checksums, CycloneDX SBOM (389 Rust crates), manifest with `publishedTo: []`, `signed: false` |
| Benchmarks | `CODEMCP_BENCH=1 vitest run extensions/codemcp/test/bench.test.ts`, Git start counts with a shim | see `performance.md` |
| GitHub CI at the exact commit | `.github/workflows/vscode-ci.yml` | **not_run**: a push needs the owner's approval |
| macOS, arm64, Remote-SSH, Dev Containers, Windsurf, VSCodium, Insiders | n/a | environment_blocked |
| Real ChatGPT Web and Claude Chat login and chat | n/a | **UNVERIFIED** (human-only; never automated) |
| Integrated Browser on Cursor Remote-WSL | n/a | inconclusive |
| Real OpenAI tunnel service, real Cloudflare Named Tunnel | n/a | not_run |

## Findings fixed while verifying

- Packaging gained an integrity record for the native module, and the loader rejects a binary that does not match it before
  mapping it (the Linux `SIGBUS`).
- A Linux-only test left a file that a later test counted; the Remote-WSL harness did not clear the server's registry.
- The settings command filtered on the id of the removed UI extension.

## Trust-boundary notes

- Every tool is in the gateway catalogue with a category; a tripwire test fails if a read tool hides an effect or an effectful
  tool skips approval. Approvals bind tool, arguments, caller, workspace generation, agent and attempt; stored proposals, plans,
  reviews, experiments and processes are bound to caller and activation and refused otherwise.
- A provider reply is untrusted text with no authority; no program or model API is used for chat tasks.
- Output that leaves the host is masked for credential-like text (also when a secret is split across chunks).
- Commit tools use the repository's own `git` with argument vectors, never pass `--no-verify`, and never push, amend or reset.

## Known limitations carried into the candidate

See `final-traceability.md` (status per capability), `support-matrix.md`, `risks.md` and `owner-approval-checklist.md`.
