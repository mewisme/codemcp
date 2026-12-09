# ADR-0016: Agent backend is the codex CLI behind a trait; claude is not shipped

Status: superseded by ADR-0031 (agents are browser chat conversations). Kept for history.

## Context
Sub-agents need a real agent program. Two CLIs were candidates. Only `codex` could be exercised here (logged in,
non-interactive); `claude` had an expired login, so its streaming/resume behaviour could not be verified.

## Decision
- `AgentBackend` is a trait; `CodexBackend` drives `codex exec --json` and `codex exec resume <thread>`. The prompt goes
  over stdin, the environment is allow-listed, and cancel kills the whole process tree.
- No `claude` adapter is shipped until it can be verified against the real CLI.
- The engine runs on the workspace host (Rust via NAPI), not in the gateway: agents must run where the files are
  (including remote hosts) and die with the workspace lease.
- Agents are read-only by default. Write mode needs path claims and approval; claims are advisory because the program's
  sandbox cannot enforce them.
- Interrupted work is never replayed after a restart or lease change.

## Consequences
A second backend is an additive implementation of the trait. Users relying on the claude CLI get a clear
"unknown backend" error, not a fake success.
