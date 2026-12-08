# ADR-0018: Agent attempts are fenced and approvals bind to the exact operation

Status: accepted

## Context
Agents carry a workspace generation only (`crates/agents/src/engine.rs`). A recovered or revived agent therefore shares authority with its predecessor, and an approval does not name the revision, caller or attempt it was given for.

## Decision
- A logical agent id is stable; each physical start is an attempt with a monotonically increasing `attemptGeneration` persisted before the backend is spawned.
- The execution envelope gains optional `agentId`, `attemptGeneration`, `sourceRevision`, `intent` and `idempotencyKey`; both codecs accept them and unknown fields stay rejected.
- Recovery order: revoke the old attempt, reconcile recorded side effects, then start the new attempt. Effects are never replayed.
- Approvals are bound to caller, operation fingerprint, workspace generation, attempt and source revision; a change in any of them invalidates the grant.
- Mutating tools report `requested`, `admitted`, then `applied`, `failed` or `uncertain`.

## Consequences
The envelope and the agent and operation stores change in place; their identifiers are unchanged.
