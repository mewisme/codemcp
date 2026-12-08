# ADR-0006 — MCP versions, Tasks, and `rmcp`

Status: accepted; engine choice amended by ADR-0014 (own dispatcher, rmcp as conformance client).

**Decision.** Dual-era server on `rmcp` (pinned, currently 3.12.1): modern `2026-07-28` (stateless, `server/discover`,
per-request `_meta`, `-32022` on unsupported versions) and legacy `2025-*` handshake chosen by how a request opens.
Tasks (`io.modelcontextprotocol/tasks`) only for requests whose capabilities declare it; methods `tasks/get`,
`tasks/update`, `tasks/cancel`; tasks durable before the handle is returned; legacy clients get `agent_*` tools on the
same engine. Capabilities that fail conformance are not advertised.

**Alternatives.** Hand-rolled JSON-RPC (more code, drift risk); legacy-only (excludes modern clients).
