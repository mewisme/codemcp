# Risk register, migrations and unexecuted checks

## Risks

| ID | Risk | Likelihood | Impact | Control |
|---|---|---|---|---|
| R1 | Edit applied against text the caller never saw | high without revisions | data loss | revision-guarded edit transactions (ADR-0020) |
| R2 | Recovered agent keeps authority of the previous attempt | medium | duplicate side effects | attempt fencing (ADR-0018) |
| R3 | Approval reused after the source changed | medium | unreviewed change | approval binds revision and attempt (ADR-0018) |
| R4 | Commit tooling alters the user's index | medium | lost staged work | alternate index and digest check (ADR-0023) |
| R5 | Debug evaluate or memory write on a user session | low | arbitrary effects | adoption required; evaluate needs stricter approval (ADR-0022) |
| R6 | Project `.env` or gateway secrets reach child processes | medium | secret leak | allow-listed environment plus regression test |
| R7 | Child worktree deleted with unmerged work | low | data loss | retention markers (ADR-0024) |
| R8 | Resource URI read across principals or workspaces | medium | disclosure | per-read authorization (ADR-0026) |
| R9 | Tree-sitter grammars bloat the native addon | medium | package size | measure and record; gate languages |
| R10 | Store migration corrupts existing memory or agents | low | data loss | backup before migrate (ADR-0028) |
| R11 | Public APIs cannot run other extensions' tests | certain | feature gap | configured commands, documented limitation |

## Migrations and rollback

- Agents store: add `attempt` columns with default 1. Rollback: restore the timestamped backup; older binaries ignore the new columns only if the file is copied back before migration.
- Memory store: add `revision` and `provenance` columns. Same backup rule.
- Envelope: additive optional fields; older peers reject unknown fields, so versions are checked in the handshake.

## Unexecuted checks inherited from the release candidate

Remote-SSH, Dev Containers, macOS, ARM64, Windsurf, VSCodium, the real OpenAI service, a real Cloudflare Named Tunnel,
simultaneous VS Code and Cursor windows, editor crash and WSL-stop fault injection, signing and publishing. These remain
`environment_blocked` or `not_run` and are excluded from support claims.

## Baseline

At `3cfef3bd61` the Rust, TypeScript and host suites passed (see `docs/release.md`). The benchmark table is in
`capabilities.md`.
