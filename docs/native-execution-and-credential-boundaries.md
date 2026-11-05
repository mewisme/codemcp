# Native execution and managed credentials

CodeMCP separates the decision to run a command from the process owner's actual
operating-system permissions. This document describes current safety boundaries
and the intended portable runtime and storage contract.

## Execution and trust

- `host` is an explicit operator-controlled trusted execution mode. The shell
  runs with the CodeMCP process's OS identity. Its private HOME, workspace CWD,
  tool authorization, filtered environment and process-tree cleanup are useful
  lifecycle and policy controls, **not a filesystem security sandbox**.
- An untrusted command must not silently downgrade to `host` when another
  execution mechanism is missing or fails.
- No built-in Bubblewrap, container or user-namespace launcher remains.
  The default `sandbox` policy refuses untrusted execution on all platforms
  unless separately verified OS containment is installed and admitted.
  Operators may explicitly choose trusted `host` mode without installing
  a Linux-specific sandbox dependency.
- Privileged broker, controller and dedicated worker-helper command binaries
  were speculative implementation paths, not installed production credential
  authorities. They have been retired. No production native grant may depend on
  them or claim a separate worker SID/UID without independently demonstrated
  kernel-enforced separation.

An untrusted same-user native subprocess could open files readable by the
operator, call services available to the same OS user and potentially access
same-user key facilities. No environment scrubbing, private scratch directory,
AES encryption or process-group handling prevents this. Untrusted native execution
must remain disabled unless a real independent OS isolation mechanism is
implemented, verified and explicitly admitted.

Managed native commands inherit a small default environment allowlist rather
than operator credentials. Explicit `inherit=all` is a trusted operator
choice: ordinary host token variables can then be passed to the subprocess,
even though CodeMCP-prefixed secret and approval variables remain reserved.
Never treat this setting or a private HOME as protection against a malicious
same-user process. Do not put tokens in shell arguments; process listings and
command output can reveal them even when CodeMCP status/log metadata is masked.

## Credential storage and configuration

The released `internal/secretstore` encrypts managed secrets at rest. Its
current file backend and master key remain part of the supported data format
until a verified migration has completed. Missing or incompatible initialized
keys must be reported as recovery errors, not silently regenerated.

The opt-in Go-owned SQLite registry uses WAL, immutable revision history,
AES-256-GCM with authenticated scope/account/revision metadata and keyed
account fingerprints. Its encryption key derives from the existing pinned
`state/secrets/.master.key` using a separate HKDF domain. The database stores
a nonsecret key digest to detect substitution. A missing or changed master key,
initialization marker or previously created database requires explicit recovery;
CodeMCP must never generate a replacement in those cases. New database creation
is an explicit action restricted to an initialized managed configuration root.

The registry verifies SQLite structural integrity, foreign keys, immutable
revision triggers, encrypted record authentication and pinned key identity.
Its inventory exposes only keyed account hints, state and revision numbers.
`BackupEncryptedSnapshot` makes a consistent encrypted SQLite snapshot inside
`state/credential-backups` and verifies its contents. The matching original
master key and initialization marker must be separately preserved for recovery;
a database snapshot alone cannot decrypt the contents. Backups stored inside
the same root are not off-device disaster recovery. Clearing a credential
creates a tombstone; encrypted historical revisions and backup copies remain
until an explicit audited retention/deletion workflow is implemented.

The released encrypted SecretStore file backend remains the **default**
credential authority. The SQLite registry is not automatically populated or
activated. A separate Go-only, opt-in cutover can switch authority after
backup-first verification and a trusted runtime-drain gate. Until that cutover
commits, file credentials remain authoritative.

The Go-only `application.NewStagedCredentialService` API is an opt-in
staging interface: callers must supply and enforce their own trusted principal,
account-scope authorization and operation approval policy. There is deliberately
no default allow policy and no MCP/HTTP/desktop endpoint wired to this service.
Its overview, keyed account-hint list/status and revision-CAS rotate/pin/clear
operations never expose secret plaintext; Revoke refuses to mutate a credential
until remote revocation has been independently verified. Authorization decisions
and mutation outcomes may be traced only as redacted operation/result/revision
metadata, while successful SQLite mutations retain keyed durable receipts.
Attaching an external client with a permissive authorization callback would
violate this contract. The released file-backed SecretStore serves credentials
until an explicitly verified SQLite activation. The CLI Cloudflare managed
connector token route now
uses the same Go-owned application mutation layer, with the canonical config
transaction lock and environment-reimport guard checked atomically. Existing
LLM credential actions in CLI/TUI/Telegram and Desktop's protected-secret
operation presentation are likewise Go application/capability consumers.
No client may independently read/write the staging SQLite database or infer
plaintext credentials from the redacted application results.

The Go-only `secretinventory.StageEncryptedSQLite(ctx, root)` staging entrypoint
is explicitly opt-in and does not switch the production backend. It locks the
canonical configuration transaction and released SecretStore writer, verifies
the complete registered domain inventory, and preserves every released ciphertext
byte in a private encrypted-source backup directory. Its redacted manifest stores
only file digests and opaque filenames; the master key remains a separately
required recovery artifact. Each SQLite import must round-trip successfully;
idempotent retries and interrupted-import receipts are checked before a batch
receives the `verified` status. A `verified` batch is not an `active` migration.
Unknown encrypted files, modified source ciphertext or unrelated preexisting
SQLite values require manual review instead of being overwritten or ignored.

