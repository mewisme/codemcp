# ADR-0004 — Cross-window election and leases

Status: accepted. Evidence: S5 (Windows + Linux).

**Decision.** Gateway ownership = OS exclusive file lock (released by the OS on any death). Workspace execution lease =
single-row SQLite table mutated only in `BEGIN IMMEDIATE` transactions with a monotonic `generation` fencing token.
States `none | active | transferring | blocked`. Transfer: `transferring` → holder quiesces → safe ⇒ next generation
for the new window; unsafe/unknown ⇒ `blocked`. Holder loss ⇒ `blocked`; only explicit reconcile returns to `none`.
Ordering never uses wall-clock time (observed non-monotonic on WSL2). Database is local-only (never on a remote FS;
SQLite on drvfs/9p is not relied on).

**Alternatives.** Heartbeat-expiry auto-release (cannot prove the old holder stopped); named mutex only (no durable
generation); cross-machine election (explicitly out of scope).

**Rollback.** None needed beyond schema versioning; DB is disposable coordination state (no code/prompts).
