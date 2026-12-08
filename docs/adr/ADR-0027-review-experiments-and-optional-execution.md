# ADR-0027: Review and experiments compose existing tools; eval and computer use stay off

Status: accepted

## Context
Higher-level workflows must not become a second scheduler or a model host.

## Decision
- Review tools snapshot a diff and either use an explicitly configured agent backend or report static-only findings; no AI review is fabricated.
- Experiments run in an isolated worktree with iteration and time caps and report variance.
- Persistent eval cells and OS computer control are deferred; they are reported unsupported.

## Consequences
Workflow state reuses the agent task store.
