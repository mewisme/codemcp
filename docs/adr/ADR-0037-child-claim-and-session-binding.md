# ADR-0037: Child authority comes only from a one-time claim made by a trusted MCP session

Status: accepted.

## Decision
- Per attempt the manager mints a 256-bit **claim secret** (stored only as a SHA-256 hash, expires after the claim
  deadline). It leaves the manager only inside the browser driver's bootstrap prompt; the parent never receives it.
- The child's MCP session is an ordinary connector session (OpenAI tunnel, OAuth, bearer). `agent_claim(agentId,
  claimToken)` binds `(principal, MCP session id)` (hashed) to the agent in one atomic compare-and-consume. The session id
  is minted by the gateway and tied to the principal; stateless requests carry none, so they cannot claim (fail closed).
- Rejections are one generic error: forged, stale, reused, expired, foreign agent, wrong attempt, session already bound,
  fenced session, and a claim from the parent's own session. Diagnostics stay private.
- After the claim, authority is derived from stored state on every call: current attempt, claimed, not fenced, workspace
  identity and generation unchanged, scopes (a subset of the parent's, never `control`). Full Control and session grants do
  not widen it; effectful tools still ask the owner. Bound sessions cannot spawn agents or call management tools.
- Fencing (cancel, retry, workspace change, restart) revokes the old attempt's binding first; only then may a
  replacement attempt start in a NEW Temporary Chat. A fenced session never regains authority.
- Pasting the token into a chat grants nothing by itself; `agent_complete` from an unbound/fenced session is refused.

## Addendum: the OpenAI tunnel carries no `Mcp-Session-Id`
Verified live: ChatGPT's connector calls arrive stateless over the OpenAI Secure MCP Tunnel. As on branch `main`
(`openai/session` as the trusted controller hint), the tunnel ingress, which only the owner's API key can reach, uses the
opaque conversation id that ChatGPT stamps into `params._meta["openai/session"]` as the session of the binding
(`openai:<id>`, hashed with the principal like any other session). No other ingress honours that metadata, so a client
cannot choose its own binding, and the model cannot set request metadata.
