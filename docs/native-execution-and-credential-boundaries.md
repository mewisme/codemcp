# Native execution and protected credential boundaries

This document defines the intended security and compatibility contracts for
CodeMCP's native process execution and protected credential service. It is an
architecture specification, **not a description of already shipped behavior**.
The default implementation still uses Bubblewrap for Linux managed-agent shell
commands, while non-Linux default managed-agent execution remains unavailable.
An opt-in native foreground/background launcher contract and platform-native
OS principal preparation now exist, but no protected broker currently installs
or authorizes that launcher. This is a staged code path, not an operational
cross-platform worker or evidence of protected credential isolation. The readiness-only broker bootstrap and provisional SQLite vault are not
production credential authorities. Independently provisioned key custody,
authenticated vault IPC and reversible credential migration remain unavailable.

## Authority and existing implementation

| Responsibility | Existing owner and relevant source | Contract |
| --- | --- | --- |
| Managed-agent identities and attempts | `internal/agent`, `internal/tools/runtime.go`, `internal/runtime/shell/ownership.go` | Bind each command, background process and cleanup to an immutable, authorized agent attempt; do not equate an agent's self-reported metadata with an OS principal. |
| Foreground command planning and execution | `internal/runtime/shell/session.go`, `provider.go`, `environment.go` | Preserve workspace authorization, effective command review, shell selection, CWD, output limits and control approvals. |
| Background processes and execution journal | `internal/runtime/shell/process.go`, `execution.go`, `process_tree_windows.go`, `process_tree_unix.go` | Retain one owner for start, status, stream, stop, terminal event and teardown, including cancellation and retry generations. |
| Existing Linux-only sandbox adapter | `internal/runtime/shell/agent_command_sandbox_linux.go`, `agent_background_sandbox_linux.go`, `agent_command_sandbox_other.go`, `agent_background_sandbox_other.go` | Migration input only. Neither an unconnected `host` policy nor non-Linux `nil` providers constitute native support. Do not remove them until a safe cutover passes acceptance. |
| Staged native execution contract | `internal/runtime/shell/native_agent_launch.go`, `native_worker_process.go`, OS-specific launch preparation, `session.go` and `process.go` | Requires an explicitly installed launcher, matching managed-agent context, rooted workspace, independent agent state root, distinct kernel principal and an independent readiness check per attempt. A missing or denying native launcher never falls back to same-user native execution. A separate, explicitly operator-selected global `shell.execution.mode=host` is an intentional unprotected trust choice, not an isolation fallback: managed commands run with the controller's OS identity and can access any host files or credentials permitted to that identity. This mode is not broker-backed, must never be reported as an OS-isolated worker, and is not enabled by a workspace-controlled file or a missing broker. |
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

### Operator-approved broker and worker provisioning lifecycle

The native broker must never provision its own privileged OS identity from
`go run .`, an agent tool call, a developer restart or an unauthenticated
network request. A trusted local installer runs a separate, explicit
install/repair/uninstall operation after showing the affected OS accounts,
paths and permission changes. The execution boundary is the host's normal
administrative authorization; a CodeMCP configuration flag, process token
string or same-user daemon does not grant administrative rights.

Before **install**, require real, independent broker, controller and worker
principals and an existing approved staging/storage layout. On Linux/WSL,
validate dedicated non-root UIDs, primary and supplementary groups, private
vault key/database ownership, group-scoped socket access and distinct worker
UID/GID; do not infer WSL Windows-side isolation from Linux UID checks.
Linux storage preflight rejects known network/Windows-backed filesystem types
(9p/DrvFs, FUSE, NFS, SMB/CIFS, NTFS) through the opened directory descriptor.
Unknown mount types are not proof of independent Windows-host protection;
deployment still requires an OS-level access review. On Windows, require
independently provisioned broker and worker SIDs, explicit service-account
logon rights, verified pipe DACLs and protected storage ACLs.
On macOS, require a separately provisioned launchd service/helper identity,
authenticated Unix peer credentials and independently protected key custody.
Unsupported host account/ACL checks must report `unsupported` rather than
silently falling back to the operator's identity.

**Repair** must inspect the existing owner, account identities, service
registration, socket endpoint and storage metadata before any write. It must
refuse changed account identities, symlink/path aliases, unexpected owners or
incompatible vault schema; never reset an existing key, rekey credentials,
delete the database, or reuse a worker-owned directory as broker storage.
**Uninstall** must stop and verify ownership of the exact installed service,
release only its owned runtime socket and ephemeral worker resources, and
retain protected key/database, legacy configuration and recovery metadata by
default. Purging persistent credentials requires a separate explicit,
authenticated destructive operation with independent recovery checks.

For headless or no-admin hosts, present the missing administrative capability
and the exact readiness blocker; do not request interactive elevation from a
managed worker. The broker's status-only endpoint and storage verifier are
diagnostic components, **not** an installer, proof of a privileged grant or
authorization to launch protected workers. A developer may still run
non-secret commands according to ordinary shell policy, without claiming that
those processes are protected native workers.

The `internal/credentialbroker/provision.VerifyReadiness` preflight inspects
already-provisioned Linux identities and broker-owned storage for an explicit
install/repair/uninstall intention. Its `InspectionAcknowledged` field opts in
to a **read-only inspection**; it is not an authenticated operator approval,
install operation, or privilege capability. `PrerequisitesVerified` confirms
only the existing account and storage prerequisites; `NativeWorkerReady` remains
false. The caller still needs independently authenticated administrative
authorization and a real privileged installer before making any OS changes.
Unsupported platforms return an error rather than impersonating the operator.
`provision.PreviewOperatorProvisioning` additionally produces a deterministic
read-only operator review manifest for Linux/WSL: expected distinct service
accounts, private directories and data-retention guarantees for install,
repair and uninstall. It refuses path aliases, overlapping operator roots and
incompatible principal identities. The manifest is a proposal, not observed
OS ownership evidence and not a privileged installer; Windows/macOS plans
remain unsupported until independent OS service/ACL proofs exist.
The headless CLI exposes the same read-only inspection as
`credentialbroker --inspect-provisioning --provision-operation=install
--inspection-acknowledged` with explicit broker/controller/worker identity and
storage path flags. Its JSON output distinguishes verified prerequisites from
protected native-worker readiness (always false). Missing acknowledgement,
unsupported identities and unsafe storage fail with sanitized blocker reasons;
the command never installs, repairs, uninstalls, or deletes anything.
For an operator-facing, read-only proposed provisioning manifest, use
`credentialbroker --preview-provisioning --provision-operation=install
--provision-platform=linux --inspection-acknowledged` and provide all three
`--*-account`, `--*-uid`, `--*-gid`, `--runtime-*`, `--storage-root`,
`--key-file`, `--database-file` and repeated `--operator-config-root` flags.
Select `--provision-platform=wsl` for an actual WSL host; mismatched hosts are
rejected. This returns JSON describing expected ownership, planned human review actions,
observed OS-account/directory/service-unit metadata, and credential retention.
The `os_review` steps are non-executable (`execution_supported=false`); this
preview never mutates resources or grants native access. Top-level
`protected_credentials_ready`, `native_worker_ready`, and
`privileged_changes_applied` stay `false`; operator review is not a grant.
The existing private broker runtime directory (`0700`) is not itself a
controller-reachable Unix socket directory. A separate broker-owned setgid
socket directory with an explicitly provisioned, restricted socket-access
GID and group-traverse rights is still required before authenticated live IPC
can be deployed. The read-only provisioning preview now optionally accepts
`--provision-socket-path`, `--provision-socket-group`, and
`--provision-socket-gid` together. It checks the dedicated socket group,
controller membership, worker exclusion, socket-parent owner/mode `02710`,
and existing endpoint owner/mode `0660`, without changing host permissions.
Absence or ambiguous evidence remains a blocker, not proof of deployment.
For service provenance review, the CLI accepts paired
`--broker-service-executable` and `--broker-service-sha256`, plus
`--broker-service-config-sha256` and the complete socket review. Verification needs
an independently root-owned `/etc/codemcp/credential-broker.policy` matching
the declared `exec_start`, `sha256` and `config_sha256` values, root-controlled binary/parent paths, the installed unit's
required restricted directives, and no unreviewed systemd drop-ins or competing
sources. An optional bounded `systemctl --system show` probe now also checks
the system manager's effective service properties and cross-checks its
`MainPID` against `/proc/<pid>/status` UID/GID/supplementary groups. Only an
unambiguous, currently running and independently attested instance may set
`os_review.unit.effective_verified=true`; missing/malformed manager data, an
unexpected group, unverified process identity or conflicting overrides keep it
false with a diagnostic. Passing that review is **not** native READY or
permission to install or mutate the service.

