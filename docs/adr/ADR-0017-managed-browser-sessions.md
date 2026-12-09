# ADR-0017: Browser tools use managed isolated Chromium sessions in the gateway

Status: accepted

Update: CodeMCP now supports Microsoft Visual Studio Code only (ADR-0034); mentions of other editors below explain the decision at the time and do not describe supported products.

Update: the backend choice and profile model are refined by ADR-0030 (two backends) and ADR-0032 (provider profiles); the policy and ownership rules below still apply.

## Context
The VS Code Integrated Browser has no public extension API (proposed only; `openBrowserTab` is refused). Cursor's
automation is private. Using private commands, `webContents`, profile or cookie extraction is out of bounds.

## Decision
- Browser tools drive a locally installed Chrome/Edge/Chromium that CodeMCP itself launches, one process and one
  throw-away profile per session, over a loopback DevTools port of that private process.
- The manager lives in the gateway (local machine) so a remote workspace never needs a remote browser; sessions are
  owned by the caller and bound to the workspace generation, and are closed when it changes.
- Approvals cover navigation and input; typing into password fields is refused; no sign-in automation.
- No browser: explicit `UnsupportedCapability` with alternatives; nothing else is affected.

## Consequences
Logins do not persist across sessions (by design). A native Integrated Browser adapter can replace the launcher if a
stable API appears. A ChatGPT-Web backend remains unimplemented.
