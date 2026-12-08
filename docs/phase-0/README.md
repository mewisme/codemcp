# Phase 0 — Research, audit and feasibility (evidence index)

Status: **verified with documented environment gaps** (see [risk register](risk-register.md) and the
[environment matrix](api-compatibility-matrix.md#environment-availability)).

## Repository audit (taken before the first write)

| Item | Value |
| --- | --- |
| Remote | `https://github.com/mewisme/codemcp` (origin) |
| `main` (read-only Go reference) | `e281ae1657f0d16720a11106dbd7add30c008b49` — `fix(release): keep notes outside checkout` (v0.3.3 line) |
| `vscode` (implementation) | unborn branch: **no commits, no SHA** at audit time; checked out in the primary worktree |
| Working tree at audit | one untracked 8-byte `.gitignore` (ignores the local plan package directory); preserved and extended, never overwritten |
| Branch policy | all work on `vscode`; `main` accessed only through `git show` / `git log` / `git ls-tree`; no merge/rebase/cherry-pick |
| Plan package | stays outside Git (ignored local directory); never copied into the repository |

`vscode` was created empty rather than from `main`: the plan requires an independent from-scratch implementation and
forbids cross-branch integration, so no `main` history is inherited.

## Contents

| Document | Purpose |
| --- | --- |
| [capability-inventory.md](capability-inventory.md) | `main`-anchored inventory, requirements disposition matrix, tool manifest priorities, MCP client targets |
| [api-compatibility-matrix.md](api-compatibility-matrix.md) | Editor × version × capability matrix; verified vs unverified cells; minimum `engines.vscode` |
| [protocol-feasibility.md](protocol-feasibility.md) | MCP 2026-07-28 / Tasks / `rmcp`, OpenAI tunnel wire protocol, Cloudflare |
| [spike-evidence.md](spike-evidence.md) | Exact spike commands, outcomes, and what each does and does not prove |
| [risk-register.md](risk-register.md) | Severity, detection, mitigation, owning phase |
| [../adr/](../adr/) | ADR-0001 … ADR-0013 |

## Phase 1 bootstrap contract

1. Monorepo: pnpm workspace + Cargo workspace, layout from the master plan, trimmed to modules with a real user
   (initially: `crates/gateway`, `crates/native-workspace` (NAPI-RS), a shared `crates/protocol`/`crates/coordinator`
   pair, `packages/protocol`, `extensions/ui`, `extensions/workspace`).
2. `engines.vscode` baseline `^1.93.0` (shell integration is the floor); optional APIs feature-detected inside `try/catch`
   because members can *throw* on older editors rather than being absent ([ADR-0013](../adr/ADR-0013-engine-baseline.md)).
3. Companions are co-installed with an **`extensionPack`** from the UI companion; `extensionDependencies` across hosts is
   not used ([ADR-0002](../adr/ADR-0002-ui-workspace-split-and-bridge.md)).
4. The command bridge carries a bound-identity handshake and identity echo on every reply, a 1 MiB payload cap enforced
   by the callee, and unique, versioned command ids.
5. Both companions declare `capabilities.untrustedWorkspaces` explicitly (limited) or they are not activated in
   untrusted workspaces.
6. Gateway child is spawned by the UI host with piped stdin and exits on stdin EOF; owner exclusivity via an OS file lock.
