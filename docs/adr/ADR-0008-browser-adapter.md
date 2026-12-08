# ADR-0008 — Browser adapter

Status: accepted. Evidence: S7.

**Decision.** The Integrated Browser extension API is a **proposed** API (cannot be used by Marketplace
extensions); no native adapter ships. `lm.invokeTool` on editor-harness browser tools is classified
`experimental / editor-specific` (names/schemas are not a versioned contract, needs user confirmation, absent in
Cursor). Browser-backed agents use a managed Chromium/CDP backend on the local UI host (Phase 9) with isolated
profiles and interactive login; private commands (`cursor.*`), `webContents` and debug-port hacks are prohibited. Browser absence never affects
core MCP or tunnels.
