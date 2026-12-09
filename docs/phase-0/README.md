# Phase 0 — Research, audit and feasibility (evidence index)

Status: **archived**. Findings were verified with documented environment gaps (see [risk register](risk-register.md) and the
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
| [../adr/](../adr/) | The decision records (ADR-0001 onwards; later ADRs supersede some early ones) |

## Design assumptions that were superseded

This folder is a **historical record** of the feasibility work done before implementation. It is kept because the spike
evidence and risk analysis still back later decisions, but its bootstrap assumptions no longer describe the product:

| Assumption recorded here | Current state |
| --- | --- |
| Two companion extensions (`extensions/ui`, `extensions/workspace`) co-installed through an `extensionPack`, joined by a command bridge | One extension, `extensions/codemcp` (`extensionKind: ["workspace","ui"]`), with an in-process typed envelope ([ADR-0029](../adr/ADR-0029-single-extension-workspace-host-runtime.md)) |
| `engines.vscode` baseline `^1.93.0` | `^1.147.0`, the oldest VS Code whose built-in browser the Integrated Browser backend drives; `@types/vscode` stays at 1.93.0 ([ADR-0013](../adr/ADR-0013-engine-baseline.md), [support matrix](../support-matrix.md)) |
| Any VS Code-derived editor as a possible target | Microsoft Visual Studio Code only ([ADR-0034](../adr/ADR-0034-visual-studio-code-only.md)) |
| Cloudflare via a managed `cloudflared` process | Embedded Rust connector in the gateway ([ADR-0040](../adr/ADR-0040-native-cloudflare-tunnel-and-opt-in-local-http.md)) |

Unchanged: the gateway child is spawned by the extension host with piped stdin and exits on stdin EOF, and an OS file lock gives
one gateway per state directory.

For the current design read [architecture.md](../architecture.md); for current verification status read the
[support matrix](../support-matrix.md).
