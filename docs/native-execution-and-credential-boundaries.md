# Native execution and protected credential boundaries

This document defines the intended security and compatibility contracts for
CodeMCP's native process execution and protected credential service. It is an
architecture specification, **not a description of already shipped behavior**.
The current implementation still uses Bubblewrap for Linux managed-agent shell
commands and does not provide an equivalent native managed-agent executor on
Windows or macOS. The protected credential broker and transactional SQLite
vault described here do not yet exist.

## Authority and existing implementation

| Responsibility | Existing owner and relevant source | Contract |
| --- | --- | --- |
| Managed-agent identities and attempts | `internal/agent`, `internal/tools/runtime.go`, `internal/runtime/shell/ownership.go` | Bind each command, background process and cleanup to an immutable, authorized agent attempt; do not equate an agent's self-reported metadata with an OS principal. |
| Foreground command planning and execution | `internal/runtime/shell/session.go`, `provider.go`, `environment.go` | Preserve workspace authorization, effective command review, shell selection, CWD, output limits and control approvals. |
| Background processes and execution journal | `internal/runtime/shell/process.go`, `execution.go`, `process_tree_windows.go`, `process_tree_unix.go` | Retain one owner for start, status, stream, stop, terminal event and teardown, including cancellation and retry generations. |
| Existing Linux-only sandbox adapter | `internal/runtime/shell/agent_command_sandbox_linux.go`, `agent_background_sandbox_linux.go`, `agent_command_sandbox_other.go`, `agent_background_sandbox_other.go` | Migration input only. Neither an unconnected `host` policy nor non-Linux `nil` providers constitute native support. Do not remove them until a safe cutover passes acceptance. |
| JSON configuration and root identity | `internal/config`, `internal/configformat/path.go`, `internal/application/config.go` | One canonical owner for config generations, typed mutations, recovery and runtime reload. |
| Managed credential facade and inventory | `internal/secretstore`, `internal/secretinventory` | Preserve all supported consumers while moving storage and key operations behind a broker-owned authority. |
| Domain credential consumers | `internal/auth`, `internal/config/tunnel_secret.go`, `internal/oauth`, `internal/upstream`, `internal/llm`, `internal/telegram`, `internal/integrations/typesafe` | Preserve domain-scoped permission, lifecycle and credential identity; prevent raw secret export through unrelated settings updates. |
| Runtime and managed service | `internal/cli/serve.go`, `internal/runtime/controlserver`, `internal/service`, `Makefile` | Maintain the selected config root, a durable service identity and developer `go run` restart behavior. |
| Desktop and client projections | `internal/runtime/desktopprotocol`, `internal/runtime/desktoptransport`, `desktop/src-tauri`, CLI/TUI/Telegram | Consume authenticated Go-owned operations, never create another credential writer or bypass broker authorization. |
| Managed third-party executable installation | `internal/integrations/managedasset` and the integration-specific Go managers | Binary acquisition, verification and repair remain separate from native agent process security and credential storage. |

Today `secretstore` encrypts files with AES-GCM, but
`internal/secretstore/crypto.go` keeps the master key in the same selected
config root as the encrypted secret files. `internal/secretstore/store.go`
also interprets an empty `Set` value as deletion; the file backend's
transaction mutex is process-local. `internal/config/config.go` persists a
full config snapshot and the associated tunnel secret in separate steps.
These are migration hazards; file encryption and in-process locking alone
must not be advertised as protection against a native child process running
with the same file permissions.

The current Desktop Unix socket checks the current UID and the Windows named
pipe permits the current user. The loopback runtime control endpoint stores
its bearer token in the config root. Those existing transports are useful
implementation references, but **none** authenticates an independent,
less-privileged native agent identity against a protected vault. A broker
must have its own trust boundary; copying Desktop session or runtime-control
credentials into the broker would not establish one.

## Principals and guarantees

| Principal | Expected authority | Must not acquire implicitly |
| --- | --- | --- |
| Trusted operator/developer | Owns installation and explicit provisioning, selects the real config root and authorizes privileged mutations. | Agent identity or approval cannot be inferred merely from a shell environment variable. |
| CodeMCP runtime | Orchestrates authenticated tools, workspaces, policy, process launches and client operations. | Direct vault writer/key custodian authority by accident of config-path access. |
| Native managed-agent worker | Runs arbitrary native commands using a separately permissioned OS identity and explicitly shared workspace/toolchain/cache paths. | Operator home/config root, broker database/key, broker IPC and privileged service lifecycle. |
| Protected credential broker | Owns the encrypted vault, key custody, configuration/credential mutation authority and scoped operations. | Unauthenticated or agent-forged access, raw value export to untrusted workers, implicit rekey or missing-state initialization. |
| External service/client | Receives only intended service credentials and redacted status under explicit scopes. | Local privileged broker control, raw backup/keys, or another workspace's credential identity. |