The reviewed broker command is
`credentialbroker --service-policy=/etc/codemcp/credential-broker/service.json`.
This flag accepts no other broker mode or configuration flag. The fixed policy
is a root-owned, single-link `0644` regular file under root-owned directories
without group or other write permission. Startup opens the directory chain
without following links and rechecks file identity, ownership, size and
timestamps after reading. The JSON contains configuration and key paths, never
key bytes. Unknown fields, duplicate fields including Unicode case aliases,
unsupported versions and malformed input are rejected.

A version 1 status-only policy has this shape; the IDs and paths must match
separately provisioned identities and socket permissions:

```json
{
  "version": 1,
  "socket": "/run/codemcp/broker-ipc/broker.sock",
  "broker_uid": 31001,
  "controller_uid": 31002,
  "socket_gid": 31004
}
```

For worker operations, an optional `worker` object adds `config`,
`grant_key_file`, `nonce_dir`, `helper_socket` and optional `supervisor_id`.
Its `config` uses the same worker configuration as the helper policy:
broker/controller UID/GID, staging parent, lease directory and exact operator
configuration roots. The grant key remains a separately provisioned
broker-owned private file. The helper socket and supervisor digest must match
the independently reviewed helper and process configuration. Provisioning
review pins the full service policy digest, checks those relationships and
includes only its broker replay and lease directories in the additional write
scope. Replay storage and key paths cannot overlap approved worker workspaces.
A missing runtime-policy digest cannot establish a complete service review.
Both status and worker modes reuse the existing broker services; they never
claim protected credential or native-worker readiness.

The broker library offers an optional Linux/macOS `scope.inspect` transport,
separate from the status-only command entrypoint. It requires a real broker UID,
kernel-verified controller peer UID, independently configured HMAC authority
and a broker-owned durable one-use nonce store. It acknowledges a valid scoped
request with `NOT_READY`, never credentials or native-worker authorization.
The Linux CLI offers an explicit `--serve-scoped-inspection` mode with
`--scope-auth-key-file`, `--scope-nonce-dir`, `--scope-domain`,
`--scope-account`, and `--scope-name` as independently provisioned inputs.
It must run under the broker's non-root UID with no extra supplementary groups
or retained effective/permitted/inheritable capabilities. The key file must be
broker-owned, exactly 32 bytes, mode `0400`, on a trusted local filesystem under
a broker-owned private `0700` directory. The Linux key reader pins each
non-symlink path ancestor and the final regular-file inode with directory
file descriptors, then rechecks the opened/linked identity and file metadata
before accepting the key, rejecting hardlinks, permissive ancestors and
unsupported shared filesystems; the key is read only from a protected
file, never from a command-line value or environment variable. The controller
must receive any corresponding signing authority through a separate protected
operator-approved channel, not by relaxing the broker file's permissions.
The nonce directory must already be private and broker-owned; the Unix endpoint
must already have an independently provisioned socket group/setgid directory.
The controller can query the same endpoint with `--inspect-scope`,
`--scope-auth-key-file` pointing to a separately operator-provisioned
controller-owned private `0400` signing key, and matching scope flags. The
controller creates a fresh signed nonce and verifies the broker peer UID and
endpoint inode; the response remains `NOT_READY`. The CLI never exposes key
material in its output. The transport *only* accepts `scope.inspect`.
A protected OS-managed broker, worker grant dispatcher and privileged helper
remain prerequisites for native execution, and this command is not their installer.

Linux worker-service resource handoffs now require a separately provisioned
broker-owned private lease directory. The durable journal binds each attempt,
workspace, worker identity and resource inode to pending/ready/releasing/released states.
Missing or corrupted records and changed OS evidence fail closed across
restarts. Release persists its intent and staging-parent inode before calling
the helper, revoking provision/verify authority while cleanup is pending.
Authenticated retries can finish an interrupted pending or ready handoff, or
confirm removal after a lost helper reply, only against the same recorded
parent and root. Released tombstones never authorize deleting a replacement
root. The journal is not itself a privileged OS worker issuer: real
independent worker identity, scoped grants and kernel access probes remain
mandatory before native execution can be enabled.
An optional `HMACGrantAuthority` now validates a per-operation, per-workspace,
per-attempt signature over broker/controller UID, native worker UID/GID and
root/workspace paths, with a short issuance window and mandatory durable
single-use broker-owned nonce store. Supplying a signed grant through a
caller-controlled context is not authority unless its complete authenticated
scope matches and its replay marker can be atomically consumed; altered,
expired, missing and duplicate grants are refused. This validates broker-side
grant intent but does not by itself verify a Unix peer or provision OS accounts.
A Linux-only privileged-helper Unix connection handler supports explicitly
authorized `worker.provision`, `worker.verify` and `worker.release` resource
operations. It checks connection-time `SO_PEERCRED` and per-packet `SO_PASSCRED`
credentials against the preprovisioned broker UID/GID/PID, root helper
capabilities, strict bounded JSON, exact signed operation scope and durable
lease state. Verification requires independent kernel worker-access evidence.
Provision and release bind mutation to the leased root inode and verify the
resulting ownership or absence.
These resource operations do not launch worker processes. The helper uses a **separate root-owned**
private `0700` durable nonce store with root-only filesystem checks; reusing
the broker UID-owned replay directory is explicitly rejected. The Linux wire protocol v2 binds a domain-separated SHA-256 digest of the complete request to the verified response, alongside the signed grant nonce. A Linux client now verifies the
privileged root peer via `SO_PEERCRED`, strict response nonce, timeouts, and the
pre/post socket and parent inode identity. The helper listener requires an
operator-provisioned root-owned `0710` directory in the broker's primary GID,
with root-owned `0660` endpoint; replay markers remain under an unrelated,
root-owned, private `0700` directory. Neither the broker nor a worker can
install or repair these resources through the helper.

Helper service startup holds an exclusive filesystem lock in the protected
socket directory until connection handling and shutdown finish. The lock inode
is retained across restarts. A stale socket left by a crashed helper is removed
only after a bounded connection attempt returns `ECONNREFUSED` and the original
root-owned socket and parent inodes are revalidated. Live listeners, ambiguous
connection failures and replaced endpoints prevent startup.

The operator helper review decodes the same runtime policy as `workerhelper`
and compares its broker/controller IDs, operator roots, socket, replay,
staging and lease paths with the proposal in addition to checking the file
digest. Helper previews require `--worker-staging-parent` and
`--worker-lease-dir` alongside the helper executable, policy digests and
endpoint options. The staging parent is controller-owned `0711` in the
broker's group: the controller can allocate roots, while the broker and
worker can traverse to the exact private root without directory read or
write access. Each worker root itself remains `0700`. The lease directory
remains broker-owned `0700`. The resource-only helper's systemd write scope includes only
its socket directory, replay directory and staging parent; lease journals
remain read-only to the helper. Effective service review accepts systemd's
serialized executable metadata and reordered capability/path lists while
rejecting extra arguments, capabilities or writable paths.
Effective verification also checks the declared device, filesystem, home,
kernel, cgroup, address-family, architecture and process-hardening settings;
missing or weakened live properties prevent verification.

The Linux `worker.LinuxController` client owns trusted controller worker
requests and is used by `credentialbroker --call-worker-operation`. It validates
the actual controller UID/GID, supplementary groups and capabilities, reads its
private signing key through pinned no-follow descriptors for every request,
and rechecks identity before broker IPC. The signing key cannot overlap the
workspace, worker root or broker socket directory. Provision requests carry
separate provision and verify grants with fresh nonces; key bytes are cleared
before socket I/O. The broker remains responsible for authenticating each
operation and consuming its durable replay marker.

An opt-in Linux native broker resource gate now derives these requests from
the trusted agent identity and full workspace scope. The exact identity key,
including its attempt generation or session digest, becomes the broker attempt
identifier. Cleanup uses the manager's stored scope and identity; a foreign
managed context cannot replace it. Existing worker-owned roots request broker
verification instead of another provisioning handoff. The broker journal and
inode checks remain authoritative; local ownership alone cannot establish a lease.

