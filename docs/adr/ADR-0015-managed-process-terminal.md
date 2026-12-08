# ADR-0015 — Command execution through a managed process shown in a Pseudoterminal

Status: accepted. Refines ADR-0009 (exact-exit-code execution uses a process adapter).

**Decision.** `run_command` spawns the shell command itself and mirrors its output into a `Pseudoterminal` named
`CodeMCP: …`. It does not drive the user's interactive shell with `sendText` or Shell Integration.

**Why.** Evidence from the Phase 0 matrix: PowerShell Shell Integration reports exit code 1 for any failure and
`sendText` gives no completion signal at all; wall-clock behaviour on WSL2 is unreliable. A managed process gives the true
exit status, bounded captured output, an allow-listed environment, secret masking and tree-kill on timeout or cancel, while the
user still sees every command and its output live in a terminal.

**Trade-off.** The command does not run inside the user's own shell session (no aliases/functions or session environment).
That is deliberate for a tool whose environment must be predictable and credential-free.