Native execution is **not** a filesystem sandbox. A child under the same OS
identity as the trusted operator can read any operator-readable file and may
connect to same-user services, regardless of `HOME`, `CM_CONFIG_DIR`,
command-text validation, `cwd`, PATH filtering or JSON config permissions.
Environment-based approval and redaction are defense in depth, not an
independent access-control boundary. A broker process running as the same
user with a same-user-accessible key or token is likewise insufficient.

Strong confidentiality for CodeMCP-managed credentials requires two
enforceable protections:

1. Native untrusted commands execute under a **distinct OS principal** with
   limited filesystem access. The operator grants narrowly scoped access to
   the selected workspace, writable agent scratch and approved executables.
2. Broker credentials, keys, IPC and database files are held by a principal
   that the native worker cannot impersonate or read. Every broker operation
   authenticates its actual caller and checks an operation-scoped grant at
   the final service owner, independent of workspace/config/env inputs.

The trusted runtime may legitimately request actions on behalf of an agent,
but that does not imply exposing raw keys or an unrestricted forwarding
endpoint to the agent. The service must distinguish trusted controller
requests from arbitrary native worker connections and bind each grant to
the intended operation, actor and workspace.

### Platform-specific enforcement

| Platform | Protected identity and transport | Native process lifecycle |
| --- | --- | --- |
| Linux | A provisioned broker account and a distinct worker UID; vault directory and Unix socket ownership/modes with actual peer credential validation. | Process groups and bounded reaping; detached sessions require separately documented supervision. |
| WSL | Explicit Linux-distribution UID and socket permissions; a Windows host process or another WSL distro is **not** implicitly the same trust domain. | Linux process rules within the selected distro; Windows interop and mounted drives require independent access review. |
| Windows | Broker and worker identities with separate SIDs, carefully scoped ACLs and a named pipe that validates peer identity; a same-user DPAPI key alone is insufficient. | A Job Object with kill-on-close and verified child assignment; console signals alone do not cover all descendants. |
| macOS | A provisioned helper/service identity, launchd service ownership, Keychain or protected key material and authenticated Unix IPC. | Process groups with explicitly verified limits around detached children. |

Provisioning or changing service accounts, ACLs, helpers and installers
requires an explicit trusted operator action. In a headless/no-admin host
without a demonstrably separate identity, the system must distinguish
`unprovisioned`, `locked`, `unavailable`, `incompatible` and `ready`.
It must not pretend that a same-user local service has the same protection.
If protected operation cannot meet its identity/IPC requirements, it fails
closed with actionable diagnostics. Unrelated nonsecret developer commands
may continue where their own authorization allows them.

**Residual scope.** This design protects CodeMCP-managed secrets from the
less-privileged native worker when OS permissions are configured and
verified. It does not prevent the trusted operator, administrator/root,
compromised privileged broker, or OS-permitted access to unrelated host
secrets. Passing secret-bearing host environment variables through
`inherit=all` deliberately exposes them to the child. Users must be able
to select and exclude inherited variables; service keys and broker
capabilities must never be introduced into the worker environment.

## Developer and runtime compatibility

The operator's canonical config root is `~/.cm` unless the caller explicitly
selects `CM_CONFIG_DIR` or `--config-dir`. This includes `go run .`,
`make run`, `cm serve`, source-built binaries, and managed startup/restart.
The root owns configuration and runtime metadata; vault storage and its keys
belong to the protected service identity. A managed-agent synthetic
`HOME`/`CM_CONFIG_DIR` is an ephemeral worker execution resource and
must **never** rewrite the developer's actual root or become the durable
credential identity.

`Makefile` presently runs Go with `GOCACHE` under the config root for
source commands, but `build` and some other targets use different cache
paths, and the inline assignment assumes a POSIX shell. The new native
developer workflow must align cache selection for build/run/restart and
support native Windows shells without depending on POSIX assignment syntax.
It must preserve host-installed Go, Rust, Python, Java, Node and other
toolchains without requiring Bubblewrap mounts.

`internal/service/service.go` already stages temporary `go run` binaries
by executable content, and `internal/service/development.go` can rebuild
them on managed restart. Keep this behavior. The protected broker must use
a persistent identity and a versioned handshake independent of the Go-run
binary path, build hash, PID or frontend rebuild. Starting, stopping or
restarting a dev runtime must not silently provision/uninstall the broker,
replace a master key, or reset an existing config root. A mismatched or
missing broker is a diagnosable state, not permission to start a new
unprotected vault.

