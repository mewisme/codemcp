# ADR-0037: Child authority comes from a transport credential plus a one-time claim

Status: accepted.

## Decision
- Per attempt the manager mints two independent 256-bit secrets and stores only SHA-256 hashes: a **transport
  credential** (the child's HTTP bearer) and a **claim secret** (one-time, expires after the claim deadline).
- The child connects to a separate loopback ingress path whose principal is derived only from the transport
  credential (`child:<agent>:<attempt>`). Before a claim the only callable tool is `agent_claim`; headers, ids and
  prompts never authorize anything.
- `agent_claim(agentId, claimToken)` is an atomic compare-and-consume bound to the same agent and attempt as the
  transport. Every failure is one generic public error; sanitized diagnostics stay in the audit.
- After the claim, authority is derived from stored state on **every** call: current attempt, claimed, not fenced,
  workspace identity and generation unchanged, scopes (a subset of the parent's), category policy. Full Control or a
  session grant never widens it; effectful tools still ask the owner. Children cannot spawn (no grandchildren).
- Fencing (cancel, retry, workspace change, restart) revokes the old attempt first; only then may a replacement start.
- The parent (an OAuth, bearer or tunnel principal) never receives either secret and cannot become the child.

## Consequences
Secrets reach the child only through its process environment (transport) and its stdin prompt (claim). A backend that
cannot keep that boundary cannot be a managed backend.
