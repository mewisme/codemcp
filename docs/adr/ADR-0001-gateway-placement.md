# ADR-0001 — Gateway placement: extension-owned child on the local client machine

Status: accepted (Phase 0). Evidence: spike S2, S4.

**Context.** Tunnels, auth and the MCP listener must run once per client machine; project files may live on a remote
host. The plan forbids a separate daemon/CLI.

**Decision.** A single Rust gateway process is spawned by the elected UI-companion instance on the local machine with
piped stdin. It exits on stdin EOF (parent death) and holds an OS file lock as owner. It survives workspace switches,
not the closing of all windows.

**Alternatives.** Gateway on the workspace host (needs a listener/tunnel per remote, violates "no MCP listener on SSH
host"); OS service/daemon (out of scope, orphan risk); in-process in the extension host (no isolation, host crash
takes tunnels down).

**Consequences.** Owner window close ⇒ re-election and restart (bounded interruption, best effort). Verified: child
exits on window close and host kill; no orphan observed.

**Rollback.** Run the same binary under a different supervisor; the IPC contract (ADR-0003) is unchanged.
