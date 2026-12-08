# ADR-0003 — Local IPC transport

Status: accepted. Evidence: S4.

**Decision.** Windows named pipe with a protected DACL granting only the current user SID and remote clients rejected;
Unix domain socket `0600` in a `0700` per-user directory. Frames: 4-byte little-endian length + UTF-8 JSON,
bounded (64 KiB spiked; final cap in Phase 2), read length first and drop the connection on overflow. No TCP listener.
Peer authentication adds a per-session random token handshake in Phase 2 (`SO_PEERCRED` on Linux).

**Alternatives.** Loopback TCP (any local process can connect; rejected); stdio only (cannot serve two windows).

**Rollback.** Swap endpoint kind; framing is stream-neutral (matches MCP's guidance to reuse stdio framing over byte
streams).