### Staged credential migration recovery

When staging fails, **do not remove** the registry, its initialized marker,
the original encrypted SecretStore files, or their master key. The active
runtime still reads the released file backend; it has not switched to SQLite.
Diagnose the failure against the private backup manifest and check whether the
source file SHA-256, master-key identity, or target registry revision changed.
A source or operator-edited SQLite conflict must be resolved manually rather
than re-running with overwrite or an empty replacement credential.

If the registry database is damaged, restore **a verified encrypted SQLite
snapshot**, preserving the matching `state/credentials.initialized` marker and
`state/secrets/.master.key` from the same identity; do not initialize a new
empty registry. The encrypted released-source backups preserve individual
ciphertext files exactly, but recovery at a different path requires the original
service identity (`secretstore.NewForIdentity(storageRoot, identityRoot)`), not
just the copied ciphertext. Source backups do not duplicate the master key.
Restoration must be performed with runtime writers stopped and re-verified
before migration staging is retried. A storage I/O failure, including an
unwritable/full backup destination, aborts staging before SQLite import. If a
crash happens after encrypted Set but before the migration journal write, the
original deterministic request receipt permits an idempotent retry.

No automatic SQLite activation, deletion, file-store rollback mutation, or
release cutover is performed by the staging API. The safe fallback while
migration is unverified is to continue using the unchanged released SecretStore.

### Opt-in SQLite activation and interrupted-cutover recovery

The trusted local operator CLI exposes `cm config sqlite status`, `stage`,
`activate`, `snapshot`, and `verify`. Offline staging and activation require
an explicit `--config-dir`, matching `--confirm-root`, and `--confirm-drained`; activation
also requires `--confirm-backup-preserved`. They reject an existing runtime
control record and a known running/indeterminate managed service, and repeat
the drain check inside the activation transaction. These checks cannot detect
arbitrary external file-only programs, so the operator must actually stop
every old client and prevent it from restarting during the maintenance window.
The CLI does not automatically stop or restart services. An active MCP tool
execution context does not receive an exemption from control-plane approval.

Run this from a trusted host terminal, with a binary built from the SQLite-aware
source, while all runtime and credential-writing clients are stopped:

If an installed `cm` still reports an older release, use `go run .` from the
checked-out CodeMCP source in place of `cm` for these commands. Do not restart
an older installed binary after activation. On Windows, an installed Scheduled
Task with indeterminate run state must be disabled/uninstalled and independently
verified stopped; a status that cannot prove shutdown blocks activation.

```sh
ROOT=/absolute/path/to/initialized/config-root
cm --config-dir "$ROOT" config sqlite status
cm --config-dir "$ROOT" config sqlite stage --confirm-root "$ROOT" --confirm-drained
# Preserve the reported encrypted source backup and matching master key securely off-device.
cm --config-dir "$ROOT" config sqlite activate --confirm-root "$ROOT" --confirm-drained --confirm-backup-preserved
cm --config-dir "$ROOT" config sqlite verify
# After subsequent SQLite-only revisions, refresh an encrypted recovery snapshot.
cm --config-dir "$ROOT" config sqlite snapshot --confirm-root "$ROOT"
```

The `stage` command leaves file credentials authoritative and creates a
verified encrypted SQLite snapshot in addition to the exact source-ciphertext
backup. Activation creates verified pre-commit and committed-active SQLite
snapshots. The separately authorized `snapshot` command can also back up an
active registry while the service is running. Copy reported backup and snapshot
paths to independently protected storage together with the matching master key;
same-root files alone are not disaster recovery. Activation only commits
after full source/backup readiness and a second drain gate; `verify`
checks committed SQLite authority and encrypted registry integrity. The operator
must restart only SQLite-aware clients using the same root and master key. A
failed activation after publishing backend markers must be recovered by the
verified interrupted-cutover procedure, never by manually deleting them. Older
`cm` binaries may not contain these commands and cannot safely participate
after cutover.

The Go-only `secretinventory.CheckSQLiteCutoverReadiness` is a read-only
preflight that holds both the configuration transaction lock and the released
credential writer lock while checking every encrypted source file, staged
credential, migration journal and verified backup. It neither creates a
verified migration nor changes the credential backend.

`secretinventory.ActivateEncryptedSQLite` additionally requires a caller-owned
trusted runtime-drain callback. Before the callback may approve activation,
the operator must stop all older runtime and client writers that cannot
observe the backend selection fence. The function publishes durable
`state/credentials.backend` and `state/credentials.authority` markers
**before** committing the verified SQLite migration. The authority marker
remains an independent fence if the selection marker and database are lost
together. Both markers are required for an active SQLite backend; already-
constructed and newly opened file SecretStore instances fail closed during
a crash or incomplete activation. Only after
the activation journal commits and SQLite integrity is reverified does
`secretstore.New` route credential operations through SQLite. Nothing in
ordinary startup, doctor or staging implicitly performs this cutover.

