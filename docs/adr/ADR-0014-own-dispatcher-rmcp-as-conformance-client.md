# ADR-0014 — In-process MCP dispatcher; `rmcp` as the conformance client

Status: accepted. Amends ADR-0006 (the engine choice only; supported versions and the Tasks policy there still hold).

**Decision.** `crates/mcp` is a small dual-era dispatcher (modern `2026-07-28` stateless and legacy `2024-11-05` …
`2025-11-25` with principal-bound sessions) behind a `Backend` trait. `rmcp` 3.12.1 is used as an *independent client*
in gateway tests (discover, initialize and auto lifecycles over real HTTP), not as the server engine.

**Why.** One dispatcher serves the local HTTP listener and the later tunnel ingresses; every request carries its own
principal and transport, and a tool call is bound to the workspace lease at admission rather than to a long-lived
server object. rmcp's server model is built around per-session service objects, which does not give that per-request
binding without wrapping most of it. Using rmcp only as a client keeps an outside implementation as the arbiter of
wire behaviour.

**Consequences.** We own the dispatcher's conformance (13 unit-level dispatch tests, 8 HTTP tests with rmcp, 4
end-to-end tests with the official TypeScript SDK). Tasks, prompts, subscriptions and completion are not advertised
until backed by real implementations.