Linux root allocation now reserves an unpredictable, empty controller-owned
`0700` directory directly under the configured staging parent. It pins parent
and root inodes through no-follow descriptors and validates the configured
controller, scope, protected paths and local filesystem before publication.
Foreground and background admission run before reservation; environment
construction leaves the subtree empty for the privileged broker to create.
Reservations remain bound to their original workspace, attempt and launcher.

Cleanup can discard an empty unpublished reservation through its original
inode proof. Failed or canceled allocations retain their cleanup capability,
and rejected reservations cannot be adopted by retry. A broker handoff
permanently disables local discard, including after an uncertain IPC result;
subsequent cleanup requires the broker's durable lease authority.

Runtime activation still requires an independently privileged process launcher
and real host verification. A non-root controller cannot switch to a distinct
worker UID merely by setting subprocess credentials. Resource-operation
success and status inspection therefore cannot enable the native launch
readiness gate.

A staged `LinuxProcessSupervisor` provides the separate process authority for
that integration. Launch grants bind an execution ID, exact arguments,
explicit environment, working directory and complete worker-root lease through
a SHA-256 request digest. The broker must persist the selected supervisor
policy identity on the ready lease before helper launch; that ownership remains
on releasing and released records. A helper without the matching supervisor
cannot release a previously supervised root. Invalid UTF-8 is rejected before hashing. The
execution ID is also the durable one-use grant nonce, so completed liveness
records can be retired without permitting execution replay.
Each signed authorization is one-shot even when subsequent local admission or
launch fails; another attempt requires a new execution ID and grant.

The supervisor requires separately provisioned root-owned state and a dedicated
root-owned cgroup v2 subtree with the memory and pids controllers enabled.
Process and memory limits are explicit. Launch uses `CLONE_INTO_CGROUP` before
worker code runs, with distinct UID/GID, no supplementary groups and inherited
`NoNewPrivs`. Missing clone, controller or `cgroup.kill` support fails closed.
This requires an additional operator-approved cgroup write scope; the current
resource-only helper service policy does not provide that authority.

Provisioning previews can now include the helper's complete process configuration
using `--helper-process-state-dir`, `--helper-process-cgroup-root`,
`--helper-process-max-processes`, `--helper-process-max-memory-bytes` and one or
more `--helper-process-workspace-root` arguments together
with the existing helper review flags. The configuration must match the pinned
runtime policy exactly, including its limits. A changed policy digest alone
cannot substitute a different process scope.

The opt-in process profile retains `ProtectSystem=strict` and `PrivateTmp=yes`.
It proposes `ProtectHome=tmpfs`, then exposes only the explicitly reviewed
workspaces with `BindPaths` and writable exceptions. Each launch must match an
exact workspace root in the pinned supervisor policy. Workspace roots cannot
overlap one another, private broker/helper resources or operator configuration.
Workspace paths use literal systemd path encoding, including spaces; effective
bind checks preserve the exact source, destination and recursive mount setting.
Distinct worker
credentials, broker file protection and access probes remain mandatory.
Device, kernel, privilege and capability restrictions remain in the proposal.
Alongside the workspace bindings, the cgroup hierarchy is proposed read-only through
`ReadOnlyPaths=/sys/fs/cgroup`; only the explicit dedicated cgroup subtree and
root-owned `0700` process journal join the helper's writable paths. The subtree
needs an independently managed lifecycle and controller delegation; setting
`Delegate=yes` on a different service does not grant an arbitrary external root.

The preview reports process directory metadata and effective unit settings
separately from mount-namespace and kernel authority. Matching ownership and
systemd properties cannot establish cgroup placement, limit writes, process-tree
termination or workspace access in the live service namespace. Those checks
remain unverified and block activation. The offline reviewer accepts the exact
cgroup review step, preserves its scope in the review digest, and still requires
a separate privileged executor for any host change.

With `CM_CONFIG_DIR` set to an isolated test directory, Linux operators can run
`CM_NATIVE_WORKSPACE_MOUNT_TEST=1 go test -count=1 -run '^TestNativeWorkspaceServiceMountContract$' ./internal/credentialbroker/provision`.
This uses the current unprivileged user's service manager and disposable files
to verify a writable workspace binding with spaces, hidden private home content,
an unchanged unrelated file behind a read-only mount, and live path-property
serialization. It requires private user namespaces, the user's service bus and
temporary directory creation under `/run/lock`. The fixture removes its unit
and files. It proves that mount contract for the current UID; distinct worker
identities, privileged helper capabilities and cgroup authority need their own
acceptance checks.

Working-directory and executable descriptors are opened with worker filesystem
credentials on a locked helper thread, with supplementary groups cleared for
those checks and all helper credentials restored before the thread is released.
Pinned directories reject symlink escapes. Control and credential descriptors
remain close-on-exec. A readable shebang script receives only its own pinned
file as an additional descriptor; its interpreter sees a descriptor path as the
script filename. The shell adapter still needs to preserve normal script-path
behavior through its canonical shell-provider invocation.

Root-owned records persist launch intent before cgroup creation and contain
lease identities and command digests, without persisting command arguments or
environment values. Startup stops recorded orphan groups and rejects unknown
groups, damaged records and changed cgroup identities. A reaped leader's
remaining descendants are killed through the cgroup, including detached process
groups. Cleanup records quiescence before removing the cgroup, then marks the
execution finished. Resource release requires finished records and absent
cgroups. A closed supervisor retains the release fence, and replacement requires
its clean shutdown plus the exclusive state lock.

Staged Linux transport APIs now connect `LinuxController.LaunchProcess` to a
broker proxy and the protected helper. The broker uses a separate
`<resource-socket>.process` Unix packet endpoint; the existing resource/status
stream endpoint and helper resource frames remain compatible. Both process
hops transfer exactly three pipe or null-device descriptors with
`SCM_RIGHTS`, installed atomically close-on-exec. Every packet must carry kernel
PID, UID and GID credentials matching its original connection peer. Borrowing a
connection from another process does not transfer its authority.

The broker pins the endpoint, protected parent and persistent exclusive lock,
and prepares the lease before forwarding launch. The helper admits process
frames only when its independent supervisor is configured. Start and terminal
receipts bind the entire request digest and execution ID. A start receipt is
not an exit result; terminal success requires confirmed cleanup and an explicit
exit code. Known leader exit codes remain available when cleanup is uncertain.
Cancellation and disconnect stop the session's own process. Listener shutdown
cancels and drains bounded handlers before unlinking the pinned socket or
releasing its lock. Failed startup, malformed replies and lost connections
never claim cleanup success.

The native runtime now has a staged Linux broker process adapter. It forwards
the canonical shell-provider executable, arguments, environment and working
directory from a fixed snapshot, rejects changes before launch, and obtains
the exact reserved root inode only after broker handoff. Foreground and
background managers consume broker completion and explicit stdio pipes rather
than waiting for a controller-owned child. They report no local PID for a
broker-owned process; the managed process ID still identifies its lifecycle.
Foreground cancellation reaches the broker session. Background launch remains
cancellable during admission, then detaches from the completed tool request.
Stop, shutdown and cleanup still require the broker's process-tree outcome;
missing completion evidence retains the worker root for recovery.
Broker sessions distinguish graceful stop from forced cancellation. A graceful
request sends authenticated, execution-bound `SIGTERM` to the retained worker
child handle and receives a signal acknowledgement; exit and cleanup still need
a terminal receipt. The helper signals under the worker's credentials on a
locked thread and verifies restoration before releasing that thread. This uses
the existing restricted capability set. Forced stop and disconnect retain
cgroup cleanup. A backend without graceful signalling reports that limitation
without converting the request into forced cancellation.

The process proxy, supervisor and runtime adapter require the coordinated broker
and helper service policies and independently verified readiness. Operator provisioning and real distinct-UID
launch, descriptor, crash and reboot acceptance remain required. A helper
crash kills its direct worker leader; detached descendants remain contained in
the cgroup until privileged recovery stops them. Service-level crash cleanup
must be certified before native execution is activated. Changed cgroup identity
after a reboot currently requires operator recovery. Source tests and
cross-compilation do not establish those host guarantees.

