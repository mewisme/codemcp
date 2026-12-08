# ADR-0009 — Where tool logic lives

Status: accepted.

**Decision.** TypeScript is a thin adapter over public VS Code APIs (documents, `workspace.fs`, `WorkspaceEdit`,
terminal/tasks, git, providers). Rust owns schemas, policy, approvals correlation, request admission, storage,
indexing, skills/memory/context and agents, reached through NAPI-RS (workspace host) or the gateway. Authorization has
exactly one implementation (Rust); TS never decides policy. Exact-exit-code execution uses Tasks/process adapter.
