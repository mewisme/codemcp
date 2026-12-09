# Verification record (internal candidate, version 0.1.0)

What was run, on what, and what came out. `passed`, `failed`, `not_run` and `environment_blocked` are kept apart; a row is `passed` only
when the command ran against this tree and exited 0. The commit and the VSIX checksums are in `dist-vsix/release-manifest.json`
(generated, not committed). The per-case view of the browser-agent work is `evidence-matrix.md`; the presentation's is `ui-refactor.md`.

Baseline before the operations, permission-mode and approval work: every row below was green at `825453e5` (Rust 276/275 tests, vitest 436/438, host suites, Remote-WSL). Machine: Windows 11 x64; WSL Debian 13 (git 2.47.3, Node 24, Rust 1.100.0) for Linux. Editors, all official Microsoft builds downloaded
by `@vscode/test-electron`: VS Code 1.147.0 (the oldest supported), Stable (1.149.1 earlier, 1.150.0 in the last remote run), Insiders 1.150.0. No other editor is supported or
tested (ADR-0034).

## Results (after the operations, permission-mode and approval work)

| Check | Command | Result |
| --- | --- | --- |
| Rust format, lint | `cargo fmt --all --check`, `cargo clippy --workspace --all-targets --locked -- -D warnings` | passed |
| Rust tests, Windows | `cargo test --workspace --locked` | passed: 58 test binaries, 299 tests, 0 failed, 1 ignored (network, opt-in) |
| Rust tests, Debian | same, in WSL, target directory outside the Windows mount | passed: 58 binaries, 298 tests, 0 failed, 1 ignored |
| TypeScript lint and types | `pnpm exec eslint .`, `pnpm exec tsc -b` | passed |
| TypeScript tests, Windows | `pnpm exec vitest run` | passed: 45 files, 565 tests, 5 skipped (opt-in network and benchmark tests, POSIX-only symlink and mode tests) |
| TypeScript tests, Debian | `pnpm exec vitest run` in WSL | passed: 45 files, 567 tests, 3 skipped |
| Host suites (real extension hosts) | `node integration-tests/run.mjs --versions 1.147.0,stable,insiders` | passed on all three: tools, chat tasks, views, hooks, tunnels, the Integrated Browser through real MCP calls, **permission modes and operations** (every mode against real tool calls, the audit of automatic calls, a real long-running process listed, blocking deactivation, stopped and confirmed by the process ending, Stop eligible & Deactivate) |
| Clean install of the package | `node integration-tests/smoke.mjs` (1.147.0, Stable, Insiders) | passed on all three: one CodeMCP extension, the Control Center opens as one tab, the gateway exits with the window |
| Remote - WSL | `node integration-tests/run-remote.mjs Debian <stable|insiders|1.147.0>` | passed on all three |
| In-editor presentation checks | `node integration-tests/visual/verify.mjs` on Stable, 1.147.0 and Insiders; with `--vsix` | 11 of 11 on each; 8 of 8 on the installed package (Quick Pick confirmations are driven in the real editor) |
| Operations, Permissions, stop, deactivation, approval detail | `node integration-tests/visual/operations.mjs` on Stable and Insiders | 7 of 7 on each; screenshots in `ui-evidence/operations/` |
| Two windows, one gateway | `node integration-tests/visual/multiwindow.mjs` | passed |
| Package content | `node scripts/verify-vsix.mjs` | passed: 2 packages (adds the approval-detail script and stylesheet to the required files) |
| Notices, versions, dependencies | `pnpm run verify:notices`, `versions:check`, `pnpm audit --prod`, `cargo deny check` | passed |
| Release manifest | `pnpm run release:manifest` | generated (checksums, SBOM, `publishedTo: []`, `signed: false`) |
| GitHub CI at the exact commit | `.github/workflows/vscode-ci.yml` | **not_run**: a push needs the owner's approval; macOS is therefore not exercised at all |
| macOS, arm64, Remote-SSH, Dev Containers, Codespaces | n/a | environment_blocked |
| Operations page in a remote window; stopping a debug session, browser session or chat task by clicking | n/a | not_run (unit and gateway tests only; see `operations-evidence.md`) |
| Real ChatGPT Web and Claude Chat login and chat | n/a | **UNVERIFIED** (human-only; never automated) |

## Findings fixed while verifying

- The internal caller id of the operations requests contained a character the envelope forbids, so the host never answered in a real window although every unit test passed; found by the real-window host suite and fixed.
- The Workspace view had one row too many for a short view (the Control Center link was clipped); operations and approvals share one row now.
- A process was shown with its command line; it is shown by program name only.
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

- A permission mode only chooses ask, auto or deny after authentication, scopes, Workspace Trust, ownership, validation, the per-call review and rate limits; a limited tunnel stays limited under Full Control; stopping work runs only from the holder's window; an approval whose detail cannot be shown completely is denied.

## Known limitations carried into the candidate

See `final-traceability.md`, `support-matrix.md`, `risks.md`, `owner-approval-checklist.md` and the limits at the end of `ui-refactor.md`.
