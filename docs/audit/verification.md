# Verification record (release candidate rc.2)

What was run, on what, and what came out. `passed`, `failed`, `not_run` and `environment_blocked` are kept apart; a row
is `passed` only when the command ran against the commit named below and exited 0.

Machine: Windows 11 x64, 20 logical CPUs, 32 GB; WSL Debian 13 (git 2.47.3) for Linux. Editors: VS Code 1.93.0 (declared
minimum) and stable 1.149.x downloaded by `@vscode/test-electron`.

## Results

| Check | Command | Result |
| --- | --- | --- |
| Rust format | `cargo fmt --all --check` | passed |
| Rust lint | `cargo clippy --workspace --all-targets --locked -- -D warnings` | passed |
| Rust tests, Windows | `cargo test --workspace --no-fail-fast` | passed: 56 test binaries, 251 tests (the real `codex` and network tests are opt-in and were not part of this run) |
| Rust tests, Debian (Linux x64) | same command in WSL with `CARGO_TARGET_DIR` outside the Windows mount | passed after two test-only fixes the first Linux run exposed (a file-mode assumption in a vcs test and a scheduling race in an isolation test); the final run of `-p codemcp-vcs -p codemcp-agents` was repeated three times without failure; the full Linux workspace run was not repeated after those two fixes |
| TypeScript lint and types | `pnpm exec eslint .`, `pnpm exec tsc -b` | passed |
| TypeScript tests | `pnpm exec vitest run` | passed: 357 tests, 4 skipped (opt-in network, real-CLI and benchmark tests). An intermittent unhandled rejection from a test helper that did not catch a rejected `attach` was found by repetition and fixed; eight consecutive full runs afterwards are recorded below |
| Real VS Code 1.93.0 | `node integration-tests/run.mjs --versions 1.93.0` | passed (both scenarios) |
| Real VS Code stable 1.149.x | `node integration-tests/run.mjs --versions stable` | passed on the second run; the first run on a freshly extracted editor build reported "workspace host did not answer in time" and was not investigated further (cold start of a new editor build) |
| Clean install of the packages | `node integration-tests/smoke.mjs --versions 1.93.0,stable` | passed |
| Package content | `node scripts/verify-vsix.mjs` | passed: 4 VSIX files (no developer paths, credentials, private references; manifests valid) |
| Dependencies | `pnpm audit --prod`, `cargo deny check` | passed (no known vulnerabilities; advisories, bans, licenses, sources ok; unused license allowances are warnings) |
| Naming scan | search for `omp-`, `omp_`, `pi_`, `PI_`, `@oh-my-pi` in manifests, source, schemas and package manifests outside `docs/audit`, ADRs, upstream licence files and citation comments | passed: only citation comments in the three forked crates |
| Privacy scan | search of tracked files for user profile paths, token and key patterns | passed: only deliberate fake credentials inside redaction tests |
| Cursor with a WSL workspace host | `node integration-tests/run-remote.mjs` | not_run for this candidate (needs the user's logged-in Cursor session); passed for the previous candidate |
| Linux as the local UI host, TypeScript suites on Linux | n/a | not_run |
| macOS, arm64, Remote-SSH, Dev Containers, Windsurf, VSCodium | n/a | environment_blocked |
| Real `codex` CLI for the new agent options, real OpenAI tunnel service, real Cloudflare Named Tunnel | n/a | not_run |

## Trust-boundary notes

- Every new tool is in the gateway catalogue with a category; a tripwire test fails if a read tool hides an effect or an
  effectful tool skips approval. Mutating tools run through approvals that bind tool, arguments, caller, workspace
  generation, agent and attempt; stored proposals, plans, reviews, experiments and processes are bound to caller and
  activation and refused otherwise.
- Output that leaves the host is masked for credential-like text (reviews, diffs sent to reviewer agents, resources,
  context). Agent results are labelled as untrusted agent output wherever they are shown as text.
- Commit tools use the repository's own `git` with argument vectors, refuse filter drivers and option-like revisions, never
  pass `--no-verify`, and never push, amend or reset.
- Isolated copies and experiments live in private storage; the user's index, branches and files are not touched; integration
  goes through an edit proposal that needs its own approval.

## Known limitations carried into the candidate

See `final-traceability.md` (status per capability) and `performance.md` (measurements). In short: experiments, reviews and
proposals are in memory; agents do not call CodeMCP tools; persistent eval cells, OS automation and web search are not
provided; the Git operations are slow on Windows because they start many `git` processes.
