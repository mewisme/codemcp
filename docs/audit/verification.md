# Verification record (internal candidate, version 0.1.0)

What was run, on what, and what came out. `passed`, `failed`, `not_run` and `environment_blocked` are kept apart; a row is `passed` only
when the command ran against this tree and exited 0. The commit and the VSIX checksums are in `dist-vsix/release-manifest.json`
(generated, not committed). The per-case view of the browser-agent work is `evidence-matrix.md`; the presentation's is `ui-refactor.md`.

Machine: Windows 11 x64; WSL Debian 13 (git 2.47.3, Node 24, Rust 1.100.0) for Linux. Editors, all official Microsoft builds downloaded
by `@vscode/test-electron`: VS Code 1.147.0 (the oldest supported), Stable 1.149.1, Insiders 1.150.0. No other editor is supported or
tested (ADR-0034).

## Results

| Check | Command | Result |
| --- | --- | --- |
| Rust format | `cargo fmt --all --check` | passed |
| Rust lint | `cargo clippy --workspace --all-targets --locked -- -D warnings` | passed |
| Rust tests, Windows | `cargo test --workspace --locked` | passed: 57 test binaries, 276 tests, 0 failed, 1 ignored (network, opt-in). A first run failed one test (`idempotency_keys_make_retries_safe_…`: it counted the backend log before the second principal's turn had finished); the test now waits for both turns and passed 8 repeated runs and the full suite |
| Rust tests, Debian | same, in WSL, target directory outside the Windows mount | passed: 57 binaries, 275 tests, 0 failed, 1 ignored |
| TypeScript lint and types | `pnpm exec eslint .`, `pnpm exec tsc -b` | passed |
| TypeScript tests, Windows | `pnpm exec vitest run` | passed: 38 files, 436 tests, 5 skipped (opt-in network and benchmark tests, POSIX-only symlink and mode tests) |
| TypeScript tests, Debian | `pnpm install --frozen-lockfile`, `pnpm exec vitest run` in WSL | passed: 38 files, 438 tests, 3 skipped. One earlier Debian run failed 4 tests because a Remote-WSL server from a previous harness attempt still ran a gateway that held the default state directory (`busy`); the remote harness now stops the gateway it started |
| Host suites (real extension hosts) | `node integration-tests/run.mjs` (1.147.0, Stable, Insiders) | passed on all three: tools, chat tasks, views, hooks, tunnels, and the Integrated Browser through real MCP calls ("browser block ran: true via integrated"); the installed-browser path passed |
| Clean install of the package | `node integration-tests/smoke.mjs` (1.147.0, Stable, Insiders) | passed on all three: exactly one CodeMCP extension, installed from the VSIX, the Control Center opens as one tab, gateway exits with the window |
| Remote - WSL | `node integration-tests/run-remote.mjs Debian <stable|insiders|1.147.0>` | passed on all three: the Linux VSIX installed in that build's server, one CodeMCP extension, gateway and native module answer, the Control Center opens as one tab |
| In-editor presentation checks | `node integration-tests/visual/verify.mjs` on Stable, 1.147.0 and Insiders | passed 11 of 11 on each; with `--vsix` (the installed package) 8 of 8 |
| Two windows, one gateway | `node integration-tests/visual/multiwindow.mjs` | passed 3 of 3 |
| Screenshots | `node integration-tests/visual/capture.mjs` | taken; inspected; `docs/audit/ui-evidence/` |
| Package content | `node scripts/verify-vsix.mjs` | passed: 2 VSIX files (single extension; integrity record; notices; no developer paths, credentials, private references; no embedded renderer, runtime downloader or agent CLI; the Control Center script has no markup injection, evaluation or network access) |
| Upstream inventory and notices | `pnpm run verify:notices` | passed |
| Version lock | `pnpm run versions:check` | passed: `0.1.0` everywhere |
| Dependencies | `pnpm audit --prod`, `cargo deny check` | passed: no known vulnerabilities; advisories, bans, licenses, sources ok |
| Release manifest | `pnpm run release:manifest` | passed: checksums, CycloneDX SBOM, manifest with `publishedTo: []`, `signed: false` |
| Re-measured topology | `spikes/topology/run-wsl.mjs` on Stable 1.149.1 | one extension id runs in exactly one host per window (`evidence/topology-spike.md`) |
| Integrated Browser bisect | the host suite over VS Code 1.101.0 to 1.148.0 | first passes on 1.147.0; sets `engines.vscode` (`evidence/integrated-browser-spike.txt`) |
| GitHub CI at the exact commit | `.github/workflows/vscode-ci.yml` | **not_run**: a push needs the owner's approval; macOS is therefore not exercised at all |
| macOS, arm64, Remote-SSH, Dev Containers, Codespaces | n/a | environment_blocked |
| Browser sessions through a remote host | n/a | not_run |
| Real ChatGPT Web and Claude Chat login and chat | n/a | **UNVERIFIED** (human-only; never automated) |
| Real OpenAI tunnel service, real Cloudflare Named Tunnel | n/a | not_run |

## Findings fixed while verifying

- The remote harness drove a different editor's server; it now runs on official VS Code (Stable, Insiders or a version), starts the
  server of that build when needed and stops the gateway it started.
- A Rust test counted a backend log before the second task had finished (a race that showed under load).
- A flaky-looking "fetches while hidden" reading in the in-editor check was turned into the property it tests: no watcher is registered
  while nothing shows a fact; the counters now expose watchers and per-topic fetches.

## Trust-boundary notes

- Every tool is in the gateway catalogue with a category; a tripwire test fails if a read tool hides an effect or an effectful tool skips
  approval. Approvals bind tool, arguments, caller, workspace generation, agent and attempt.
- The Control Center is a renderer: four message kinds decoded strictly, a fixed action table, a strict CSP, text only. It cannot approve.
- A provider reply is untrusted text with no authority; no program or model API is used for chat tasks.
- Output that leaves the host is masked for credential-like text (also when a secret is split across chunks).
- Commit tools use the repository's own `git` with argument vectors, never pass `--no-verify`, and never push, amend or reset.

## Known limitations carried into the candidate

See `final-traceability.md`, `support-matrix.md`, `risks.md`, `owner-approval-checklist.md` and the limits at the end of `ui-refactor.md`.