The separate `workerhelper` CLI accepts `--policy=/etc/codemcp/worker-helper/service.json`
with exactly one of `--inspect` or `--serve`. The policy and signing key are
read from independent immutable, no-symlink, root-owned `0400` regular files
under root-only `0700` parents on trusted local filesystems, not from argv or
environment values. Live service entry requires exactly five kernel capabilities
(`CAP_CHOWN`, `CAP_DAC_OVERRIDE`, `CAP_FOWNER`, `CAP_SETUID`, `CAP_SETGID`), no extra effective,
permitted, inheritable, ambient or bounding capabilities, no unrelated groups,
and `NoNewPrivs=1`. No privileged source writes, service installation or
READY flag are performed automatically.
`CAP_DAC_OVERRIDE` is required to open and clean leased directories owned by
the worker with mode `0700`; UID 0 alone does not bypass those permissions
under a restricted capability set. The helper remains constrained by its
operator-reviewed filesystem write scope and authenticated leased operations.

Read-only provisioning preview accepts a coordinated helper executable,
executable SHA-256, private policy SHA-256, socket path, replay directory,
staging parent and broker lease directory.
The root-owned service provenance file must bind both digests, and the systemd
unit's `ExecStart` must include the explicit `--policy` and `--serve` flags.
The helper source policy file and runtime PID/permissions must be independently
verified before even the limited effective helper-service claim can be made.
Actual operator installation, independently authorized grant issuance, true
cross-UID live acceptance and positive rootless deployment proof remain absent.
The `workerhelper --diagnose` mode is non-administrative and reads only
nonsecret metadata of the pinned private policy file, root-owned socket
directory and replay directory. It cannot enumerate protected endpoints,
inspect signing keys, or claim native readiness. The provisioning preview now
includes `os_review_sha256` to detect plan changes between operator reviews;
the digest is neither a signed receipt nor a privileged action authorization.
The Linux/WSL operator intent evaluator validates the proposal digest and
produces a deterministic dry-run, but still refuses real install, repair or
uninstall without an independently root-authorized lifecycle executor.
This is a transport foundation, not an activated native execution path; worker
readiness remains disabled.
Cross-platform read-only principal preflight is staged in
`internal/credentialbroker/platform`: Linux checks existing broker/worker
identity metadata; Windows checks SCM service owner and conservative service/
named-pipe ACL allowlists without admitting worker SID; macOS checks launchd
service metadata and running process UID. These inspections never grant
worker readiness or install OS services. On Linux/WSL, a typed
`internal/credentialbroker/osprovision` operation proposal and consumable
operator approval receipt are a starting point for safe install/repair/uninstall.
Its experimental Linux filesystem adapter supports only allowlisted
root-anchored no-follow directory and unit operations with ownership markers,
atomic unit staging and systemd reload hooks. Creation or deletion of OS
principals and real root-authorized account/group/service management are not
connected; arbitrary existing files and protected credentials are preserved.
An operator acknowledgement or review SHA-256 alone cannot authorize OS writes.
Linux/WSL prototype privileged provisioning additionally requires independent
UID-0 authority in the initial user namespace, preinstalled root-only durable
one-time approval receipts and an exact bounded approval scope. Approved
principal operations use fixed native account-management commands with no
shell expansion and resource-owner checks. Systemd reload and resource repair
require separate explicit authority; the default developer and diagnostic
commands never invoke this execution path. Ownership marker checks include the
opened object's change timestamp as well as its device, inode, owner and
mode, refusing recycled-inode replacements even if their bytes match.

Windows now has a separate `internal/credentialbroker/windowsipc` local
named-pipe implementation with kernel process-token SID checks, explicit
worker-SID denial, protected broker-only replay storage and bounded signed
requests/responses. macOS has a separate `internal/credentialbroker/macipc`
read-only `helper.probe` IPC using launchd evidence, kernel peer UID and
scope-specific signed requests; the response is always `NOT_READY`.
Neither is wired to a privileged worker grant or certified on native hosts.

For repeatable native broker source and host verification, create an isolated test
directory under the project `.cm/tmp`, set `CM_CONFIG_DIR` to it, and run
`bash scripts/ci/native-broker-boundary.sh source`. This verifies Go tests,
vet and Windows/macOS IPC compile-only checks; it explicitly returns
`SOURCE_VERIFIED; NATIVE_NOT_READY; HOST_KERNEL_ACCEPTANCE_NOT_RUN`.
When an unprivileged Linux account has subordinate IDs, the `newuidmap` and
`newgidmap` helpers and private mount/PID namespace rights, run the same script
with `acceptance`. That mode sets `CM_BROKER_ROOTLESS_REQUIRED=1` and
`CGO_ENABLED=0`, and requires a successful multi-UID kernel DAC and authenticated
IPC test. Missing prerequisites or a failed test must return nonzero; a
regular Go test suite with a SKIP is never kernel acceptance. Even a positive
Linux result cannot certify native Windows SCM or macOS launchd service grants.
No test script changes host accounts or privileged services.
For non-admin cross-platform diagnostics, use `go run ./cmd/brokerplatform
--inspect --broker=<OS-account-or-SID> --controller=<OS-account-or-SID>
--worker=<OS-account-or-SID>` together with `--endpoint`, `--service`,
`--helper` on Windows/macOS, or `--storage-root`, `--key-path`,
`--database-path` on Linux. The output always states
`native_worker_ready=false`, and the command returns a nonzero exit status
until separate host acceptance evidence exists. On Linux, valid storage
provenance is not evidence that an OS-managed broker service or endpoint is
running; those read-only flags remain false. On WSL with Windows interop,
`bash scripts/ci/windows-broker-native-tests.sh` builds and runs the Windows-native
platform, named-pipe, provisioning and CLI unit tests from a project-owned
isolated `CM_CONFIG_DIR`. This checks Windows API behavior rather than merely
cross-compiling, but does not create or verify a production SCM service.
On an operator-owned macOS host, `bash scripts/ci/phase4-macos-native.sh source`
runs actual Darwin unit/race tests, vet, and helper/controller builds in an
isolated project `.cm/tmp` test directory. It refuses non-Darwin hosts and
never installs launchd services or grants. macOS provisioning now requires
approved SHA-256 binary identities and Apple Team IDs, code-signature checks,
root-owned no-follow paths and single-use durable receipts. Windows SCM
provisioning also requires an independently pinned authorization key and
signed operator scope, not merely an elevated process; a missing trust anchor
keeps native mutation blocked. Kernel DAC isolation, privileged endpoint
denial and real cross-principal service restarts must still be demonstrated
before the native worker broker can claim readiness.

The macOS broker launchd job includes
`--service-policy=/Library/Application Support/CodeMCP/broker-service.json`
as a single argument. The fixed policy is root-owned mode `0644` under a
root-owned `0755` parent. It declares version 1, broker/controller UID and GID,
worker UID, a separate socket group, a socket under `/private/run/codemcp/`,
an operation-key path, a private replay directory under `/private/var/db/`,
executable SHA-256, root-helper policy SHA-256 and inspection scope. It contains
no key bytes. Provisioning receipts bind `broker_policy_sha256`; the native
provisioner checks the installed bytes and identity/image relationships before
mutation and activation verification.

Startup pins and checks the root-owned policy, executable and exact launchd
arguments, verifies the broker's real/effective UID/GID and groups, and matches
the root-helper policy to the broker/worker identities. Helper workspaces
cannot overlap private broker state. Without worker policy blocks the broker
uses the shared Unix `scope.inspect` service and reports `NOT_READY`; the root
helper serves authenticated probes. Matching worker blocks select the shared
Go worker resource API and the independently authenticated helper operations.
These transports do not enable process launch or credential mutation authority.

The shared operation-key reader and durable nonce store support Linux and
Darwin through platform adapters. Darwin requires local filesystems and checks
ACL metadata through an inherited descriptor passed to the fixed system
`ls` binary with an isolated environment. ACL grants are rejected; deny-only
entries are permitted. Key reads recheck inode, permissions, link count and
timestamps; nonce markers remain bound to the controller/broker identity and
are never removed to revive a consumed request.

Root-helper socket startup holds a private exclusive listener lock before
inspection or bind. Only a pinned root-owned socket proved disconnected may
be reclaimed. Live listeners, uncertain probes and changed identities remain
untouched. Shutdown removes only the created socket while retaining the lock
through handler cleanup. Actual launchd, ACL, distinct-principal and restart
acceptance must still run on an isolated macOS host.

The Go worker service also supports Darwin staging-root inspection and the
shared Unix durable lease journal. Broker and controller accounts must have
distinct existing UID/GID pairs; the service must run as the dedicated broker
without foreign supplementary groups. Staging paths are walked through
no-follow directory descriptors. Darwin uses metadata-only `O_EVTONLY`
handles so the broker can pin a private worker directory without gaining
content access. Each descriptor must refer to a local filesystem with no ACL
allow grants. Worker roots must have the exact expected UID/GID and mode 0700;
Darwin permits the single directory link reported by APFS. Symlink aliases
such as `/var` must be resolved to their concrete path before provisioning.

