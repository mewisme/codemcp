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
| UI extension + workspace extension split with typed bridge | `extensions/ui`, `extensions/workspace`, ADR-0002 | bridge contract tests; real hosts incl. WSL | verified |
| Single active workspace per machine, generation-bound requests, no re-routing of stale requests | `crates/coordinator`, `crates/gateway` (`hub`, `conn`, `backend`) | coordinator/gateway/e2e suites incl. 100+ randomized races | verified |

## MCP and ingress

| Capability | Implementation | Verification | Status |
| --- | --- | --- | --- |
| Modern and legacy MCP, Tasks extension | `crates/mcp`, ADR-0014 | `crates/mcp/tests`, `crates/gateway/tests/{mcp_http,agents_http}.rs`, SDK and `rmcp` clients | verified |
| OpenAI Secure MCP Tunnel | `crates/openai-tunnel`, gateway `tunnel` | contract tests, gateway tests, host suite with a control-plane double | partial: real service not run |
| Cloudflare Named/Quick tunnels, Access JWT | `crates/cloudflare`, gateway `cloudflare`/`origin` | access, process and gateway tests; real Quick Tunnel | partial: real Named Tunnel/Access not run |
| Scopes, rate limits, approvals, audit | `gateway/src/governance.rs`, UI `approvals.ts` | `crates/gateway/tests/{governance,detach}.rs`, UI tests | verified (modal click not automated) |

## Tools and intelligence

| Capability | Implementation | Verification | Status |
| --- | --- | --- | --- |
| Editor-native read/search/diagnostics/symbols/git/edit/write/delete/rename/run | `extensions/workspace/src` | workspace unit tests, real-editor suites | verified |
| Skills, project context, memory (SQLite/FTS5) | `crates/memory`, `skills.ts`, `context.ts` | memory crate and workspace tests, real hosts | verified (no embeddings, no installer by design) |
| Agents with tasks, claims, cancel, monitor | `crates/agents`, native `AgentEngine`, host tools | engine/process tests, real `codex`, chain tests, hosts | verified for `codex`; `claude` deferred |
| Browser sessions | `crates/browser`, gateway tools | real headless Edge, gateway and host tests | partial: Windows+Edge only; Integrated Browser unsupported (documented) |

## Product, hardening, release

| Capability | Implementation | Verification | Status |
| --- | --- | --- | --- |
| Native management views, diagnostics, settings | `extensions/ui/src/{models,panels}.ts`, `docs/ui.md` | unit tests, real-editor view-model checks | partial: no screenshots/contrast/screen-reader measurement; no Webviews |
| Security audit, threat model, fixes | `docs/security.md` | independent audit, regression tests per finding, host-level impostor test | verified; residuals documented |
| Dependency and supply-chain checks | `deny.toml`, `pnpm audit`, SBOM | `cargo deny check` clean (one documented dev-only exception) | verified |
| No secrets or developer paths in artifacts | `scripts/verify-vsix.mjs`, build path remapping | passes for all packages | verified |
| Storage isolation, schema upgrades, backup/export, recovery | `docs/storage.md`, store code | upgrade/damage/contention tests | verified (memory damaged-file case untested) |
| Clean-install smoke without a Rust toolchain | `integration-tests/smoke.mjs` | passes on VS Code 1.93.0 and stable (win32-x64); Remote-WSL run with the Linux packages | verified |
| Checksums, SBOM, manifest; no publication | `scripts/release.mjs`, `docs/release.md` | generated for the candidate | verified; **unsigned, unpublished** |
| Cross-platform builds (macOS, ARM64), Windsurf, VSCodium, Remote-SSH, Dev Containers | — | — | deferred: environment-blocked |

## Risk register resolution (foundation risks rated P0)

| Risk | Resolution evidence |
| --- | --- |
| R1 command-id collision / bridge hijack | Versioned ids, bound-identity handshake and nonce echo (earlier), plus the pairing proof (audit F1) with a real-editor impostor test; an extension registering the command first remains in scope of "extensions share trust" |
| R2 companion not co-installed | Extension pack, wait-for-companion with a diagnostic; clean-install smoke installs both packages; marketplace resolution not exercised (not published) |
| R3 two active leases / gateway owners | SQLite compare-and-set plus OS lock; cross-process and 100+ randomized race tests |
| R4 stale request executes in another workspace | Binding at admission and dispatch, host fence; `gateway/tests/{ipc,governance}.rs`, handoff e2e |
| R14 not an OS sandbox | Stated in README, `docs/security.md`, UI text; no sandbox claim anywhere |
