# ADR-0022: Debug uses the public Debug API; tests run configured commands; cancellation is a state machine

Status: accepted

## Context
No debug tools exist. VS Code has no public API to discover or invoke other extensions' tests.

## Decision
- Debug tools use `vscode.debug` and `DebugSession.customRequest` only; unsupported adapter requests are reported, not routed through internals. Sessions the user started are never touched without explicit adoption.
- Test tools run configured commands (workspace settings or task) and parse JUnit/TAP/JSON reports written to a private temp file; terminal text is never the source of truth.
- Cancellation states: `requested`, `signal_sent`, `confirmed`, `unknown`.
- Environment is explicitly built; output is bounded.

## Consequences
New tools and journal entries; adapter support varies by language and is shown per session.