Lease directories remain separately provisioned, broker-owned and private.
The shared journal binds the full isolation policy, root device/inode,
workspace and attempt. Pending handoffs and release tombstones survive
restarts; missing initialized state, ambiguous JSON and unsafe lock/journal
files are rejected. Writers hold an exclusive file lock through atomic
replacement and directory sync. Darwin additionally requires `F_FULLFSYNC`
before rename and after directory sync; failure is reported without claiming
a durable handoff. The service requires separately provisioned grant keys,
replay stores and the root helper's OS authority.
The Darwin OS authority implements privileged ownership transfer and access
probes under the exact worker UID/GID with no supplementary groups. Each
operation reads the broker's policy-bound lease under a shared lock and checks
the expected root inode and operation state. Operator roots and the workspace
must have trusted, local, no-follow paths; returned access evidence is checked
against the complete requested scope. Release refuses a lease associated with
a process supervisor until that supervisor's stop authority is implemented.
The helper dispatches resource operations only when its installed policy and
the broker policy explicitly enable matching worker configurations.

The helper policy's optional `worker` object contains `config` (the canonical
Go worker `Config` fields), `worker_gid`, `workspace_roots`, `grant_key_path`
and `grant_nonce_dir`. Its broker UID/GID must match the helper's controller
UID and socket group; the worker UID remains the separately pinned
`worker_uid`. Controller, broker and worker identities/groups must remain
distinct. The workspace list contains exact canonical roots, while each signed
grant binds its workspace ID, attempt ID, resource root and operation. This
allows new attempts without rewriting the installed helper policy.

The broker policy's matching `worker` object contains its private
`grant_key_path` and `nonce_dir`. These are separate from the inspection key
and replay directory. The helper has a root-owned private grant-key copy and
a separate root-owned grant replay store; its transport key copies remain
distinct from the grant key. Each key is separately installed as mode 0400
under a private mode-0700 parent. No key bytes travel in policy JSON, argv,
environment values or IPC messages. The operator/controller's private signing
copy is supplied through the existing protected controller key-file input.
Provisioning binds the helper policy digest and checks the worker's primary
group against the approved account configuration.

Worker frames are limited to 64 KiB. Their transport MAC binds the signed
grant and leased inode; helper grant verification and replay consumption run
before any resource operation. Signed `APPLIED` receipts bind the request and
include complete access evidence only for verification. They never grant
native readiness. Both connection peers, process lifetimes and endpoint
identity are checked. Disconnects and extra frames cancel active operations;
helper work is additionally bounded by grant expiry. Transport and grant
nonces survive service restarts, and grant keys are cleared when their verifier
closes. The original probe keeps its 8-KiB bound and `NOT_READY` behavior.

The existing `credentialbroker --call-worker-operation` command now supports
macOS through the shared Unix controller. It requires the configured controller
UID/GID and declared groups, reads only its protected key file and issues exact
operation grants. Windows still requires its separate worker authority.

Unix cleanup first seals each directory under the controller identity before
opening its children. This prevents a worker from moving the helper's pinned
traversal into another location. Cleanup rejects hardlinks, special files and
foreign-owned descendants. Errors retain the lease and resource root. Before
changing a directory's owner, the helper durably records its relative path and
device/inode in a cleanup journal under its existing private grant-replay
directory. The journal binds the full worker policy, lease and staging-parent
identity. Retries accept a controller-owned descendant only when that exact
directory was recorded; replaced or unrelated directories remain fenced.

Cleanup records use separate file names from replay markers, private ownership,
an exclusive lock, atomic replacement, checksums and filesystem flushes. A
durable initialization marker distinguishes a new journal from lost initialized
state. Missing or corrupt initialized state is never regenerated. Directory
names remain case-sensitive in the journal. Helper startup binds the cleanup
store to its independently provisioned grant store; an unbound authority cannot
release resources.

After removing a worker root, the helper flushes its staging parent and a
scope-bound sync marker on the same filesystem before recording completion.
The marker also permits recovery after an interrupted flush. The broker does
not promote an absent `releasing` root to `released` without a helper durability
acknowledgement. Completed cleanup tombstones continue to reject replacement
roots. Unknown marker contents, foreign descendants, ambiguous ownership and
corrupt journals require operator reconciliation. Process supervision and real
host interruption/durability certification remain required before activation.

On an isolated Darwin root-helper test host with three existing, distinct
accounts and primary groups, the opt-in
`TestDarwinPrivilegedWorkerHandoffAccessAndRelease` fixture uses
`CM_DARWIN_WORKER_AUTHORITY_TEST=1`, `CM_DARWIN_TEST_BROKER_UID`,
`CM_DARWIN_TEST_CONTROLLER_UID` and `CM_DARWIN_TEST_WORKER_UID`. Run it with
`go test -count=1 -run '^TestDarwinPrivilegedWorkerHandoffAccessAndRelease$' ./internal/credentialbroker/worker`
and an isolated `CM_CONFIG_DIR`. It creates only disposable filesystem fixtures
and does not provision accounts or services. Passing it establishes those
kernel operations on that host; it does not certify launchd or IPC authority.

Windows service ownership uses an independent installer record and a unique
instance marker in the SCM service description. The installer flushes the
protected record before creating the service, and later inspection requires
the exact service resource and marker to match that record. A matching name,
account or executable alone cannot establish managed ownership. Retired
markers cannot authorize a replacement, and rollback is bound to the instance
created by that transaction. Existing services without this proof require
operator reconciliation; they are never adopted automatically.

Native installer transactions require a preprovisioned zero-length
`C:\ProgramData\CodeMCP\installer\events\.mutation.lock` regular file,
with one link, no reparse point, and protected SYSTEM/Administrators ownership
and ACLs matching the installer event store. An exclusive handle serializes
mutation until completion or rollback. Missing or unsafe lock files stop the
operation; waiting is bounded and cancellable. State and approval expiry are
checked again after the wait, before consuming approval. This service
ownership support does not establish SCM activation or native host acceptance.

The native directory adapter requires the fixed local NTFS broker parent
`C:\ProgramData\CodeMCP\broker` to be provisioned under protected
SYSTEM/Administrators control. It pins the volume and every path component
without following reparse points and keeps parent handles open while it opens
or creates the broker's `keys` and `journal` directories. Creation assigns
broker ownership and a protected DACL granting the broker full access and
denying the worker. Independent installer records bind volume, file ID and
creation time; an unsealed directory is not adopted by name.

Directory inspection and creation use a duplicated installer token with
`SeBackupPrivilege` and `SeRestorePrivilege` on a dedicated locked thread.
The process token is unchanged, and the thread returns to the pool only after
impersonation has been cleared and verified. Missing privileges or uncertain
restoration stop the operation. Service SIDs are derived through the operating
system before services exist, then cross-checked against registered accounts
when available.

Uninstall removes eligible stopped services while retaining protected
credential and replay directories, including populated directories. The result
lists retained resources and records retention in the installer journal.
Rollback may remove a newly created directory only through its pinned handle,
after verifying its recorded identity, broker DACL and emptiness. No recursive
deletion, credential reset or automatic adoption is performed. Native Windows
privilege, filesystem and service acceptance still require a real host.

The Windows broker SCM command now includes
`credentialbroker.exe --service-policy=C:\ProgramData\CodeMCP\broker-service.json`.
The broker's normal entrypoint loads that fixed policy and uses the same Go
SCM dispatcher as `windowsbroker --serve`. The policy contains no key bytes:
it declares a version, fixed service name, local pipe, distinct broker,
controller and worker SIDs, executable SHA-256, exact replay directory,
private key path and inspection scope. For example:

```json
{
  "version": 1,
  "service_name": "CodeMCPCredentialBroker",
  "pipe_name": "\\\\.\\pipe\\codemcp-broker",
  "broker_sid": "S-1-5-80-1-2-3-4-5",
  "controller_sid": "S-1-5-21-10-20-30-1001",
  "worker_sid": "S-1-5-21-10-20-30-1002",
  "broker_image_sha256": "<installed executable SHA-256>",
  "journal_dir": "C:\\ProgramData\\CodeMCP\\broker\\journal",
  "key_file": "C:\\ProgramData\\CodeMCP\\broker\\keys\\inspection.key",
  "scope": {"domain": "workspace", "account": "operator", "name": "inspect"}
}
```