Foreground and background managed agent commands must use the same launch
snapshot for OS principal, inherited environment, explicit overrides, PATH,
workspace, authorization and process ownership. Environment reference
expansion must be nonrecursive and based on a trusted immutable host
snapshot; on Windows variable names are case-insensitive. Reserved
control-plane variables cannot be replaced by untrusted settings. Per-agent
scratch and caches are removed only after owned processes terminate,
outputs are drained for a bounded period and process handles are reaped.

## Configuration, credential and migration contract

Keep nonsecret declarative settings in JSON; use one Go-owned transactional
config mutation authority with canonical root identity, cross-process lock,
monotonic revision and fresh-read compare-and-swap (CAS). A stale settings
snapshot cannot rewrite a newly rotated tunnel key. Distinguish a write that
has committed on disk from a reload that has applied in the live runtime;
failure to reload must not perform an unconditional stale rollback.

Credential operations are **Keep**, **Set**, **Clear** and **Revoke**, never
inferred from blank fields or a nonsecret config mutation. The broker-owned
SQLite registry stores encrypted immutable versions, identity/account
metadata, selection/pinning and last-seen timestamps with atomic
transactions. Repeating the same secret value may update last-seen without
creating another value version; changing it creates a distinct version
subject to CAS and explicit selection policy. Encryption keys must be
unreadable to the agent worker, and plaintext must not enter SQLite pages,
WAL, backups, argv, logs or general agent environment.

Domain migration covers auth, tunnel runtime/admin, OAuth, upstream,
cluster relay, Telegram, TypeSafe and LLM secrets registered in
`internal/secretinventory`. Browser-owned cookies/profiles retain their
separate owner. An authenticated broker facade replaces direct storage
access incrementally; CLI, TUI, Telegram and Desktop consume that facade,
never create independent stores.

Use an exclusive writer fence and a **backup-first** migration:

1. Inspect initialized-root and key identity, supported released schema
   baseline, every recognized secret and an encrypted consistent backup.
   Missing or corrupt existing state fails without generating a new key.
2. Enter staged migration, import and verify each legacy secret in protected
   memory, and compare account identity, encrypted round-trip and selected
   versions without exposing plaintext to logs or status.
3. Commit an atomic activation marker and root/config generation only when
   the broker is ready, all required domains are migrated and old writers
   are fenced. Do not permit concurrent writes to new and legacy stores.
4. Preserve old ciphertext and recovery material through an explicit
   rollback window. Resume interrupted migration idempotently or roll back
   to the verified snapshot; never erase legacy state on an incomplete
   attempt.
5. Permit retirement of legacy readers and Bubblewrap-only execution code
   only after the supported platform/credential/process acceptance suite
   passes. Downgrade must fail explicitly rather than open incompatible
   secrets with a fallback plaintext backend.

## Cutover and verification

| Gate | Required evidence before advancing |
| --- | --- |
| Data-loss guard | Disposable initialized-root fixtures prove missing/corrupt metadata, stale writes, blank credential updates and failed reloads cannot delete or regenerate real credentials. |
| Developer parity | `go run .`, `make run`, `serve`, installed binaries and managed restart preserve selected root and broker identity, with repeat restart/rebuild and cache-lifetime coverage. |
| Broker boundary | Different OS identities are demonstrated in real Linux/WSL, Windows and macOS tests; the worker cannot read broker files/keys or use authenticated privileged IPC. |
| Transactional storage | CAS races, concurrent independent processes, SQLite WAL recovery, key-loss states, backup and migration replay are exercised with synthetic secrets. |
| Native runtime | Managed foreground/background execution works on claimed OSes with correct worker identity, approved workspace, arbitrary toolchains, bounded streams, cancellation and reliable cleanup. |
| Client parity | Every supported domain and UI uses the same redacted Go authority, and capability denial cannot be bypassed by an agent-controlled environment or alternate client. |
| Release/retirement | Actual native acceptance, diagnostics and reversible rollout have passed before legacy sandbox and file store code is removed. Cross-compilation alone does not certify native behavior. |

All destructive, security and stateful tests must use disposable fixture
roots/identities, never the operator's live `~/.cm`. Linux-only mock success
does not establish Windows or macOS compatibility. Until all applicable
gates pass, the current implementation remains the operative behavior;
unverified new security claims are not exposed as already available.
