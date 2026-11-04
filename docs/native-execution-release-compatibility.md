# Native execution and encrypted SQLite: pre-release compatibility ledger

**Status: pre-release evidence only.** This document does not authorize a
release, an upgrade, a credential migration or a change to the running
service. The released encrypted file SecretStore remains authoritative for
every configuration root that has not completed an explicit SQLite cutover.

## Supported execution and platform contract

| Platform | Trusted native process execution | Untrusted native execution | Verified coverage |
| --- | --- | --- | --- |
| Linux / WSL | Go-owned host subprocess and process-group cancellation | Denied without independently verified OS containment | Real Linux native lifecycle, policy and cancellation tests |
| Windows | Suspended launch, owned Job Object admission before resume, kill-on-close cleanup | Denied without independently verified OS containment | Windows host/WSL interop process tests and Windows/amd64 Go builds |
| macOS | Unix process-group lifecycle with known detached-descendant limits | Denied without independently verified OS containment | Darwin amd64/arm64 Go production and test-binary cross-compilation; **no physical Mac runtime test** |

Private HOME directories, environment filtering, native process groups and
Windows Job Objects do not isolate hostile code executing with the same OS
user privileges. No Bubblewrap, container, user-namespace launcher, broker,
privileged worker principal, or helper executable is required at runtime.

## Credential formats and authority

- **Before activation:** the released encrypted SecretStore files and
  `state/secrets/.master.key` remain authoritative. SQLite staging is
  opt-in and not a change of authority. A database marked `verified` is
  not automatically `active`.
- **Before switching:** operators must keep the exact original ciphertext
  files, verified source manifest/backup, SQLite database with its
  initialization marker, and the matching master key. Store an independently
  protected, off-device backup where needed; same-root backups alone are not
  disaster recovery.
- **Cutover:** `secretinventory.CheckSQLiteCutoverReadiness` verifies
  migration journal, every source digest and value, encrypted backup and
  SQLite integrity. `ActivateEncryptedSQLite` also requires an externally
  enforced trusted drain of **all** file-only clients and runtimes; it
  publishes `state/credentials.backend` before committing database
  activation. This Go-only API is deliberately not wired to ordinary startup
  or an untrusted remote endpoint.
- **After activation:** new SecretStore instances use SQLite. Compatible
  file-backend instances created before activation reject read/write
  operations when they see the marker. **Older binaries that do not
  recognize the marker cannot be fenced by it**, so preventing their
  restart or concurrent operation is an operator prerequisite.
- **Identity and client parity:** installed services, developer `go run`,
  CLI, TUI, Telegram and Desktop must resolve to the same pinned root,
  encryption key and credential authority; changing storage/identity roots
  is not an implicit migration. A distinct legacy service identity is
  rejected by the active SQLite adapter rather than silently merged.

## Reboot, failure and downgrade decision table

| State | Allowed recovery | Forbidden shortcut |
| --- | --- | --- |
| Staging failed, no active backend marker | Retain file authority, inspect encrypted backup and key, reconcile then re-stage | Delete/recreate initialized SQLite or overwrite divergent credentials |
| Marker published, SQLite migration **not committed** | Keep runtime drained and invoke `AbortInterruptedSQLiteActivation` only after it verifies original ciphertext and encrypted backup | Manually delete the marker or let a file-only client write behind the fence |
| SQLite migration committed | Restart compatible runtime with the same selected root and key; if damaged, restore a verified encrypted SQLite snapshot with matching marker/key | Restore file authority or discard newer SQLite revisions |
| Marker lost after committed migration | Fail closed and perform explicit verified recovery under an operator maintenance window | Fall back to stale file ciphertext or recreate an empty database |
| Older file-only binary or client is introduced | Block startup, reconcile version and credential authority before proceeding | Assume old clients honor the new marker |

**The file backend is not a reversible rollback target after SQLite has
committed.** There is no released, lossless reverse-export/reconciliation
procedure for SQLite-only revisions. Downgrade to file-only clients therefore
remains unsupported after cutover. The only automatic safe fallback is the
unchanged file authority *before* a verified SQLite activation.

## Certification evidence and explicit waivers

Evidence collected on **2026-11-04** on `main`, without touching live
credentials or publishing artifacts:

| Gate | Evidence | Classification |
| --- | --- | --- |
| Go tests | 9,246/9,246 across 119 packages on the earlier certification snapshot; targeted secretstore/secretinventory coverage and race tests | Passed on recorded snapshot |
| Desktop | 1,099/1,099 Vitest, 6/6 Chromium E2E, TypeScript build, frontend bundle and Unix installer | Passed on recorded snapshot |
| Go vet and cross-platform Go compilation | Linux/WSL native tests and Windows amd64/Darwin arm64 builds | Passed on recorded snapshot |
| Staticcheck | Updated developer checks to Staticcheck 2026.2.2 for Go 1.27; analyzer executes, but source diagnostics remain | **Executed, not green** |
| Rust/Tauri native build | No Rust toolchain available | **Operator-waived; not tested** |
| Isolated service smoke | `cm init` was denied from MCP tool execution context by the CodeMCP control-plane guard | **Operator-waived; not passed and guard not bypassed** |

Re-run relevant tests against the exact release candidate when a release is
authorized. Staticcheck diagnostics are not a successful analyzer gate.
Skipped or blocked checks must never be reported as passing tests.

## Go/no-go for a future release

Before any separately authorized release or live SQLite cutover:

1. Verify the exact candidate commit, clean release staging and matching
   configuration root/key, and confirm all external file-only clients are
   stopped or made incompatible with startup.
2. Review outstanding Staticcheck findings, cross-platform platform gaps,
   release notes and the precise recovery backup/key inventory.
3. Obtain an explicit operator go/no-go for the irreversible SQLite authority
   switch and for any real artifact release. Neither decision is implied by
   plan progress, passing unit tests or a staged registry.
4. Record real cold-restart, multi-client parity and rollback/recovery
   observations before treating the cutover as production-supported.

See [Native execution and credential boundaries](native-execution-and-credential-boundaries.md)
for the implementation contract and
[Security](security.md) for trust limits.