Replace the example identities and hash with independently provisioned values.
The signed installer manifest includes `broker_policy_sha256`, binding the
exact policy bytes. Provisioning checks that digest, the broker image pin and
the independently derived broker service identity. Startup pins the local NTFS
directory chain and policy handle, rejects reparse points, hardlinks, writable policy ACLs,
ambiguous JSON and unsupported fields, and never reads a key from argv or
environment values.

The policy and its public `CodeMCP` container require protected
SYSTEM/Administrators ownership, full rights only for those principals, and
read-only Everyone rights. The broker parent may use the same public metadata
ACL so its service can inspect paths; the `keys`, `journal`, installer
approval/event stores and private key files keep their separate private ACLs.
The public metadata SDDL is
`O:BAD:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GR;;;WD)`; readonly grants never authorize
file or directory modification.

Installed service images remain under protected SYSTEM/Administrators
ownership. They may grant Everyone read/execute rights so a dedicated service
can load and hash its own image; no public write, delete or ACL-change right
is accepted. The executable SDDL is
`O:SYD:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GRGX;;;WD)`.

SCM metadata queries request only `SC_MANAGER_CONNECT` and
`SERVICE_QUERY_CONFIG | SERVICE_QUERY_STATUS`. The service DACL grants those
query rights to the configured broker and controller, while SYSTEM and
Administrators retain full control. Those grants cannot start, stop, delete
or reconfigure the service. Worker operation authority and actual native-host
acceptance remain separate requirements; a running SCM inspection service
does not establish protected credential or worker READY.

The separate helper command is
`workerhelper.exe --service-policy=C:\ProgramData\CodeMCP\worker-helper-service.json`.
It uses the same protected-policy format, SCM dispatcher, kernel-authenticated
pipe protocol and durable replay implementation. Its `service_name` is
`CodeMCPWorkerHelper`; `broker_sid` denotes the helper's own virtual service
identity, and `controller_sid` must equal the credential broker's service SID.
Both policies bind the same independently provisioned native `worker_sid`,
which must differ from the helper, broker and operator. The helper image and
pipe must differ from the broker image and pipe. The helper policy's
`broker_image_sha256` pins `workerhelper.exe`.

The helper journal is exactly
`C:\ProgramData\CodeMCP\worker-helper\journal`, and its `key_file` is a direct
child of `C:\ProgramData\CodeMCP\worker-helper\keys`. These directories use
the helper service as owner, with an explicit native worker deny. The broker
directories retain broker ownership and deny that same native worker. Both
sets have persistent installer ownership records and survive uninstall.
The installer must separately prepare the protected public `worker-helper`
parent, keys and trust material; source startup never creates them implicitly.

The signed installer manifest's `worker_sha256` pins the helper image and
`worker_policy_sha256` pins the exact helper policy bytes. Provisioning
validates both policies together before accepting either service image.
The helper service grants configuration/status query rights only to itself
and the broker, alongside SYSTEM/Administrators control rights. It currently
dispatches only `scope.inspect`; provision/verify/release and native process
execution still lack Windows worker authority. Linux `workerhelper --policy`
inspection/service modes and unprivileged `--diagnose` remain available.

The shared Go worker model also represents Windows principals directly through
`BrokerSID`, `ControllerSID`, `HelperSID` and per-request `WorkerSID` fields.
Those requests require zero Unix UID/GID values; mixed domains, shared SIDs,
built-in system identities and noncanonical SID aliases are rejected. Windows
directory evidence records the helper owner SID and a verified ACL, rather
than fabricating a Unix mode. Unused SID and creation fields are omitted from
Unix serialization, preserving existing Unix configuration hashes and grants.

Windows root inspection walks fixed local NTFS paths with directory-relative
opens, retained handles and reparse-point rejection. It pins volume, file index
and creation identity. Staging roots restrict helper/controller/broker rights
and grant Everyone traversal only; prepared roots require helper ownership,
worker data rights and broker metadata rights. Alternate streams, UNC/device namespaces, reserved
device names and trailing path aliases are rejected. Physical root identities
and case aliases cannot acquire separate leases.

Windows lease directories must be separately provisioned, broker-owned and
protected. Their ACL grants full rights to the broker and only read/execute
rights to the helper; the helper cannot rewrite broker lease authority. Parent
ownership and ACL checks reject controller/helper mutation of private lease
storage. Cross-process file locks serialize writers. A durable initialization
byte prevents missing initialized JSON from being regenerated; fresh readers
validate the canonical worker policy and retained release tombstones. Writers
flush data and use write-through replacement while directory handles pin the
path. NTFS replacement timestamp tunneling does not substitute another file
identity. These adapters remain unactivated: independent worker-token acquisition,
authenticated service composition and native NTFS/SCM/fault certification are
still required. The native Windows unit handoff includes the worker package.

The Windows resource provisioner requires the configured helper process SID and
rejects thread impersonation. Operations remain on one OS thread and hold a
shared read-only lock on the broker's initialized lease journal. The exact root,
attempt, workspace, worker, file identity and lifecycle state must match; the
helper does not create or rewrite missing broker state. Unix and Windows
operation admission use the same lifecycle rules.

The provisioner also requires an independently supplied primary worker token;
there is no token lookup or operator-token fallback based on a SID string. It
accepts only an empty controller root or its own sealed pending handoff, pins
the leased NTFS identity, applies its sealed preparation ACL,
and creates helper-owned private directories with exact protected ACLs.
Retries accept existing expected directories only when their ownership and ACLs
still match. Reparse paths, unexpected descendants, changed ACLs and directory
enumeration anomalies are retained as errors. Worker root access is published
after directory preparation, then the token verifier checks the complete access
report. An already published pending root is verified without rebuilding it.

This provisioner does not implement general resource release and cannot itself
serve as the complete worker OS authority. Independent token acquisition,
authenticated broker/helper dispatch, cleanup and restart/power-loss acceptance
remain prerequisites for service composition and native activation. Windows
directory and locking fixtures are unit coverage; they do not certify actual
cross-account denial or deployed service lifecycle behavior.

To independently re-evaluate a saved `credentialbroker --preview-provisioning`
JSON document, use the separate `go run ./cmd/brokerprovision` tool with
`--review-file=<saved.json> --review-sha256=<externally-reviewed-os_review_sha256>
--operation=install|repair|uninstall --operator-reviewed --dry-run`.
The tool rejects unknown/duplicate keys in the bounded JSON, nonregular and
symlinked review files, unrecognized operation/plan combinations and all
calls without `--dry-run`. Output describes the steps and confirms
`executed=false` and `admin_required=true`. This does not provision any OS
resources, sign or consume a privileged operator authorization receipt, or
make worker execution READY.
An optional Linux helper-side `LinuxPrivilegedAuthority` now requires root
identity plus effective `CAP_CHOWN`, `CAP_DAC_OVERRIDE`, `CAP_FOWNER`, `CAP_SETUID`, and `CAP_SETGID`.
It additionally requires the initial full-range Linux UID/GID identity maps
and matches the host init process user namespace. UID 0 or capabilities
obtained only inside a nested rootless test namespace cannot become a
privileged helper for real broker-owned vault/key or worker-root authority.
It pins worker-root device/inode descriptors across provision/release, rejects
foreign ownership, special files and mount crossings, and probes worker
read/write/traversal through a separate process after the kernel switches to
the worker UID/GID with empty supplementary groups. This library is not
not an automatically installed or activated service: operator provisioning
and live cross-UID helper transport attestations are still required.
Privileged positive-path integration and broker-key access denial
have not been certified on real separately provisioned principals.
A further explicit opt-in Linux fixture (`CM_BROKER_ROOTLESS_E2E=1`,
`go test -run TestRootlessBrokerPrivatePathKernelDAC -v
./internal/credentialbroker`) performs kernel read/write/traverse probes for
synthetic broker vault/key, nonce, worker root and operator configuration.
It requires a *preprovisioned* rootless user namespace mapping namespace UID/GID
0..4 to distinct non-root outer identities; initial host mappings are rejected.
It does not create namespace mappings or modify real accounts, and a skipped
fixture is not a passed OS separation proof.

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

