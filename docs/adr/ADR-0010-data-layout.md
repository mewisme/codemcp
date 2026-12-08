# ADR-0010 — Data layout

Status: accepted.

**Decision.** Local machine (UI host global storage): coordinator SQLite + owner lock + IPC endpoint; no code or
prompts. Workspace host (extension `storageUri`/`globalStorageUri` of the workspace companion): sessions, tasks,
memory, indexes, checkpoints metadata. Nothing is written into the project tree unless the user asks (e.g. skills).
Migrations are versioned and idempotent; startup schema mismatch is reported, never silently rewritten.
