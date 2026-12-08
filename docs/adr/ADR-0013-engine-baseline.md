# ADR-0013 — `engines.vscode` baseline and feature gates

Status: accepted. Evidence: matrix (1.93.0, 1.100.0, 1.149.0, Cursor 1.147).

**Decision.** `engines.vscode: ^1.93.0`. Required APIs verified at 1.93.0. Optional APIs (`lm.tools`,
`lm.invokeTool`, MCP definition provider, anything newer) are probed through a guard that treats both `undefined` and
a thrown "CANNOT use API proposal" as unavailable. The baseline is re-verified in CI against 1.93.0 and current
Stable; Cursor and others are listed only for versions actually run.