`make run`, `make build`, `make restart` and the native PowerShell launcher
use Go's operating-system cache outside the protected configuration root by
default. An existing `GOCACHE` or explicit `CM_GOCACHE` override remains
authoritative; overrides under protected control-plane state are rejected
from MCP shell tools. Test runs use a separate disposable `CM_CONFIG_DIR`.
The developer workflow preserves host-installed Go, Rust, Python, Java, Node
and other toolchains without requiring Bubblewrap mounts.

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
An explicit policy-approved environment is captured by the trusted Go
command builder, and native preflight compares the entire child environment
against that snapshot before and after private toolchain-cache initialization.
An extra variable or changed value fails preflight; explicit PATH removal is
not undone by command-provider search paths. This Go-local snapshot is **not**
an authenticated broker capability or a substitute for an independently
verified OS worker principal and broker authorization.

Workspace-specific shell overrides are stored in the trusted operator's
**global** `config.json` under `shell.workspaces[<canonical workspace ID>]`.
They are evaluated against the current global Shell.Execution/Environment
ceiling at config load/reload and converted into independent snapshots for
foreground and background commands. The global shell PATH is published with
these policies under one lock; changing it while a managed command owns its
prior execution snapshot is rejected rather than partially applied. Direct
runtime PATH changes use the same owner lock and cannot silently discard the
global search PATH baseline in a workspace override. A workspace override may restrict
inheritance and choose sandbox under an operator-enabled host mode; it cannot
promote the default sandbox to host or inherit variables excluded globally.
Explicit `${HOST_VAR}` references in workspace `environment.set` and PATH
operations remain separate grants from automatic inheritance: they are
permitted only where the global operator policy authorizes that host name,
including when the workspace uses `inherit=none`. The full trusted runtime
policy is also checked when installed through direct Go setters. Existing
registry-compatible workspace IDs (including safe legacy IDs) remain valid;
dormant entries cannot affect a different workspace ID.
Workspace-local `.cm/config.json`, repository files and agent arguments are
**not** authoritative sources for these settings. Config inspections redact
nested environment assignment values, and reconfiguring a workspace with
active managed agent processes must not silently broaden their authority.

Operator-authorized host execution is configured outside the agent's
workspace with `cm config set shell.execution.mode host` (or its approved
global config equivalent). It is not enabled by a workspace file, agent
prompt or an unavailable native worker. Both MCP `run_command` and
`start_process` retain workspace access checks, tool approvals and
process-lifecycle tracking; the effective `shell_status.execution_mode`
field reports `host` or `sandbox` for the requested workspace.
Use `cm config set shell.execution.mode sandbox` to return to the
default isolated policy after outstanding managed processes have finished.
Host mode is a trusted same-OS-user execution mode and does not protect
controller-readable files or credentials from commands run in that mode.
Both foreground and background host commands receive private Go, Cargo,
Rustup, npm, pnpm, Python, Java/Gradle and other toolchain cache locations
under the agent's ephemeral HOME. Host cache variables cannot redirect this
agent-managed scratch area through an inherited or operator-supplied value,
although the same OS user may still deliberately access host files. Explicit
PATH removal is respected; private executable directories are prepended only
when PATH was present in the approved environment.

The staged `NativeAgentLauncher` permits foreground and background processes
to use an independently permissioned OS identity rather than Linux mount
namespaces. Unix preparation requests a distinct non-root UID/GID and resets
supplementary groups; Windows preparation requires a worker token from the
trusted service and rejects the operator SID. A `NativeWorkerReadiness`
implementation must independently validate protected broker state, the
exact requested worker principal, its restricted identity and access to the
workspace and private agent home/cache directories. The Go runtime's existing
operator-owned temporary HOME directory is **not** automatically writable by
a different OS user.
The native request guard now validates the child's private HOME, config,
XDG/cache, Git and temporary-directory environment paths. Unix native
preparation rejects a private agent root that is not owned by the target UID
with strictly private permissions. Once that root becomes worker-owned, the
controller cannot traverse its private children, so an authenticated broker
must separately verify their ownership, rights and denied access to operator
credentials before execution.
After a native attempt claims its private root, it must be released by the
protected broker, not by an operator-side `RemoveAll`. The controller
retains the root lease until broker cleanup succeeds and the root is visibly
absent; failed cleanup is retryable, and the native launcher cannot be
replaced while any such lease exists. Each agent attempt's native root is
bound to one canonical workspace identity; switching to another workspace
requires an independently authorized new attempt, not reusing the lease.
The launcher additionally requires a `NativeWorkerRootProvisioner` to
convert the operator-created scratch root into correctly owned worker state.
Provisioning occurs only after broker authorization, then resource access and
principal separation are checked again before the process can start. The
bootstrap readiness broker cannot provision, release or authorize these roots;
an explicit trusted operating-system provisioning authority is still needed.
Both native foreground and background commands now share the same
`AgentProcessIsolation` lifecycle, including start, wait, forced descendant
cleanup and handle close. A failed cleanup is treated as a failed command,
not hidden by a zero command exit code. Workspace command authorization
still runs before the native launcher is called.
Windows native processes start with their primary thread
suspended, are assigned to a kill-on-close Job Object and are resumed only
after assignment succeeds. Failed thread discovery, job assignment or resume
must terminate the unfinished process without executing its command. This
requires real-Windows behavioral verification; an independently provisioned
restricted worker token and checked ACLs are still mandatory. Windows
launch preparation duplicates the primary token into a per-command handle;
that duplicate is closed after process creation, or on any failed/cancelled
admission, rather than reusing an unowned broker handle across launches.
On every
native launch, the protected broker must provide both agent/principal
authorization and an independent `NativeWorkerAccessVerifier` attestation
covering the approved workspace, worker scratch and denial of operator
credential storage. This is required on Unix and Windows; an authorization
callback without the access verifier or broker-owned cleanup contract is
rejected. These checks are repeated immediately before the actual process
start to catch expired or revoked readiness after preparation. Atomic
broker-owned worker creation remains a later security milestone.
Native background process output readers now stop waiting indefinitely
for pipes inherited by detached children: a bounded drain closes the pipes
and reports `output_truncated` separately from the command exit code when
the readers can be stopped. A reader that cannot be stopped is still a
cleanup failure, not a successful completed drain.
Native background startup maintains an explicit pending-admission reservation
while it contacts the broker and starts the OS process without holding the
global process manager lock. Shutdown and agent cleanup fence the reservation,
wait for in-flight startup to finish or reject it, and only then release agent
state. A broker call must never block unrelated workspace status operations.
The launcher is intentionally not installed by default until provisioning,
ACL/ownership reconciliation, peer authentication and real-platform process
conformance are complete.

Native lifecycle host verification must exercise command exit, inherited
stdout/stderr pipes, cancellation, deadline, shutdown, and a live child or
grandchild. POSIX process-group cleanup does not cover descendants that call
setsid/setpgid and detach; those require an OS supervisor with independent
process ownership and recovery. The Windows kill-on-close Job Object must be
verified on a real Windows host with a separately provisioned worker token,
including suspended assignment and an attempted nested Job Object. Static
cross-builds check only compilation.

Run the focused portable lifecycle tests from an isolated config root on
Linux/WSL and macOS, then run the same package suite on Windows:

```sh
CM_CONFIG_DIR="$PWD/.cm/tmp/native-lifecycle-check" go test ./internal/runtime/shell -run 'Test(Native|Unix|ManagedProcess)' -count=1
GOOS=windows GOARCH=amd64 go test -c -o .cm/tmp/shell-windows.test.exe ./internal/runtime/shell
GOOS=darwin GOARCH=arm64 go test -c -o .cm/tmp/shell-darwin.test ./internal/runtime/shell
```

These commands require independently created private test directories and
locally available Go module dependencies; cross-compiled tests are not
executed on the host that builds them. A Windows host must additionally
execute `go test ./internal/runtime/shell -count=1` and verify Job Object
descendant termination; a macOS host must execute the native suite and verify
process-group signal coverage. Do not treat unit/cross-build success as
production worker or credential readiness.

Local synthetic unit tests for launcher preflight do not establish these OS
security properties.
The `Manager.SetNativeAgentLauncher` install boundary rejects launchers
without an explicit preflight and broker-owned root release implementation.
The OS launcher independently requires a broker root provisioner, access
verifier and release authority. An unprovisioned controller cannot satisfy
these requirements by supplying a permissive callback or a synthetic HOME.

### Dedicated broker bootstrap

