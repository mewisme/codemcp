# Evidence matrix (acceptance cases)

Statuses: **passed**, **failed**, **not_run** (could be run, was not), **environment_blocked** (needs a host, account or
person that is not available here). `UNVERIFIED` means a human must do it; automation never logs in to a provider. Commands and
totals are in `verification.md`; the commit under test and the VSIX checksums are in `dist-vsix/release-manifest.json`.

## Infrastructure and packaging

| Case | Status | Evidence |
| --- | --- | --- |
| S01 one extension manifest, one installed CodeMCP extension | passed | `integration-tests/host/suite-smoke.cjs` asserts exactly `["mewisme.codemcp"]` on clean profiles of VS Code 1.147.0, Stable and Insiders, and in the VS Code server in WSL |
| S02 one VSIX per target, no `extensionPack` | passed | `scripts/verify-vsix.mjs` (one file per target, no `extensionPack`/`extensionDependencies`), `exclusions.test.ts` |
| S03 gateway modes, OpenAI and Cloudflare untouched | passed | `crates/gateway/tests`, `crates/openai-tunnel/tests`, `crates/cloudflare/tests`; real Cloudflare Quick Tunnel; OpenAI against a local double |
| S04 one active workspace across windows, transfer fences in-flight calls | passed | `crates/coordinator/tests`, gateway IPC suites incl. randomized races, `integration-tests/test/agents-e2e.test.ts` (handoff interrupts tasks) |
| S05 remote filesystem, commands and native module reachable | partial | VS Code + WSL Debian run (`run-remote.mjs`, 1.147.0, Stable, Insiders); SSH and Dev Containers environment_blocked |
| S06 restart, executable disappearance, reload fail closed | partial | supervisor and runtime tests; gateway restart in the host suite; editor crash not injected |
| S07 untrusted workspace never executes disallowed tools | passed | `extensions/codemcp/test/host.test.ts`, host suites run with trust enabled and disabled where applicable |
| S08 version `0.1.0` coherent | passed | `pnpm run versions:check` (manifests, `Cargo.toml`, `Cargo.lock` first-party crates), `release-manifest.json` |

## Browser adapters

| Case | Status | Evidence |
| --- | --- | --- |
| B01 Integrated Browser through `editor-browser` where supported | passed on VS Code 1.147.0, Stable 1.149.1 and Insiders; Unavailable (correctly reported) on 1.100.0, below the supported baseline | host suites on 1.100.0, 1.147.0, Stable and Insiders, `docs/audit/evidence/integrated-browser-spike.txt`; a browser session through a remote host not_run |
| B02 CDP proxy handshake conditional, Unavailable when missing | passed | `crates/gateway/tests/browser_http.rs`, `extensions/codemcp/test/integrated-browser.test.ts`, the 1.100.0 host run (below the baseline) |
| B03 owned tabs only, no adoption of existing tabs | passed | `crates/browser/tests/real_browser.rs::the_integrated_backend_owns_only_the_tab_it_opened_and_never_adopts_existing_ones` |
| B04 default Integrated, no silent external launch | passed | `browser_http.rs::by_default_the_integrated_browser_is_used_and_nothing_else_is_ever_started` |
| B05 no embedded renderer or Webview browser in source or VSIX | passed | `exclusions.test.ts` (source), `verify-vsix` pattern scan of every packaged file |
| B06 Integrated unavailable never triggers a renderer, a download or an unopted installed browser | passed | `browser_http.rs::without_a_usable_browser_only_browser_tools_fail_and_say_why`, `exclusions.test.ts` |
| B07 installed-browser discovery, probe and labelling | partial | `crates/browser/tests/discovery.rs` (labelled fake), real Chrome on Windows; Linux and macOS real browsers not_run |
| B08 external off means no launch; selected browser only after consent | passed | `real_browser.rs::installed_browsers_are_off_until_the_user_turns_them_on_and_picks_one`, `browser_http.rs::the_user_discovers_probes_enables_and_selects_an_installed_browser`, `browser-settings.test.ts`, host suite |
| B09 actions fenced across handoff, approval wait and cancellation | passed | `real_browser.rs` (handoff stops the next effect; closing cancels queued operations), `browser_http.rs` (new activation closes sessions, denied open starts nothing) |
| B10 no public debug port, no credential-bearing logs | passed | `cdp.rs` loopback-only rule and test; `verify-vsix` credential scan; sanitized errors tested |

## Provider auth and chat

