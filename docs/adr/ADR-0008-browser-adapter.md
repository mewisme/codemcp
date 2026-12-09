# ADR-0008 — Browser adapter

Status: accepted. Evidence: S7.

Update: CodeMCP now supports Microsoft Visual Studio Code only (ADR-0034); mentions of other editors below explain the decision at the time and do not describe supported products.

Update: the backend choice and profile model are refined by ADR-0030 (two backends) and ADR-0032 (provider profiles); the policy and ownership rules below still apply.

**Decision.** The Integrated Browser extension API is a **proposed** API (cannot be used by Marketplace
extensions); no native adapter ships. `lm.invokeTool` on editor-harness browser tools is classified
`experimental / editor-specific` (names/schemas are not a versioned contract, needs user confirmation, absent in
Cursor). Browser-backed agents use a managed Chromium/CDP backend on the local UI host (Phase 9) with isolated
profiles and interactive login; private commands (`cursor.*`), `webContents` and debug-port hacks are prohibited. Browser absence never affects
core MCP or tunnels.