The separate `cmd/credentialbroker` entrypoint can start a nonsecret
readiness endpoint under a dedicated Unix UID after an administrator provisions
the broker-owned runtime directory, an independent controller UID, and their
explicit Unix-socket access policy. Its version-1, length-bounded local
protocol authenticates both controller and broker OS-peer UIDs on Linux and
macOS. An operator invoking it under the wrong UID or without the expected
socket parent is rejected. On Windows the equivalent bootstrap uses a local
named pipe: server and controller require explicitly provisioned, distinct
broker/controller SIDs; a protected DACL permits only those identities,
Windows rejects remote pipe clients, and the server checks both the client's
process SID and its impersonated token SID before replying. The controller
checks the broker process SID. Named-pipe requests use bounded framed I/O
and cancellation-aware overlapped operations. No same-SID fallback exists.
The controller may invoke `credentialbroker --diagnose` with the same broker
endpoint and principal flags as `--status`: its bounded JSON response reports
`transport`, `blocker`, and explicit false values for protected-credentials
and native-worker readiness. An inaccessible or spoofed endpoint produces a
nonzero result with a sanitized diagnostic reason, not a disclosed private
socket pathname or any fallback grant. Diagnostics perform no provisioning,
storage mutation or privileged elevation.
The Windows implementation is source-only until a real cross-account Windows
service test verifies DACLs, peer tokens, impersonation and cancellation.

Windows worker admission shares one Go token validator between process launch
and resource inspection. It requires a primary kernel token for a dedicated
worker SID, rejects broker/controller/helper identities and groups, elevated or
UIAccess tokens, integrity above medium, privileged groups that can grant
rights, and privileges outside the change-notification allowlist. A SID string
does not supply a token or establish independent provisioning.

The resource access verifier duplicates that validated token into a query-only
identification token and uses Windows `AccessCheck` against pinned local NTFS
security descriptors, including owner, group and DACL. It checks traversal of
workspace/private ancestors, exact helper-owned private-directory ACLs, and
denial of protected-root read, write, traversal, deletion and ACL/owner mutation.
Protected ancestors must also deny worker deletion and ACL authority. File
identities and descriptors are rechecked before returning a report.
Positive access evidence also requires the directory's mandatory integrity
label (implicitly medium when absent) to be no higher than the worker's;
discretionary access alone cannot establish access across that boundary.
Unsupported DACL ACE types fail closed instead of supplying denial evidence.
Because `SeChangeNotifyPrivilege` bypasses traversal checks even on denied
directories, resource attestation requires its removal from the token rather
than merely disabling it. Staging grants Everyone only traversal, with child
access still controlled by protected ACLs. This verifier does not acquire
worker tokens, provision resources, authenticate grants or activate services;
those independent authorities and native Windows tests remain required.

The independent executable can also query its own authenticated status as the
controller with `--status`. All replies remain `NOT_READY` until a real
broker-owned encrypted vault, authenticated request authorization, worker
provisioning, access verification, and recovery are implemented. This bootstrap
cannot supply credentials or authorize secret migration.
The standalone scoped-operation envelope parser and HMAC verifier are not
wired into this status transport. They require trusted broker/controller
identities and exact scope and operation grants, plus a broker-owned **durable,
atomic nonce consumer** for one-use verification across restarts. An
in-process replay map or caller-supplied identity string is not sufficient.
The Linux `DurableOperationNonceStore` implementation requires a separately
provisioned private broker-owned directory and matching process UID; it uses
descriptor-rooted no-follow traversal and atomic, fsynced marker creation to
reject concurrent and post-restart reuse. It neither provisions this directory
nor authenticates a controller peer. Windows/macOS nonce custody remains
unavailable until platform-specific independent service support is verified.
Until authenticated OS peer authorization, durable replay prevention, and
privileged worker access proofs are integrated, no operation envelope may
authorize native workers or protected credential use.
The native shell provides `NativeBrokerGate` and
`NewBrokerBackedNativeAgentLauncher` for an explicitly configured
authenticated readiness probe. These entrypoints reject transport errors,
unsupported broker/worker principal separation and all status-only replies,
including a forged `READY` string without a scoped worker grant. A failed
preflight occurs **before** reserving a broker-owned worker HOME, so a
missing or unready broker cannot strand an operator-owned temporary root.
Native broker admission also rejects missing or canceled contexts, classifies
transport, protocol-version and missing-grant failures without embedding
untrusted endpoint/status strings in launch errors, and never upgrades a
status-only response into authorization.
They remain fail-closed scaffolding rather than permission to run an
untrusted native worker. Broker-side stale Unix sockets may be reclaimed
only when the disconnected socket is still owned by the broker; active
endpoints and non-socket files are never replaced.
Broker status IPC now enforces an unambiguous top-level JSON object with
no duplicate or unknown fields or trailing payload after its bounded frame.
The separate `--verify-storage` command checks an explicitly specified
broker storage root, key file and existing SQLite file against OS ownership
and permission rules and verifies that the provisioned key is readable and
not an all-zero placeholder. It clears the temporary key buffer and never
prints or exports the key. It does not initialize a
database, import credentials or change readiness.

## Configuration, credential and migration contract

### Staged transactional vault library

`internal/credentialbroker/vault` now contains a **non-activated**
SQLite-backed credential registry. It accepts a caller-provided
`*sql.DB` and an externally provisioned 32-byte key; it does not open
the operator's configuration root, select a storage path or generate a
replacement key. Schema initialization is explicit and checks the stored
schema version and a purpose-separated key verifier. The tables hold
encrypted scope identifiers, AES-256-GCM ciphertext and nonces, keyed
HMAC identifiers/fingerprints, monotonically numbered immutable value
revisions, active selection and pin metadata, and mutation receipts.

The typed `Register`, `Keep`, `Set`, `Clear`, `Revoke`, `Pin`,
and `Unpin` operations use SQLite `BEGIN IMMEDIATE` transactions and
expected generation/active-revision compare-and-swap. A repeated mutation
identifier with a different payload is rejected; an unchanged Set updates
the revision's last-seen timestamp instead of writing another ciphertext.
Registration is explicit, empty Set does not imply deletion, Clear retains
history without selecting a credential and Revoke invalidates a revision
without exporting plaintext. Raw secret bytes may be read only by an
explicit in-process trusted broker operation; the secret wrapper suppresses
normal formatting and JSON disclosure.

On Linux, `internal/credentialbroker/provision` independently checks the
dedicated, non-root broker UID against distinct controller/worker UIDs and
verifies the entire absolute storage path without following symlinks.
The storage root must be broker-owned/private; the externally provisioned
raw 32-byte key and existing SQLite database must be broker-owned, have
private modes, be regular files with one hard link, and pass file-descriptor
identity checks. The SQLite header and pre-existing WAL/SHM paths are
validated before opening. The key is never generated, replaced or emitted.
`vault.OpenProvisioned` additionally checks that the injected database
connection reports the exact protected SQLite main file and the stored
schema/key verifier matches, erasing the temporary raw key copy after
deriving the vault keys. Non-Linux protected storage support remains
explicitly unavailable until equivalent OS ACL/key-custody verification
is implemented.

**This is not yet an operational protected vault.** The service does not
install a SQLite driver, provision the storage/key files or own their
installation lifecycle, route credential domains through the vault, import legacy
secrets or expose a privileged vault IPC API. A separate authenticated
broker identity, dedicated key protection, backup/recovery and full
platform/SQLite verification are still required before any migration,
readiness transition or native worker activation.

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

## Native process lifecycle verification

Run these commands with an isolated `CM_CONFIG_DIR` created by the
CodeMCP temporary-directory manager. None of the commands should use the
operator's initialized configuration or credentials.

```sh
go test ./internal/runtime/shell -count=1
go test -race ./internal/runtime/shell -count=1
GOOS=windows GOARCH=amd64 go test -c -o "$CM_CONFIG_DIR/shell-windows.test.exe" ./internal/runtime/shell
GOOS=darwin GOARCH=amd64 go test -c -o "$CM_CONFIG_DIR/shell-darwin.test" ./internal/runtime/shell
```

On a **real Windows host**, execute the compiled native test suite and
exercise a PowerShell/pwsh/Git Bash worker under Job Object ownership,
including cancellation and a child that survives its shell leader. On a
**real macOS host**, execute the native Darwin suite and verify POSIX
process-group cleanup and bounded inherited-pipe drains. Linux/WSL tests
exercise process-group signaling and host execution but cannot certify
Windows ACL/Job Object behavior or macOS process lifetime semantics.
Cross-compilation is a source compatibility check, not behavioral proof.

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