| Case | Status | Evidence |
| --- | --- | --- |
| A01 Login opens the provider's origin | passed against the mock origin; real site UNVERIFIED | `providers_http.rs`; provider registry pins `https://chatgpt.com` and `https://claude.ai` |
| A02 the person handles login, MFA, passkey, CAPTCHA; nothing types secrets | passed (no code path types into a provider page); real login UNVERIFIED | `providers_http.rs::challenges_and_closed_tabs_are_reported_honestly...`, password refusal in `real_browser.rs` |
| A03 positive in-context verification | passed against the mock; real site UNVERIFIED | `providers_http.rs::sign_in_is_verified_in_context...` |
| A04 closing the tab keeps the profile, not task authority | passed | `real_browser.rs::a_provider_profile_persists_across_sessions...`, `providers_http.rs` |
| A05 no browser opened by an idle status check | passed | `providers_http.rs` (`list`/status never open a browser; verify reads the open tab only) |
| A06 no supported probe means `unknown_stale` with a time | passed | `providers_http.rs::reading_the_page_can_be_switched_off_and_then_nothing_is_read` |
| A07 Temporary Chat / Incognito confirmed before any message | passed against the mock; real sites UNVERIFIED | `providers_http.rs::a_task_chat_needs_a_signed_in_profile_and_shows_the_privacy_mode...`, `task-flow.test.ts` |
| A08 privacy mode unavailable means stop and ask for explicit ordinary-chat consent | passed | `task-flow.test.ts`, `providers_http.rs` (`allowRegular` recorded) |
| A09 provider output automation only where permitted and tested | passed (nothing is automated: both providers are `blocked_by_terms`) | `docs/provider-terms.md`, `conversation.rs::unattended_use_is_blocked...`, `agents.test.ts` |
| A10 expiry, rate limit, UI drift, duplicate message, browser crash | partial | expiry, drift (challenge/closed tab) and crash against the mock; rate limit and duplicate message are not applicable to a flow where the person sends |
| A11 chat output is untrusted and cannot invoke shell, write or Git | passed | `conversation.rs` (provenance, `authority: none`), `agents.test.ts`, `exclusions.test.ts` |
| A12 browser agents only: no Codex/Claude CLI | passed | `conversation.rs::the_engine_and_its_backends_never_start_a_program` (source scan), decoy `codex`/`claude` programs on PATH in `agents.test.ts`, `exclusions.test.ts`, `verify-vsix` pattern scan |

## Prior hard-audit findings

| Case | Status | Evidence |
| --- | --- | --- |
| H01 whole-file approved content unchanged between plan and commit | passed | `gitops.test.ts` ("refuses content that changed after the plan...", mode change on POSIX, hooks that change content) |
| H02 index updated concurrently keeps unrelated staged content | passed | `gitops.test.ts` ("never overwrites a change another Git client made to the index...", "leaves the index alone while another process holds its lock") |
| H03 hooks and alternate-index failures report the right partial outcomes | passed | `gitops.test.ts` (failing hook, later group fails, hook changing the commit) |
| H04 rename and rewrite symlink escapes refused at prepare and apply | passed (symlink cases on POSIX; skipped on Windows where links need privileges, run on Debian) | `catalog.test.ts` ("edit containment...") on Windows and Debian |
| H05 dirty buffer versions checked at the point of write | passed | `expectedVersion` checks in `editor.ts`, `catalog.test.ts` stale-buffer cases; real editors only through host suites |
| H06 a refused or partial multi-file save is reported, never success | passed | `catalog.test.ts` (`applied_partially_saved`, `applied_not_saved`, `applied_unverified`); agent integration removed |
| H07 browser admission and audit complete despite a dropped caller | passed | `crates/gateway/tests/detach.rs`, `browser_http.rs` |
| H08 test evidence needs a finished passing run of the same tree | passed | `gitops.test.ts` ("accepts only finished, passing test runs of the content being committed") |
| H09 profile cookies and credentials never leak across providers or to logs and MCP | passed | `providers_http.rs::providers_do_not_share_profiles...`, `real_browser.rs`, `verify-vsix` |
| H10 existing AST, memory, MCP, tunnel and editor suites | passed | full Rust and TypeScript suites (`verification.md`) |

## Baseline CI red cases

| Case | Status | Evidence |
| --- | --- | --- |
| Windows `gitops.test.ts` timeouts and `EBUSY` | fixed by root cause locally; GitHub run **not_run** | each test used to start six Git processes to rebuild its repository and each apply started dozens more; the repository is now copied from a seeded template, `snapshot` starts 2 Git processes instead of 4, removal retries, and the suite states its per-test limit; the suite passes on Windows and Debian |
| macOS `cancel_and_timeout_kill_the_whole_process_tree` | removed with the CLI backend; tree-kill coverage stays in `runner.test.ts` (Windows and Debian); macOS **not_run** | the test file no longer exists |
| Ubuntu Vitest `SIGBUS` in `native-real.test.ts` | cause identified and fixed; GitHub run **not_run** | a test mapped a deliberately truncated copy of the real library, which kills the process on Linux; the loader now rejects a binary that does not match its integrity record before it is mapped, the copy is staged through a temporary name, and the test proves the damaged file never reaches the loader; the full suite passes on Debian |
| Full CI re-run on the new HEAD | **not_run** | needs a push, which requires the owner's approval |
