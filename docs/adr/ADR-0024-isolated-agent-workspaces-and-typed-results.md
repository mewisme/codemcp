# ADR-0024: Children run in owned worktrees and return schema-validated results

Status: accepted

## Context
Agents share the workspace root; results are untyped.

## Decision
- A mutable child gets a git worktree owned by the active workspace, with parent ref, base SHA and a retention marker; it is not an active workspace and the parent index is never touched.
- Integration uses source revision guards (ADR-0020) and git preflight (ADR-0023); a child that may still be writing is not captured as final.
- Cleanup never removes unmerged work; abandoned worktrees are surfaced.
- `agent_spawn` accepts an optional JSON Schema; results are validated and rejected deterministically.

## Consequences
Agent store schema additions; disk use per child.
