# ADR-0036: Managed subagents are ChatGPT Web Temporary Chat sessions driven by a managed browser

Status: accepted (owner directive 2026-12, replaces an earlier draft that used a local CLI agent). Interactive chat tasks
(ADR-0031) stay as a separate, explicitly named capability.

## Context
`main` (Go) implements managed subagents as real ChatGPT Web Temporary Chat sessions: the Rust-equivalent manager issues
a one-time claim, a browser driver opens a fresh Temporary Chat in an isolated tab, selects the user's CodeMCP
connector, submits a bootstrap + task prompt, and ChatGPT calls CodeMCP tools through the connector; the child claims
with `agent_claim`, reports with `agent_reasoning`/`agent_checkpoint` and ends with `agent_complete`, which is the only
authoritative result. The owner of this repository requires the same behaviour on `vscode`.

## Decision
- A managed agent = a real ChatGPT Web Temporary Chat in a managed browser tab (installed-browser backend with a
  CodeMCP-owned profile, or the Integrated Browser), with the user's already connected CodeMCP connector. No CLI agent
  (`codex`, Claude Code, shell) is ever started as a subagent.
- Authority is Rust-owned (`crates/agents::managed`, gateway runtime): stable `AgentID`, attempt generations,
  single-use claim credentials, claims bound to the trusted `(principal, MCP session id)` of the connector session,
  workspace/generation fencing, progress, bounded checkpoint, ONE canonical completion per turn from `agent_complete`,
  watchdog, retry, recovery. A DOM answer is diagnostic only and can never complete an agent.
- The driver fails closed: missing sign-in, missing/ambiguous connector, onboarding/UI drift, rate limit, challenge,
  ambiguous Send (never resent), ambiguous completion. It never automates CAPTCHA, MFA or passkeys and never reads cookies.
- Readiness is explicit: browser backend usable, ChatGPT signed in (provider profile), connector verified by a
  non-sending preflight; each missing prerequisite returns an actionable error.
- Interactive chat tasks remain person-mediated and are never shown as autonomous.

## Terms-of-service risk (recorded, owner decision)
OpenAI's Terms of Use (2026-01-01) forbid to "automatically or programmatically extract data or Output" and to
circumvent restrictions; no Temporary-Chat-specific exception was found. Driving the consumer web UI is therefore
against those terms as written. The owner has directed this feature. It ships **off by default**, enabled only by an
explicit owner setting that states the risk, is documented as unsupported by OpenAI, and can break whenever
ChatGPT's UI changes. `docs/provider-terms.md` keeps the grade `blocked_by_terms` for the interactive path and records
this exception.

## Consequences
Real autonomy needs the owner's ChatGPT login and connector; Claude Chat is not supported as a managed backend.
Retried attempts open a NEW Temporary Chat with the original task plus a bounded checkpoint; they never resume hidden
model state and never replay commands. Live verification needs a signed-in ChatGPT and a reachable connector.
