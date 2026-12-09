# Requirements traceability

Capability → implementation → verification, with an honest status. *Verified* means executed here; *partial* names the gap;
*deferred* was not built. Test locations are relative to the repository root.

The capabilities added after the first release candidate (code intelligence, verified edits, debug and tests, Git commits,
durable agents, knowledge, resources, reviews, experiments, UI) are traced in [audit/final-traceability.md](audit/final-traceability.md);
what ran is in [audit/verification.md](audit/verification.md) and the measurements in [audit/performance.md](audit/performance.md).

## Foundation

| Capability | Implementation | Verification | Status |
| --- | --- | --- | --- |
| Capability inventory, API compatibility, feasibility spikes | `docs/phase-0/*`, `spikes/`, `docs/adr/` | spike evidence files, matrices | verified |
| Monorepo, versioned protocol shared by TS and Rust, CI, per-platform VSIX | `Cargo.toml`, `packages/protocol`, `crates/protocol`, `scripts/`, `.github/workflows/vscode-ci.yml` | codec parity fixtures, `pnpm lint/typecheck/test`, package verification | verified |
| One extension with UI and workspace sides, in-process typed envelope | `extensions/codemcp`, ADR-0029 (supersedes ADR-0002) | single-extension checks in `verify-vsix`, `smoke.mjs`, host suites on 1.147.0, Stable and Insiders, Remote-WSL run | verified |
| Single active workspace per machine, generation-bound requests, no re-routing of stale requests | `crates/coordinator`, `crates/gateway` (`hub`, `conn`, `backend`) | coordinator/gateway/e2e suites incl. 100+ randomized races | verified |

## MCP and ingress

| Capability | Implementation | Verification | Status |
| --- | --- | --- | --- |
| Modern and legacy MCP, Tasks extension | `crates/mcp`, ADR-0014 | `crates/mcp/tests`, `crates/gateway/tests/{mcp_http,agents_http}.rs`, SDK and `rmcp` clients | verified |
| OpenAI Secure MCP Tunnel | `crates/openai-tunnel`, gateway `tunnel` | contract tests, gateway tests, host suite with a control-plane double | partial: real service not run |
| Cloudflare Named/Quick tunnels (embedded connector), Access JWT, OAuth route | `crates/cf-tunnel`, `crates/cloudflare`, gateway `cloudflare`/`origin`/`tunnel_http`, ADR-0040 | cf-tunnel unit + mock-Edge tests, access and gateway tests (`cloudflare`, `oauth_tunnel`) | partial: real Edge (Quick and Named) not run |
| Local MCP HTTP (default off, hot toggle) | gateway `local_http`, ADR-0040 | `crates/gateway/tests/{local_http,process}.rs` | verified |
| Scopes, rate limits, approvals, audit | `gateway/src/governance.rs`, UI `approvals.ts` | `crates/gateway/tests/{governance,detach}.rs`, UI tests | verified (modal click not automated) |

## Tools and intelligence

| Capability | Implementation | Verification | Status |
| --- | --- | --- | --- |
| Editor-native read/search/diagnostics/symbols/git/edit/write/delete/rename/run | `extensions/codemcp/src/workspace` | workspace unit tests, real-editor suites | verified |
| Skills, project context, memory (SQLite/FTS5) | `crates/memory`, `skills.ts`, `context.ts` | memory crate and workspace tests, real hosts | verified (no embeddings, no installer by design) |
| Chat tasks (ChatGPT Web, Claude Chat) with tasks, cancel, monitor, person-mediated | `crates/agents`, native `AgentEngine`, host tools, ADR-0031/0032 | engine tests, chain tests, host suites; real provider sites not tested | verified for the mechanics; provider sites unverified |
| Browser sessions (Integrated Browser, opt-in installed browser) and provider sign-in | `crates/browser`, `crates/gateway/src/providers.rs`, `extensions/codemcp/src/ui/integrated-browser.ts`, ADR-0030 | real Chrome, mock provider, host suites | partial: see support matrix for the editor matrix |

## Product, hardening, release

| Capability | Implementation | Verification | Status |
| --- | --- | --- | --- |
| Sidebar views, Control Center, diagnostics, settings | `extensions/codemcp/src/ui/{models,panels}.ts`, `extensions/codemcp/src/ui/presentation/`, `docs/ui.md` | unit tests, view-model tests, real VS Code Stable window screenshots ([ui-refactor.md](audit/ui-refactor.md)) | verified; no screen reader was run |
| Security audit, threat model, fixes | `docs/security.md` | independent audit, regression tests per finding, host-level impostor test | verified; residuals documented |
| Dependency and supply-chain checks | `deny.toml`, `pnpm audit`, SBOM | `cargo deny check` clean (one documented dev-only exception) | verified |
| No secrets or developer paths in artifacts | `scripts/verify-vsix.mjs`, build path remapping | passes for all packages | verified |
| Storage isolation, schema upgrades, backup/export, recovery | `docs/storage.md`, store code | upgrade/damage/contention tests | verified (memory damaged-file case untested) |
| Clean-install smoke without a Rust toolchain | `integration-tests/smoke.mjs` | passes on VS Code 1.147.0, Stable and Insiders (win32-x64); Remote-WSL run with the Linux packages | verified |
| Checksums, SBOM, manifest; no publication | `scripts/release.mjs`, `docs/release.md` | generated for the candidate | verified; **unsigned, unpublished** |
| Cross-platform builds (macOS, ARM64), Remote-SSH, Dev Containers | — | — | deferred: environment-blocked |

## Risk register resolution (foundation risks rated P0)

| Risk | Resolution evidence |
| --- | --- |
| R1 command-id collision / bridge hijack | Removed by design: there are no bridge commands (one extension, ADR-0029); the in-process envelope still carries the pairing proof; the host suites assert that no `codemcp.ws.*` command exists on 1.93.0 and stable |
| R2 companion not co-installed | removed by design: there is one extension (ADR-0029); clean-install smoke asserts exactly one CodeMCP extension |
| R3 two active leases / gateway owners | SQLite compare-and-set plus OS lock; cross-process and 100+ randomized race tests |
| R4 stale request executes in another workspace | Binding at admission and dispatch, host fence; `gateway/tests/{ipc,governance}.rs`, handoff e2e |
| R14 not an OS sandbox | Stated in README, `docs/security.md`, UI text; no sandbox claim anywhere |
| Control Center forms, Authentication and Settings pages | `extensions/codemcp/src/ui/forms/*`, `webview/forms.ts`, `presentation/{connections,settings}-page.ts`, ADR-0041 | `forms.test.ts`, `oauth-presentation.test.ts`, host suite (form messages), `integration-tests/visual/forms.mjs` (real window) | verified; real cloud / OAuth client authorization not run |