An interrupted activation with a published marker is **not** permission to
remove that marker manually or resume file writes. With the runtime drained
and the same trusted locks held, `secretinventory.AbortInterruptedSQLiteActivation`
can restore file authority only when SQLite has **never committed** an active
migration, the verified encrypted backup remains intact and every released
ciphertext file still matches its backed-up contents. A modified source,
corrupt backup or committed SQLite journal keeps the system fenced for
explicit operator recovery. The original source files, master key, SQLite
database, initialization marker, both backend authority markers and verified
backups must be preserved. Pre-commit recovery removes the authority marker
first so the primary backend marker continues fencing file writes until
both have been safely cleared.

After SQLite activation commits, file SecretStore is not a reversible
rollback target: new SQLite-only credential revisions could otherwise be
silently discarded. Recovery must use a verified encrypted SQLite snapshot
and its matching master key and initialization marker. A downgrade to an
older file-only client must be blocked unless a separately reviewed export,
reconciliation and credential-preservation procedure is provided. There is
no automatic downgrade or deletion of released ciphertext files.

The canonical doctor `storage.secrets` component checks SQLite registry files
and the backend-selection marker. A missing staging registry is normal only
when no SQLite backend-selection marker is present. An orphaned or invalid
backend-selection marker is a recovery condition, not an empty registry. When
staged data exists Doctor reports private account/revision/batch counts and
flags for managed root, master key, integrity,
activation and recovery, without exposing raw account identifiers, file paths
or token values. Missing database/marker/key, invalid key identity and corrupt
registry return fixed recovery reason codes and direct the operator to restore
the verified encrypted snapshot with matching original key and marker; doctor
never silently repairs or activates the registry. Existing runtime reload and
native shell trust diagnostics remain separate; there is no privileged
credential helper or separate-worker health dependency.
Encryption at rest is not a guarantee against malicious code running with the
operator's OS rights. The Go-owned SecretStore remains the active credential
authority until the verified SQLite migration is explicitly activated.

JSON config and SQLite credentials require coordinated generation checks,
cross-process serialization and explicit reconciliation after interrupted
writes. Neither a service restart nor an old client snapshot may silently
restore stale settings or clear newer credentials. Existing released secret
formats must stay readable through the migration, and no legacy secret files
are deleted before verified activation and rollback support.

The SQLite registry uses `BEGIN IMMEDIATE` plus revision CAS and idempotency
receipts to coordinate independent native processes. Legacy file SecretStore
writers share an exclusive cross-process lock; staged migrations also hold the
canonical configuration transaction lock. Two concurrent staging processes
serialize their source snapshot and import; only one creates each immutable
credential revision, and an idempotent replay must not change the persisted
`config.json` generation. These are consistency locks, not an OS sandbox or
credential isolation from malicious code running as the same OS user.

## Process and client ownership

Go owns the runtime and all credential/configuration mutations. CLI, TUI,
Telegram, Desktop and MCP transports consume its authenticated operations
instead of writing a second persistent credential store. Developer `go run`,
staged binaries and installed services must resolve to the same canonical
selected configuration root, key identity, persisted revisions and credentials.
The CLI selects `--config-dir` over `CM_CONFIG_DIR` and then the default
user-home root. Installed service launcher arguments pin that selected root,
so later environment/HOME changes do not silently change the credential
service identity or generate a different SQLite master-key binding.
Development `go run` rebuilds use content-addressed staged executables under
`runtime/bin/go-run`; restarting with a freshly built executable preserves the
installed service ID, pinned root, encrypted file SecretStore, SQLite registry
history and master-key identity. A failed rebuild must leave the previously
staged executable and all credential files intact.
Native systemd unit, Windows Task Scheduler launcher and macOS launchd plist
definitions keep `--config-dir` pinned when replacing only the executable;
definition reconciliation must detect the prior binary without re-keying the
service. Their generated commands and arguments must not contain plaintext
credential values, SecretStore key paths or SQLite internals. Linux and Windows
have executable regression tests; launchd generation has compile-time coverage
and requires a macOS host for final native-runtime certification.

Native foreground/background execution retains caller identity, workspace
authorization, actual effective command approval, bounded output, cancellation,
background lifecycle and process-tree cleanup. Windows Job Objects and Unix
process groups provide process lifecycle management but are not substitute
isolation against malicious same-user code.

On Windows, explicit trusted-host foreground and background commands are
created suspended, assigned to an owned kill-on-close Job Object, and resumed
only after job admission. Cancellation and teardown terminate the owned job,
verify process accounting, and release its handle. Failed admission refuses
the launch. On Unix/macOS, native process groups support foreground and
background cancellation but cannot contain descendants that deliberately
detach into a different process group or session.

## Validation requirements

Changes to execution or credential persistence require synthetic config roots,
cross-platform Go compilation, real-host runtime checks where applicable,
concurrent-write and interruption tests, legacy migration/restore fixtures and
an explicit audit of all secret-bearing environment, argument and log paths.
Never use the operator's live configuration for development tests.
