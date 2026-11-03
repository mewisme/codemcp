# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Security

- Loopback, Cloudflare Quick and Dashboard-managed MCP ingress now accept `?token=` credentials alongside Bearer headers. Query tokens are removed before MCP dispatch; each transport verifies its own independent token hash. `cm network endpoints --with-token` explicitly exports loopback and live Cloudflare MCP URLs with their respective verified stored credentials, and shows the managed connector ID separately. Default endpoint listing never reveals secrets.
- CodeMCP now uses `cf-tunnel v0.1.3` to derive the managed MCP endpoint from received Dashboard hostname/path routes. Endpoint discovery reflects later Dashboard route updates or removal without restarting the connector; unconfigured, wildcard and non-HTTP routes are not advertised as usable MCP URLs.
- Cloudflare managed connector status now distinguishes successful Edge registration from accepted Dashboard routing configuration and a usable MCP hostname. Network endpoint output explains missing managed URLs rather than presenting a connector ID as a working endpoint, and runtime readiness follows route availability.

- Windows resource preparation now requires the independent helper identity, a real provisioned worker token and the broker's matching persisted operation lease. The helper holds a read-only lease lock through handoff, seals worker access while preparing private directories, and retains unexpected or changed data on failure. These adapters remain disconnected from service activation pending token acquisition, cleanup, authenticated dispatch and native host certification.

- Windows worker launch and resource inspection now share kernel token validation for dedicated SIDs, elevation, integrity, privileged groups and retained privileges. A resource verifier uses a query-only token snapshot and pinned NTFS security descriptors to check private/workspace access, mandatory integrity and protected-root denial, including deletion and ACL authority. Protected-path attestation requires removal of traversal-bypass privileges; service wiring and native Windows certification remain required before activation.

- The shared worker service now represents Windows broker, controller, helper and worker SIDs directly, rejecting mixed numeric/SID identities. Windows resource inspection pins local NTFS handles, ACLs and file creation identity, while broker-owned lease journals serialize writers and use write-through replacement without regenerating missing initialized state. Unix wire formats remain unchanged. Windows worker-token authority and service activation still require implementation and native host certification.

- Linux and macOS worker cleanup now records each directory's identity in a helper-owned recovery journal before changing ownership. Interrupted cleanup can resume recorded sealed directories while rejecting replacements and unrelated controller-owned data. Root deletion is flushed before acknowledgement, and the broker keeps an absent root in `releasing` state until the helper confirms completion. Corrupt or missing initialized journals remain fenced.

- macOS broker and root-helper policies can now explicitly enable authenticated worker provision, verify and release operations. Separate transport/grant keys and durable replay stores bind each operation to its workspace, attempt, worker identity and leased root; signed receipts carry checked access evidence. The shared Unix controller command supports macOS, and disconnects cancel broker/helper work. Native process launch remains disabled pending supervision, storage and host certification.

- The macOS worker authority now implements leased root handoff, access probes under the worker UID/GID with cleared supplementary groups, and guarded cleanup. Unix cleanup seals directory parents before traversal and retains foreign-owned descendants instead of adopting them; interrupted cleanup can require operator reconciliation. macOS helper dispatch, process supervision and native host certification remain required before activation.

- The Go worker service now supports protected macOS staging-root checks and durable resource leases through the shared Unix journal. Darwin adapters require local filesystems and private ACLs, accept APFS directory link counts and request full filesystem flushes for durable handoffs. Missing or corrupt initialized journals, duplicate fields, stale roots and special lock files fail closed. Privileged worker operations and native activation still require independent provisioning and host acceptance.

- Windows worker helpers now start through the shared SCM runtime from a separate protected policy. Installer checks bind both service policies and require distinct broker, helper and native worker identities, separate endpoints and separate key/replay directories. Uninstall retains both services' protected data. The helper currently supports scoped inspection; native worker execution and credential readiness remain disabled pending their authority and host acceptance gates.

- macOS broker jobs now start from a fixed protected policy that binds operator/broker/worker identities, the executable and root-helper configuration. Scoped inspection uses the shared Unix key reader and durable identity-bound replay store, with local-filesystem and descriptor ACL checks. Root helpers retain an exclusive listener lock and reclaim only verified stale sockets after a crash. Protected credential and native worker readiness remain disabled pending host acceptance.

- Windows broker services now start from a fixed protected policy whose digest is bound to the signed installer manifest. SCM creation supplies the policy argument and both broker entrypoints share one service runtime. Broker/controller service queries use only configuration/status read rights; service control and configuration changes stay restricted to SYSTEM and Administrators. Protected key and replay ACLs remain private, and native worker activation still requires host acceptance.

- Windows protected directory provisioning now creates broker-owned key and replay directories through pinned local NTFS handles and records their filesystem identities. Installer backup/restore privileges stay on a temporary thread token. Uninstall retains credential and replay directories; rollback can remove only the exact newly created empty directory. Native activation remains gated on host acceptance.

- Windows protected service provisioning now binds service instances to durable installer ownership records, so restarts can recognize owned services while replacements remain unowned. Mutation attempts serialize through a protected installer lock, recheck state and receipt expiry after waiting, and verify the opened service handle before repair, rollback or deletion. Native provisioning and activation still require independently installed trust material and host acceptance.

- Linux broker services can now start from a fixed, root-owned service policy shared with provisioning review. Review pins the policy digest, rejects mismatched principals and helper/process scope, and includes broker replay and lease directories in the bounded write policy. Startup rejects command-line overrides and unsafe file replacements; policy and helper IPC decoding reject duplicate JSON fields with Unicode case aliases. Native execution still requires independent host acceptance.

- Linux broker provisioning review now rejects missing or relaxed effective systemd hardening, retained process capabilities and disabled no-new-privileges protection. It accepts systemd metadata for a running command, rechecks the service manager after inspecting the broker and refuses verification if service state changed. These checks do not enable native execution.
- Cloudflare Dashboard-managed connector tokens, OAuth client secrets and upstream HTTP bearer tokens now persist to encrypted SecretStore after initial `CM_SECRET_` environment import. Cloudflare connector tokens can also be set or removed through protected CLI input; existing Cloudflare token environment names migrate to the new prefix without exposing credential values.
- Native worker launch grants now bind the complete command, environment, working directory and lease to a one-use execution identity. A staged Linux supervisor adds cgroup containment, finite resource limits, private recovery records and process-aware cleanup fencing. Production runtime activation, operator cgroup provisioning and real host acceptance remain pending; native execution is not enabled.
- Staged Linux process transport now passes three stdio descriptors through authenticated broker/helper sessions, binds replies and cancellation to the exact request, and confirms cleanup before reporting success. Private descriptors stay close-on-exec, borrowed connections are rejected by kernel sender identity, and listener shutdown retains its lock until handlers drain. Existing resource/status transport remains compatible; native activation still requires service configuration and host acceptance.
- Native shell lifecycle adapters now track broker-owned completion, output and exit status without creating a controller-owned worker process. The staged Linux launcher pins the reserved lease and command snapshot, preserves foreground cancellation and accepted background lifetimes, and retains worker state when cleanup cannot be confirmed. Broker readiness remains required before launch.
- Broker-owned native workers now have a separate authenticated graceful-stop request and acknowledgement. The helper signals the retained child under its worker credentials, restores its restricted identity, and preserves forced cancellation and cleanup receipts. Forced stop, shutdown and agent cleanup can interrupt a pending graceful acknowledgement; late failures cannot undo a newer stop request.
- Linux helper provisioning previews now include an explicit native process profile with bounded process/memory limits, a private process journal, a dedicated cgroup subtree and exact workspace bindings. The root helper keeps a read-only filesystem baseline, launch rejects unreviewed workspaces, and source/effective settings remain separate from unverified mount and kernel authority. Preview and offline review do not install services or enable native execution.
- Linux helper workspace bindings now encode literal paths with spaces and quotes and validate the manager's exact source/destination pairs. An opt-in unprivileged user-service test verifies workspace writes, hidden private home content and read-only unrelated host files; it does not claim distinct-UID or cgroup readiness.
- Linux worker-helper provisioning reviews now parse the runtime policy and match its principals and resource paths to the operator proposal. Reviewed permissions and the systemd write allowlist cover the helper's socket, replay and worker staging directories; files or other non-directory replacements are rejected even when their ownership and permissions match. The restricted helper requires `CAP_DAC_OVERRIDE` to clean worker-owned private directories; operator provisioning must approve this updated capability set. Effective service checks verify every declared hardening setting, accept systemd command metadata and list ordering, and reject extra execution or write authority.
- Linux protected worker cleanup now persists a release intent before helper dispatch and retains the staging-parent identity across retries. Interrupted provisioning, lost helper replies and final journal-write failures can be recovered without reauthorizing provision or verification; changed roots and parents are retained for operator review.
- Linux native worker roots now begin as empty controller-owned reservations under the configured staging directory, with pinned parent/root inodes and cleanup that rejects replacement or populated directories. Foreground and background environment setup preserves the empty handoff to the broker, tracks canceled or failed allocations, and prevents local deletion once broker provisioning may have started.
- Linux native broker resource operations now bind provision, verify and release to the trusted managed attempt, full workspace scope and configured worker identity. Foreground cleanup retains the workspace root and restores the stored attempt identity for operator cleanup, while rejecting foreign or canceled contexts. Successful resource operations still cannot enable native process launch.
- Linux controller-to-broker worker calls now recheck controller identity immediately before IPC, reread the protected signing key for each request, and clear key bytes before socket I/O. Provision and verify keep distinct signed grants, and reserved UID/GID values are rejected when signing or validating worker grants. These operations do not enable native process launch without independent OS authority.
- Linux/WSL protected broker provisioning rejects UID/GID values outside the native 32-bit range, including the reserved ownership sentinel, before consuming approval or touching OS resources. Direct backend operations use the same resource validation as signed proposals, preventing truncated identities and inconsistent principal metadata checks.
- Protected native worker IPC now rejects case-insensitive duplicate JSON fields at every nesting level, preventing ambiguous worker identity and operation-grant interpretation. Controller request construction binds distinct provision/verify/release grants to the exact workspace, agent attempt and worker identity before IPC, while broker-side signature and replay checks remain authoritative. The credential broker CLI also rejects mixed worker-service, inspection and privileged storage modes before starting an endpoint.
- Windows protected broker provisioning now validates distinct virtual-service SIDs and exact NTFS file ACL rights without weakening service ACL checks. macOS launchd admission pins broker/helper groups, verifies DirectoryService group ownership and controller supplementary groups, rechecks real/effective UID/GID and executable/PID/start-time identity, and refuses install/repair success without active attested broker/helper processes.
- Linux `credentialbroker --call-worker-operation` explicitly invokes scoped worker provision, verify or release only as the dedicated controller OS identity, using a separately provisioned private signing key and authenticated Unix peer checks. Unix native-worker admission also pins the configured controller UID to the calling process, rejects shared controller primary GIDs and out-of-range identities. The command rejects unsafe mode mixing and does not enable native worker READY; non-Linux targets fail closed.
- Windows protected named-pipe IPC now has separate opt-in worker provision, verify and release requests with independent short-lived operation grants, bounded frames, replay protection, kernel and SCM peer verification, and request-bound completion receipts. Status inspection remains `NOT_READY`; the protected grant issuer and real worker handler still require independent provisioning.
- Linux/WSL operator provisioning reviews now cross-check dedicated broker/controller/worker accounts and socket groups against bounded NSS name/ID lookups, reject interactive or ambiguous identities, and validate every protected runtime/storage path ancestor before install, repair or uninstall. These checks remain read-only until separately approved lifecycle operations.
- Linux privileged worker helper IPC now requires bounded Unix `SOCK_SEQPACKET` frames and kernel `SO_PASSCRED` credentials on each operation packet in addition to the established broker peer UID/GID/PID check. Transferred connections and ambiguous or truncated packets are rejected instead of trusting connection-time identity alone.
- Windows `credentialbroker` now exposes a read-only worker-operation diagnostic with explicit unmet authority and service/ACL checks. It refuses worker serve/call modes while independently managed Windows OS worker authority is unsupported and never advertises native worker readiness.

### Fixed

- CLI `up`, `restart`, and `status` now report configured service readiness consistently, show Cloudflare endpoint details from live status, and avoid repeating readiness messages already streamed during startup.
- Rotating or toggling the Cloudflare MCP bearer credential now hot-reloads backend authentication without restarting the Cloudflare Quick or managed connector; existing handlers reject the previous bearer after activation, while connector connection changes still require a server restart.
- Interactive CLI secret prompts now keep long masked credentials on one terminal line, abbreviate the mask with a character count, and adapt to terminal resizing without exposing the entered value.
- Linux worker-helper services can recover their verified stale Unix socket after a crash. An exclusive service lock prevents concurrent startup, and live listeners or changed socket identities are retained.
- Closed MCP sessions, cancelled or retried managed-agent attempts, and HTTP transport shutdown no longer leave plan execution leases permanently classified as live. Managed resources and outstanding mutations drain before the old execution lock is retired; incomplete work retains its durable lease and still requires explicit local operator approval to recover without restarting the server.
- Linux protected worker services no longer reject a correctly separated helper socket as overlapping its own parent directory. Helper sockets, grant replay storage, worker leases, staging and operator paths retain their separation checks, and missing independent provisioning still prevents startup.
- Standard Codex Streamable HTTP (2025-06-18) sessions now receive server-issued MCP session identities for fanout, plan binding and managed-agent ownership, with separate session namespaces for loopback and Cloudflare. Modern sessionless MCP requests use an isolated stateless SDK handler and remain ineligible for controller authority without separate trusted binding. Per-request transport authentication remains mandatory where enabled.

- Managed loopback HTTP and Cloudflare `/mcp` ingress now accept standard MCP Streamable HTTP `initialize`, `tools/list`, and `tools/call` requests from Codex and other SDK clients, while retaining CodeMCP's mirrored-header extended protocol and separate transport bearer policies. Legacy callers no longer receive `404 method not found` on the initial handshake.
- Normalize schema-v1 `transports.*` configuration paths in HTTP/Cloudflare authentication and exposure validation, OpenAI tunnel settings, runtime guidance, setup clients, and release checks. Messages now use canonical keys while explicitly supported legacy config aliases remain accepted; independent transport credential and security rules are unchanged.
- CLI failures now present structured multiline reasons and explicit, copyable remediation commands for supported HTTP/Cloudflare auth, transport, runtime, credential recovery, and setup failures, without changing security approval or credential-isolation requirements. Unknown errors remain literal rather than being split on arbitrary semicolons.

### Changed

- ChatGPT Web `integrations.chatgpt_web.connector_name` now accepts an ordered list of connector names. Agent routing tries connectors by index priority across bounded retry rounds (for example, A, B, A, B), falls back before sending a prompt, and preserves support for existing single-name configurations. CLI status and WebView trace use the ordered setting.

- Loopback HTTP MCP and Cloudflare MCP are now independently enabled and authenticated transports: `http.mcp.auth` and `integrations.cloudflare.auth` use separate stored bearer credentials. `cm auth cloudflare create [--recover]`, `enable`, `disable`, and `status` manage the public ingress without mutating loopback credentials; historical shared Cloudflare bearer settings are safely migrated or require explicit recovery.

- Runtime status reports the current Cloudflare Quick MCP `/mcp` URL and Dashboard-managed connector identity separately from the loopback endpoint. CLI `status`, `network endpoints`, and the Desktop Integrations view consume live runtime connection status rather than guessing ephemeral URLs; disconnects clear stale endpoint references.

- MCP credential rotation now provides `cm auth mcp create --recover` for explicit recovery from a missing, mismatched or orphaned stored secret. Ordinary rotation remains fail-closed and recovery preserves the configuration/secret rollback checks.

- Cloudflare Tunnel now links `go.mewis.me/cf-tunnel` directly into CodeMCP rather than downloading an executable. Telegram Activity Mini App uses an authenticated in-memory Quick Tunnel handler without a local listening port; integration management now reports the linked module instead of offering binary install/update/remove.

- Direct HTTP MCP listening is disabled by default. Cloudflare Quick and Dashboard-managed MCP tunnels can both use an authenticated in-process handler, independently, without a loopback listener. Dashboard-managed connector tokens are sourced from a protected environment variable; the hostname/path routing remains Dashboard-managed. OpenAI Secure MCP Tunnel, native Desktop IPC and stdio remain separate.

- Cloudflare settings now live under `integrations.cloudflare.*` instead of a top-level `cloudflare` object. Existing configurations are migrated without discarding Quick/Managed enablement or token environment references; conflicting old and new fields are rejected.

- Linux scoped-broker signing key reads now walk protected parent directories using pinned no-follow file descriptors rather than resolving the full path after a separate metadata check. Final file identity is revalidated through its pinned parent; symlinked ancestors, hardlinked keys, unsafe directory modes and swapped endpoints remain denied.

- Developer Makefile and PowerShell workflows now run Go without rebuilding embedded frontend assets by default. Set `EMBED=1` to rebuild them for runtime, build, test, and local-install commands.

- Desktop setup now uses four essential stages, moves optional integrations and advanced configuration behind opt-in controls, and supports reopening the wizard from Runtime Configuration or Command Palette without resetting completed onboarding. Configuration edits remain scoped to authorized operations, and unreadable onboarding state can be retried safely.

- Runtime Configuration now keeps the safe Go configuration snapshot collapsed by default and bounds its expanded scroll area, preventing large settings inventories from overlapping runtime readiness panels.

### Removed

- Removed the `cm config export` and `cm config import` commands and their portable JSON configuration bundle persistence. Configuration snapshot, diff, patch, verification, and secret migration remain available.
- Retired the experimental standalone privileged credential-broker, provisioning and worker-helper executables and their broker-only native-acceptance scripts. They were never active credential authorities; existing SecretStore data and the explicit trusted-host shell mode are unchanged.

### Added

- MCP workspace instructions support SHA-256 `manifest`, `delta`, and `lazy_rules` responses with verified reconstruction. Profiles exposing `load_rules` and `ack_rules` default to body-free lazy rules and require trusted-session acknowledgement before workspace mutations; older profiles retain the legacy full response. Explicit full responses do not disable negotiated enforcement.
- Versioned Skill discovery and retrieval expose `skill_catalog` and `load_skill_revision` with content hashes, conditional unchanged responses, and UTF-8-safe revision-pinned chunks, without eagerly activating Skill instructions. Native MCP `skills/get` also returns content integrity metadata.

- Protected broker operator provisioning now pins Windows service executable identity and requires a signed, scope-bound admission for guarded SCM operations, while denying production mutation when the independent trust anchor is unavailable. Darwin provisioning pins approved executable SHA-256 and Apple Team ID, rechecks signatures and launchd process identities, and preserves one-use receipt and rollback boundaries. These remain operator-provisioned capabilities, not automatic native READY. New strict Linux rootless CI checks verify two broker restarts and require real key/vault/endpoint denial evidence; Windows native tests can run through WSL interop and macOS-native unit tests have a dedicated source-only script.

- Native broker verification uses `scripts/ci/native-broker-boundary.sh source|acceptance`. The source mode runs broker/shell tests, vet, and Windows/macOS IPC compile-only checks; acceptance mode additionally requires positive real Linux kernel multi-UID DAC/IPC proof and fails instead of silently skipping when uidmap helpers or namespace rights are missing. Neither mode installs privileged accounts or changes system services.

- Windows protected-broker IPC now has a dedicated SID-checked local named-pipe protocol, explicit worker SID denial in pipe security, bounded per-operation HMAC frames, process token/impersonation verification, and broker-owned durable one-time replay markers. A macOS launchd/Unix-socket helper probe uses kernel peer credentials, strict scope-bound HMAC frames, and returns only `NOT_READY`. Both require external operator provisioning; host runtime acceptance and native-worker activation remain blocked.

- Linux/WSL operator provisioning now has an explicit root-namespace authorization gate, an operator-receipt/replay journal foundation, and bounded native OS principal management with ownership attestation. Resource ownership markers bind inode change timestamps so a freshly recreated file cannot masquerade as an authorized file by reusing its device/inode and contents. Cross-principal kernel proof remains opt-in and requires actual subordinate UID/GID mappings and `newuidmap`/`newgidmap`.

- New `cmd/brokerprovision` offline operator dry-run accepts a saved broker provisioning preview only when the expected operation, separately supplied SHA-256, read-only plan contents and explicit review acknowledgment agree. It rejects symlinked or nonregular review files, ambiguous JSON, digest drift and any non-dry-run invocation. It never changes system users, groups, service units or protected data.

- Protected broker provisioning now includes source-level cross-platform OS principal preflight and an explicitly approval-bound Linux/WSL provisioning orchestration prototype. The Linux adapter uses root-anchored `openat2` file descriptors, ownership markers and atomic unit staging, with separately injected approval and systemd hooks; ambiguous resources and account mutation without a trusted authority fail closed. No privileged host installation has been executed, and no platform currently advertises a native-worker READY grant.

- `workerhelper --diagnose` provides read-only, non-secret Linux helper policy/socket-parent/replay metadata without administrator privileges, without reading keys or asserting native-worker readiness. The provisioning preview includes a SHA-256 digest of the reviewed OS plan to detect drift; it is not an authorization credential.

- Read-only Linux/WSL broker provisioning review now cross-checks bounded systemd manager properties and its live `MainPID` UID/GID/group evidence; missing or inconsistent effective state remains a diagnostic blocker instead of using static unit-file checks as runtime proof. This has no privileged install side effects or native READY implication.

- A staged Linux root-helper Unix connection handler now accepts only bounded `worker.verify` requests authenticated by the broker process UID, exact HMAC worker scope and private root inode. The new root-owned socket listener and verifying client pin endpoint and parent inode, independently check kernel peer credentials, and reject unknown or duplicate JSON, invalid replies and mutating requests. The independent root-owned replay journal cannot reuse broker-only nonce storage. `cmd/workerhelper` now supports explicit root-owned immutable private policy inspection and read-only service startup with exact four-capability/no-extra-group/NoNewPrivs runtime checks; no service is installed or activated automatically and native worker READY remains denied.

- Linux/WSL read-only provisioning preview now optionally inspects the independent helper systemd unit, root service process credentials and capabilities, broker-group-traversable `0710` socket parent and root-owned `0660` endpoint, `0700` private replay store, executable digest, and SHA-256-pinned private helper runtime policy. Dedicated helper preview flags must be supplied together. The review does not install or repair the helper and absent real multi-UID attestation remains a blocker.

- Protected worker grant authorization now has a separately provisioned HMAC-backed `GrantAuthority` implementation. It verifies an exact operation, workspace, attempt, worker UID/GID and private-root scope, a bounded issuance lifetime, and an atomic broker-owned durable one-time nonce before authorizing each service request. Missing, altered, expired or replayed grants fail closed. This adds no privileged helper transport or native-worker READY transition; real OS principal/service certification remains required.

- A Linux-only, opt-in rootless user-namespace conformance fixture now checks kernel read/write/traverse isolation across synthetic broker vault/key, replay markers, worker files and operator configuration using distinct namespace UIDs/GIDs. It explicitly rejects host-root/initial UID mappings, and skips by default; compiling or skipping it never claims real privileged service acceptance.

- Linux/WSL broker provisioning review can now inspect an explicitly configured separate Unix socket directory and access group. Optional `--provision-socket-path`, `--provision-socket-group`, and `--provision-socket-gid` flags describe an independent group-traversable broker-owned `02710` directory and `0660` endpoint, verify expected controller membership and worker exclusion, and include the socket directory in systemd `ReadWritePaths` review. The resulting static metadata is not effective systemd or live OS authorization proof and does not install resources or report READY.

- The standalone Linux `credentialbroker` CLI can now opt into serving authenticated, replay-protected `scope.inspect` over a preprovisioned Unix socket with `--serve-scoped-inspection`. It requires a dedicated non-root broker principal with no elevated capabilities or unrelated supplementary groups, a strictly private broker-owned 32-byte HMAC key file, a separate private durable nonce directory and an explicit immutable inspection scope; no secret keys are accepted via argv or environment variables. The controller may query it using `--inspect-scope` with a separately provisioned controller-owned signing key; requests use a fresh signed nonce and verify the broker UID and socket inode. Every response remains `NOT_READY`, and no worker grants, privileged helper or automatic OS provisioning are enabled.

- Linux/WSL broker provisioning previews now inspect the root-owned service unit, declared hardening directives, possible systemd overrides and the operator-pinned executable digest without treating file metadata as effective systemd attestation. The CLI accepts optional `--broker-service-executable` and `--broker-service-sha256` together and explicitly reports protected credentials, worker readiness and privileged changes as false. Service installation remains an operator-reviewed, non-executable proposal.

- The staged Linux native-worker privileged helper now uses kernel-checked, descriptor-pinned private-root provisioning and cleanup, and separate worker-UID/GID access probes to verify protected-path denial; an independently authenticated privileged helper deployment remains required before it can issue real worker grants. Unsupported and unprivileged execution remains denied.

- Broker scoped Unix IPC now verifies its broker-owned replay-marker directory before accepting requests. Linux also rejects known unsafe shared filesystems for durable nonce markers. An opt-in isolated-namespace process fixture covers peer UID checks, replay across restart, and socket endpoint replacement without advertising native worker readiness.

- The standalone `credentialbroker` CLI now exposes `--preview-provisioning` for a read-only, JSON operator review of proposed Linux/WSL broker, controller and worker accounts, runtime directories and protected key/SQLite retention across install, repair and uninstall. Account identities, storage paths and preserved operator configuration roots must be specified explicitly. It does not install services, change permissions, issue worker grants or report native execution as ready.

- Linux broker IPC now supports a separately configured, kernel-peer-verified `scope.inspect` request with strict bounded framing, HMAC-bound operation scope, durable single-use nonces and response nonce verification. The response remains `NOT_READY` and cannot read credentials or authorize native workers. Unsupported platforms remain fail-closed.

- Protected worker services now require a broker-owned durable resource lease journal on Linux, with cross-process locking and inode-bound pending, ready and released records. Recovery, retries and cleanup refuse missing, corrupt or mismatched lease evidence rather than losing ownership across process restarts. Other operating systems cannot activate this journal without independently verified OS storage authority.

- Linux/WSL operator provisioning review now supplies read-only OS-account, private-directory and systemd unit metadata checks with explicit account/group mismatch and credential-retention steps. The generated plan requires independent operator approval and cannot execute privileged installation, repair or uninstall.

- MCP Git tools now support bounded, validated options for staging previews, signed-off and empty commits, filtered diff/log/status, branch starting points, force-with-lease or dry-run pushes, pull strategies, and stash restore/untracked selection. Git command failures retain exit status and output in structured diagnostics; Git pulls now enforce repository-root mutation checks. Managed Git continues to suppress repository hooks rather than executing project scripts without an explicit host authorization boundary.

- Desktop Activity Detail now offers a confirmed, operator-only Cancel action for live tool calls. The Go runtime scopes cancellation to one active call and workspace, requests process-context termination without cancelling sibling calls or the agent, and exposes live eligibility so stale or completed activity cannot be cancelled. Cancellation requests are distinct from confirmed terminal execution results.

- Protected broker hardening now includes an operator-review-only Linux/WSL provisioning manifest describing distinct broker/controller/worker principals, private runtime directories and key/SQLite/WAL/SHM retention across install, repair and uninstall. A separate, currently unconnected IPC envelope foundation validates strict versioned operation/scope/identity JSON and HMAC; Linux can persist broker-owned one-use nonce markers atomically across restarts, while unsupported platforms fail closed. This does not expose secrets or grant protected native worker execution.

- Broker provisioning now exposes Linux-only, read-only principal and storage prerequisite inspection for explicit install/repair/uninstall intentions, including headless `credentialbroker --inspect-provisioning --provision-operation=<operation> --inspection-acknowledged` diagnostics. It validates independent existing non-root broker/controller/worker identities, distinct primary groups, and supplementary memberships that must not confer another principal's primary-group access or root-group access. It never provisions accounts, changes ACLs, mutates vault/key/database files, or claims native worker readiness. The operation acknowledgement is not a security authorization, and unsupported operating systems fail closed.

- The standalone `credentialbroker` now supports a nonsecret, machine-readable `--diagnose` probe for headless operators. It distinguishes authenticated status-only transport from unavailable, unsupported, protocol-rejected or identity-unverified endpoints, always reports protected credentials/native worker execution as not ready, and never includes private endpoint errors or key material in JSON. Diagnostic checks do not install identities or modify broker state.

- Protected Unix worker-service preflight now requires real, distinct non-root broker/controller accounts with matching primary groups and restricted supplementary groups; Linux additionally rejects retained process capabilities and unsafe shared staging parents. macOS identity checks remain diagnostic-only, with protected resource provisioning disabled until independently verified OS isolation is available.

- Caveman now includes locally embedded v4 `caveman`, `ultracave`, and `megacave` response guidance plus one-shot help, review, and commit instructions, preserving legacy intensity modes. Controller state is isolated by trusted session and workspace; status requests are read-only and diagnostics omit raw prompts and suggested commands. New opt-in `caveman_local_read` produces bounded previews of authorized workspace files with original-file recovery, while `caveman_local_suggest` recommends existing read-only tools without executing commands. No Caveman Cloud, external proxy, telemetry, or upstream executable is used.

- Desktop managed agent tabs now share available width without horizontal scrolling, collapse to icon-only tabs when crowded, and expose an overflow menu when necessary. Tab tooltips show the full agent title and status, while status-colored icons and a top accent distinguish agent state from unread updates; previously read tabs become unread again on subsequent background activity. Overflow menus also remain visible above native WebView surfaces.

- Explicit operator-selected host execution now assigns per-agent private toolchain caches consistently to managed foreground and background processes. Go/Cargo/Rustup/npm/Python/Gradle and other cache variables are pinned to the agent's synthetic HOME even when inherited or explicitly configured host values exist. PATH overrides retain their original absence when the operator removes PATH. This improves toolchain reproducibility but is not a same-user confidentiality boundary.

- The staged credential broker now has a read-only `--verify-storage` command for explicitly provisioned private broker storage, and the SQLite vault has a fail-closed `OpenProvisioned` initializer that checks its database path, externally provided key and schema identity before allowing reads or mutations. Linux storage preflight validates broker-owned private directories/files without following symlinks and rejects known Windows-backed/network filesystems that cannot enforce the claimed Linux-only key boundary; other platforms remain disabled until equivalent owner/ACL attestation exists. No existing secrets are moved and native execution remains disabled.

- Added a provisional `internal/credentialbroker/vault` library using an explicitly injected SQLite `database/sql` connection and externally provisioned 256-bit key. It defines schema-checked, AES-GCM-encrypted immutable credential revisions, account/scope-bound HMAC identifiers, transactional generation-CAS selection and pinning, deduplication with last-seen updates, and idempotent mutation receipts. Registration, Set, Clear and Revoke are explicit; no empty Set can erase a value. No SQLite driver, production key custody, storage-path provisioning, legacy migration or service integration is installed, and native readiness remains blocked.

- A standalone `credentialbroker` executable now provides an initial nonsecret, versioned and length-bounded local readiness protocol, with authenticated Unix peer-UID checks on Linux/macOS and local named-pipe SID authentication on Windows. A dedicated broker identity must differ from controller and worker identities; Windows additionally restricts pipe access with a protected SID DACL, peer-process token verification and client impersonation. The service always returns `NOT_READY`, and unsupported transports fail closed. Unix broker restarts reclaim only disconnected, broker-owned socket paths. The native shell can probe authenticated readiness, reject all status-only replies and avoid reserving worker-owned HOME for an unready broker. This is an independent-service bootstrap, not a vault implementation or permission to activate native workers.

- A shared native-worker launch contract can now be installed into the managed shell for foreground and background commands. Both use one start/wait/terminate/close process lifecycle and retain workspace command authorization ahead of launch. Native paths validate the agent identity, workspace, private HOME/config/cache environment and requested OS principal. Unix launch preparation uses a distinct non-root UID/GID with cleared supplemental groups and requires worker ownership of its private root; Windows requires a distinct-SID primary token, per-command duplicated token handle, and kill-on-close Job Object ownership for foreground and background processes. Each attempt requires broker authorization before private-root provisioning, then repeats principal authorization and filesystem-access verification immediately before start, and requires broker-owned cleanup capability. Unready broker probes are rejected before reserving worker-owned state, with no same-user execution fallback. Native roots are retained for retry until broker deletion is confirmed, and an active worker lease prevents launcher replacement. The existing sandbox remains the default until protected broker provisioning and native process admission have been independently verified.

- Managed credential persistence now exposes explicit Keep/Set/Clear/Revoke mutation intents with validation before any write. Tunnel runtime/admin, MCP authentication, Telegram, TypeSafe, OAuth and upstream credentials now use explicit set/clear store calls; blank values cannot accidentally delete a key through the new set-only API, and remote revocation cannot be represented as an unverified local delete. Added regression coverage for missing tunnel credentials and lost master keys during unrelated configuration saves. Configuration removal and standalone secret-envelope migration now reject missing or corrupt initialized configuration before deleting managed state. Existing legacy secret-store interfaces are retained until the protected broker migration.

- The Go-owned shell now has a shared effective-environment builder for foreground and background commands: explicit host-variable inheritance (all, none or selected), literal and one-pass `${HOST_NAME}` assignments, PATH prepend/append, Windows case-insensitive matching, and immutable execution snapshots. Global shell execution/environment settings support validation, redacted assignment reads and runtime reload rollback; legacy managed agents retain their restricted inherited environment unless an explicit policy is activated. Full host-environment inheritance can expose host credentials to child processes and is not a confidentiality boundary. The staged native worker also assigns private per-agent caches for Go, Rust, Python, Node and other toolchains. Native admission can verify policy-approved environment entries against an internal immutable execution snapshot, rejecting subsequently injected or altered variables, while retaining the fail-closed broker gate and protected private-state checks. Explicit PATH removal survives provider path assembly. Shell execution mode is now applied to both foreground and background commands: default sandbox continues using the configured isolation path, while explicit operator-selected host execution runs as the controller OS principal without claiming broker or sandbox protection. Trust-mode transitions are rejected with active native-root or foreground agent work, and the runtime rejects a mode change while recorded background processes are running. Operator-owned `shell.workspaces` entries in the global config now resolve per-canonical-workspace overrides under the global trust ceiling, with deep-copied immutable policy snapshots and scoped foreground/background execution. Global mode, environment, executable search PATH and workspace overrides are installed together under one runtime lock, preventing a live reload from exposing an intermediate, broader trust policy. Rejected policy reloads cannot publish a new global PATH while managed workers retain the prior snapshot. Legacy standalone shell PATH setters now update the authoritative shell snapshot with the same lifecycle checks; direct workspace overrides must retain the global search path in order, and callers receive errors instead of silently retaining stale paths. The main application, standalone tunnel CLI and operator tool inventory now share one typed shell-policy conversion for explicit execution mode, host-variable rules, executable PATH and operator-owned per-workspace overlays. Overrides cannot elevate sandbox to host, widen inherited host variables, restore globally unset variables or replace global environment assignments, even through direct runtime setter APIs; unchanged global assignments remain valid in effective workspace snapshots, including explicit operator-owned host templates. Workspace-local files are never consulted for this authority. Workspace identity matching follows the existing registry validator, including safe legacy IDs, while dormant operator-owned policies remain scoped to their exact ID. Failed native foreground setup now retains close errors and fences an uncertain worker. Nested shell environment assignments are redacted from config inspection, and changing live managed workspace policies is blocked while matching agent work is active. Real-platform native conformance and full Go test verification remain pending.

- Canonical V2 plan execution mode can now be changed independently with `set_plan_execution`, preserving completed-phase history, task evidence, scheduling and Markdown through expected-revision CAS; attempts to change policy during an active worktree execution lease are rejected.

- A standalone Windows WebView2 trace harness under `tools/webview2-trace/` supports isolated or explicitly shared browser profiles, lifecycle/navigation diagnostics, bounded DOM snapshots, native CDP mouse and keyboard input, opt-in JavaScript/CDP commands, screenshots, console/network metadata, and script or live JSONL command automation. Built-in Temporary Chat scenarios now trace and verify Medium/High effort selection and exact runtime-configured connector mention attachment, prompt insertion, and single-attempt submission, with explicit submit permission and fail-closed integrity checks. Trace files are local and excluded from version control.

- Opt-in `migrate_plan` converts an eligible active legacy plan into canonical V2 YAML and semantic Markdown using a read-only preview, source content identity, explicit acknowledgement, and matching preview identity. Deterministic task and terminal-acceptance identities retain their original order and checked states; completed phases, next-phase routing, and effective neutral scheduling must pass parity checks. Ambiguous checklist ownership, non-prefix completion, or independently checked body acceptance fail closed with actionable preview diagnostics rather than silently losing history. Migration is rejected for stale revisions, active worktree execution bindings, and completed or abandoned plans; approved conversion shares the atomic authoring activation and rollback path, without rewriting unrelated plans or inferring priorities or dependencies.

- The plan engine now has a typed ordered task/acceptance model with stable phase and task identifiers, validated task states, immutable completed-work checks and semantic Markdown detail references. The V2 canonical renderer deterministically serializes typed YAML and normalized technical details, derives task/phase/plan progress and terminal acceptance from the tree, and computes repeatable SHA-256 content identities; completed phases, tasks and acceptance cannot be reopened, reordered or silently edited. V2 detail sections resolve stable headings, reject ambiguous or missing references and disallow duplicated phase/task progress markup outside code examples; technical Markdown does not control execution order. The execution policy remains one phase per session by default, with an opt-in continuous mode reserved for a future trusted phase-rebinding runtime. Version-aware discovery, workspace validation and reconciliation now support coexisting V1/V2 plans across active, completed and abandoned views; V1 authoring rejects overwriting V2 documents, including malformed versioned headers. Canonical `create_plan` now accepts a versioned typed V2 `plan_tree` and substantive Markdown `details` without legacy implementation-order checklists; structural updates share the established atomic CAS and archive path, preserve completed work and its referenced details, reject scope or schema changes and respect trusted phase execution bindings. A bound `update_plan_tasks` tool now persists V2 task status, blocked reasons and bounded evidence as atomic CAS checkpoints without resubmitting Markdown or renumbering completed work; per-phase session bindings survive partial checkpoints and reject stale/concurrent writers, while interrupted sessions can resume at the next incomplete task. V2 phase-local acceptance gates now participate in derived phase status and enforce a completed-prefix invariant. Both authoring results and project context report a typed next_action identifying an incomplete task, phase acceptance, or independent terminal acceptance; plans at 100% phase completion never archive while terminal gates remain unresolved. V2 agent completion verifies the current canonical task/acceptance-derived closed phase and revision against the trusted bound session before accepting completed; partial, blocked and cancelled release the binding without discarding checkpointed tasks. An explicit until_timeout phase readmission interface requires fresh scheduler approval and a persisted closed boundary; it fails closed until the scheduler is installed, while V1 and phase_by_phase remain one phase per session. YAML-first project_context now exposes bounded V2 overview and task/acceptance counters in its 12-plan/8KiB summaries, a separately capped selected phase/task tree, and opt-in task-specific semantic Markdown details (never returned by default); truncation, invalid plans and mid-read revision drift are surfaced explicitly. V2 scheduling metadata now validates p0/p1/p2/p3 priority, bounded priority/hold reasons, enabled/on_hold availability, explicit same-worktree hard dependencies and after_phase/manual_only preemption independently from derived task and plan progress. Dependency targets must resolve to existing canonical plans in the same worktree (active or completed, never abandoned), with active binding edits and started dependency rewrites rejected. Legacy V1 plans expose p2 as a read-only default and retain any user-authored priority prose without changes; no inferred priority or automatic scheduling is introduced. A read-only `preview_plan_queue` now resolves bounded same-worktree active/completed/abandoned plan dependency graphs, validates true terminal completion, reports actionable blockers and active execution bindings, and recommends only an eligible plan by authored urgency (p0 through p3, default p2) with stable name-based tie breaking. Cycles, invalid/ambiguous/truncated discovery, unknown or abandoned prerequisites fail closed; exact read-only focus selection remains available despite incomplete scans. No agent is bound, started, preempted or re-prioritized by this preview. CAS-backed `set_plan_scheduling` patches only V2 scheduling metadata using the existing atomic authoring writer, preserving task/acceptance and semantic Markdown, and validating the full affected worktree dependency graph before activation; dry-run never writes and stale task-checkpoint revisions fail closed. An authorized out-of-order queue choice can now emit a bounded, expiring read-only receipt with trusted actor, rationale, target worktree and canonical revision, audited through the existing instruction change stream; default-deny authorization, active leases and hard dependency blockers cannot be bypassed, and such receipts do not grant agent execution admission. Soft before hints remain explicitly deferred pending semantic and operator-override policy. Execution admission now enforces one scheduler-owned worktree lease with unpredictable epoch marker per owning session, complete queue/readiness checking even for explicitly selected plans, cross-session canonical write fencing and in-flight mutation pins. On uncertain restart, persisted lease markers deny automatic admission until an explicitly approved trusted-operator recovery revokes the old epoch; stale owners cannot checkpoint or terminally release a replacement marker. V2 until_timeout sequential admission now requires verified canonical phase closure and emits a phase-bound HMAC receipt without fabricating agent_complete, while V1 and default phase_by_phase remain single-phase. Read-only queries, audit-only agent completion and unrelated worktrees retain independent behavior. Legacy V1 parsing, authoring and execution behavior remain unchanged.

- Phase-boundary priority preemption now recomputes the bounded canonical worktree queue on plan creation, scheduling changes and task checkpoints, emitting scoped readiness/resolution events without stealing the active execution epoch. An eligible p0 supersedes lower-priority new admissions and blocks until_timeout continuation only after the incumbent phase closes. A safe handoff requires the independently verified canonical phase/task acceptance and persisted task evidence, a clean confirmed Git source revision, and successful agent_complete before another session can bind. A displaced plan is resumed from its unchanged canonical next phase/task and content identity, with Git source drift surfaced and a clean worktree rechecked; neither tasks nor authored priority nor dirty user files are rewritten. Manual-only preemption remains an explicit terminal handoff rather than a forced mid-phase interruption.

- Opt-in cooperative V2 mid-phase interruption now separates host-authorized bounded requests, read-only owner inspection, an explicit owner acknowledgment, and terminal handoff. Acknowledgment requires a current V2 CAS checkpoint with evidence-bearing completed task prefix and remaining incomplete task, an eligible urgent p0, a clean Git source and affirmative host non-idempotent-operation safety probe; it seals the lease epoch against further mutations but never releases it until an accepted partial/blocked/cancelled agent_complete. Successful handoff retains canonical progress and next-task identity, plus a size-bounded Git-excluded durable handoff receipt containing only CAS/source-HEAD references for post-restart source-drift-checked resume; malformed, stale or tampered receipts fail closed and are consumed after successful re-admission. Unacknowledged requests expire with bounded audit events but never automatically free a lease; operator cancellation is restricted to unacknowledged requests, while uncertain crashes require verified manual lease recovery. Unauthorized, stale, dirty, concurrent or forged acknowledgments fail closed, and source files are never automatically stashed/reset/rebased.

- CI now validates newly added and renamed implementation artifacts for leaked local planning identifiers, including numeric execution-step names and plan slugs, while preserving historical files and allowing genuine product lifecycle/progress concepts. The check also reviews newly introduced test identifiers and source comments rather than rewriting existing code.

- Desktop component restart now distinguishes legacy Go initiation ACK from a verified terminal result. Only a matching run/target/component generation, Go operation ID, newer owner revision and terminal `ready` status can show verified success; failed/degraded/cancelled outcomes remain explicit. Rust native operation replies (including long-lived login and reviewer decisions) are revalidated against the currently connected client after IPC completion, and restart requires explicit confirmation plus target/run/generation binding. The legacy service restart transport is tested as ACK-only and stays an explicit parity gap until the Go component-action ledger is exposed end-to-end with a correlated operation receipt.

- Desktop Runtime Diagnostics now has authenticated end-to-end service catalog proof through the actual Go owner and local control server: `runtime.service.list` validates the server PID, rejects unauthenticated, unavailable or tampered owner state and performs no restart or reload. Observability owner reads `telemetry.status` and `notification.status` now have separate scoped evidence for effective versus persisted telemetry overrides, live versus persisted notification configuration, absent coordinators, sanitized provider payloads and obsolete-run response suppression. These three read-only capabilities are individually certified in the source-derived Desktop ledger; no runtime service health or native WebView readiness is inferred from a service inventory.

- Desktop Runtime Diagnostics now has reviewed parity proof for explicit `doctor.read` and `tools.inventory.read` actions: read-only authenticated Go owners, target/run/generation-bound invocations, typed doctor and tool schemas at the Go boundary, safe UI projections and negative-path request tests. The diagnostics panel does not poll for these results, does not disclose raw provider errors or tool schemas, and discards responses from previous runs. `runtime.service.list` remains unproven until a successful control-server /services response and PID authority check can be tested end-to-end; native readiness and restart terminal outcome remain separate evidence.

- Go-bound Desktop Prompt authoring now has per-operation parity regressions for global/workspace create, update and confirmed delete, including inherited ownership, session generation and run binding, denied global authorization, malformed input, workspace spoofing and failed-write handling. The reviewed `prompt.create`, `prompt.update`, `prompt.delete` and read-only `skill.inventory.list` operations now have typed evidence in the Desktop parity catalog; unproven Skill mutations, runtime restart terminal correlation and future session Auto Prompt remain explicit gaps rather than fabricated Live coverage.

- Desktop parity proof now resolves exact executable Vitest/Go test declarations instead of accepting arbitrary suite names or text fragments. Go owner regression fixtures cross-check legacy runtime status against authenticated canonical status without conflating readiness, and Command Center/System Center tests cover developer-mode leakage and run/reconnect mismatches. The first two operator query capabilities, scoped Prompt list and Go-rendered Prompt get, now carry individual typed proof in the coverage ledger; Prompt mutations and session automation stay explicitly unproven. The exported Go application fingerprint was reconciled after verifying the read-only ChatGPT Web Desktop-profile status projection, without relaxing its API-drift gate.

- Desktop parity regression checks now verify canonical Go operation drift, owner-backed component catalog/status consistency, source-specific runtime readiness, and current target/run/generation fencing in System Center. The source-derived Desktop coverage checker resolves declared live evidence to actual regression tests and fails activation if Go operations or native/UI entrypoints still have unproven gaps. CI executes the gate independently; the dedicated Go-scoped Prompt Manager is certified at the entrypoint level, while future session-specific Auto Prompt automation remains an explicitly owned deferred gap. Desktop product activation remains disabled until full proof is available.

- Runtime Components and System Center now distinguish verified readiness from running-but-not-ready, stale, unknown, disabled, unsupported, unavailable, degraded and failed Go owner states. Runtime Components has state filters, independent list/inspector scrolling and keyboard-accessible Back with focus restoration; inventory count is separate from verified-ready count. System Center offers an in-place Services inspector, four accessible keyboard tabs, and a bounded responsive Dialog for narrow or short windows while retaining its scroll-only body and fixed footer. Native status, target mismatch and unverified prerequisites cannot silently turn the system indicator green. Desktop sidebar selection and route fallback now recognize existing agent/prompt nested views and legacy diagnostics deep links without creating duplicate navigation or status authorities.

- Desktop now includes a dedicated **Runtime Diagnostics & Tools** section for on-demand Go doctor, service inventory and canonical tools catalog, with a run-bound native operation authorization view and sanitized diagnostic copy. Readiness evidence distinguishes native runtime ownership, Go control and event-stream transport, configured Go service prerequisites, and current versus stale Go owner revisions; a pending service prerequisite no longer implies a failed native OpenAI WebView. Existing runtime update, restart and developer-source flows remain authority-checked and confirmed in full Runtime management. System Center Tools now offers native notification quick settings and a source-tagged, secret-excluded status summary for clipboard export, without adding OS file APIs or new background polling.

- Runtime administration now includes a dedicated **Telemetry & notifications** section showing Go-owned product telemetry consent/effective overrides, provider registration/delivery health, independent approval/completion/background notification lifecycle, and Telegram bot, topics and Logs Mini App readiness. It uses canonical run-bound status evidence and explicit Go reads, with no Desktop bot polling, secret display or artificial worker checks. Telemetry preference changes are confirmed; configuration and eligible component repair reuse their existing Go-authorized screens. Completion hook registration and background notification bridge report separate owner evidence, with sanitized startup and dependency causes instead of false readiness.

- Desktop runtime administration now separates Go configuration, MCP security, maintenance, and Developer Mode source/profile controls from Desktop-local Settings. Runtime Configuration reuses the canonical FieldSpec setup dashboard without reducing first-run wizard coverage. The Security area provides bound Go authentication and notification status, confirmed MCP policy changes and credential migrations, and verification. Passive config, OAuth, workspace-container and shell-session observations report owner presence without inventing readiness or opening sessions. Raw-token rotation remains clearly identified as a CLI workflow until trusted native delivery is available.

- Desktop now provides a dedicated **OpenAI Services** management page for Go-owned browser diagnostics, ChatGPT Web login/doctor/logout, secure tunnel runtime configuration, admin scope/key controls and managed tunnel resources (list/get/create/update/use/delete). Remote inventory, live browser verification and control-plane operations are explicit actions rather than status polling; trusted Tauri shell IPC handles one-time tunnel credentials. Passive Go status includes tunnel generation and sanitized Go-owned browser/Desktop-profile evidence without treating physical Rust WebViews, attached leases or an enabled flag as proof of authentication or service readiness.

- Desktop now has a dedicated **Integrations** management page for Go-owned RTK, global CodeGraph, TypeSafe and cloudflared executable status, probing and authorized lifecycle actions, alongside inspect-only Ponytail, Caveman, Fanout and semantic diagnostics. The shared runtime status catalog now reports configured RTK/CodeGraph executable-path presence as sanitized scalar evidence without probing, inferring installation or granting implicit readiness; Cloudflare binary state stays separate from active tunnels and CodeGraph workspace indexes.

- Desktop now has a full-window bottom status bar spanning beneath the sidebar and page content, including setup and loading screens. It shows the active runtime connection and target without additional polling, and uses the same neutral background as the titlebar regardless of Canvas Mode.

- Desktop now includes a dedicated **MCP Servers** management page for Go-owned upstream HTTP and stdio servers, with searchable inventory, independent list/inspector scrolling, confirmed configuration and lifecycle actions, on-demand health/tool discovery, and single-server JSON import. HTTP servers can complete and revoke OAuth using Go-issued manual authorization sessions and protected callback submission, without reviving the retired Browser Admin callback listener. Sensitive environment/header values are excluded from the UI.

- Desktop now provides a dedicated **LLM Providers** page for Go-managed conventional providers, core Ollama local/cloud setup, model discovery/search/probe and selection, with explicit confirmation for provider removal and API key clearing. A protected one-time native credential entry stores provider keys through the authenticated Go secret store without exposing raw secrets to generic operation JSON, settings, activity or response screens. ChatGPT Web browser inference and fallback remain reserved for the later shared-session implementation.

- Desktop now has a dedicated **Prompts** management route with global/workspace source provenance, in-scope create/update/delete, explicit inherited overrides, Go-rendered arguments and saved-definition preview. The existing OpenAI Prompt dialog can insert rendered arguments into the Primary draft without submitting. The new Skills tab inspects Go-owned inventory and supports confirmed GitHub-managed install/update/remove through the authenticated runtime gateway; agent-only Rules, Memory, Plans and future automatic Prompt triggers remain explicitly unavailable rather than exposed as unguarded desktop mutations.

- System Center's Activity tab now presents source-tagged Go operation receipts and separate Rust Developer Restart/Tunnel progress, with guarded terminal verification and links to full runtime/activity inspection. The Activity journal adds Go-side level/source/text filters and explicit bounded-history omission/cursor-gap messages. Go runtime status now refreshes on committed agent, approval, execution, process and completion events with scoped, coalesced passive observations rather than waiting for generic Activity events or adding domain reads to status queries.

- Desktop Activity now includes workspace-scoped Go execution history and output previews, running/finished process inspection with confirmed finished-only cleanup, and completion history/current/doctor/feed snapshots. Execution, process, tool-call and completion states remain separate; retained history is bounded, rejects stale session or foreign workspace results and marks snapshot and output limits explicitly.

- Desktop Managed Agents now supports Go-bound Spawn and bounded Wait actions, with an inspector showing parent/child tree, execution attempts, recovery state and revision updates. Approvals adds advisory Go explanations with retry, explicit opt-in runtime-session grants for eligible similar commands, and expiration-aware approval and grant controls. Go retains all scheduling, ACL, retry and final decision authority.

- Desktop Workspace inspector now provides parameterized, checksum-verified Project Context previews with Go-reported truncation and integration diagnostics, plus workspace-scoped CodeGraph status, initialize and synchronize controls. CodeGraph actions require explicit confirmation, current Go index/executable eligibility, session-bound native transport and terminal status verification; global CodeGraph installation remains a separate operation.

### Changed

- Desktop Activity tables now distinguish event Type from execution Status. Runtime, Activity and Tool Calls use selectable infinite-scroll or page-based browsing (25/50/100 rows), with cursor-backed older history fetched on demand rather than fixed 80/160/500-entry UI caps. Historical tool-call summaries come from a narrowly filtered, sanitized journal query; realtime streams and rotated journal files retain their bounded safety limits.

- Desktop Activity and Logs tables now reserve semantic status badges for the Status column and show a dedicated Message column. Tool-call messages prioritize safe action-specific summaries over repeated method/call IDs and generic transport completion text; detailed request/response diagnostics remain isolated in the authenticated inspector.

- CodeMCP Desktop operational record views now use compact sortable DataTables with keyboard-accessible selection, resizable and configurable columns, and selectable row density. Runtime logs, activity, tool calls, executions, processes, completions, managed agents, approval requests and grants, catalogs, component inventory, model discovery, upstream tool discovery, and prompts retain their existing scoped inspectors and protected actions while replacing tall stacked record cards.

- Interactive `cm config list` and `cm config ls` now dim default values and unconfigured secrets, and accent custom values and configured masked secrets without trailing status labels. JSON list entries include `value` and `is_default` when the default state is known; redirected plain output and secret redaction remain unchanged.

- Desktop Runtime Configuration now shows the bounded Go-owned settings snapshot in a scrollable inspector, with redacted secrets and stale-run responses discarded. Capability parity CI certifies the authenticated configuration source and snapshot reads while rejecting test declarations with non-callable callbacks.

- ChatGPT Web managed-agent turns now retain the ChatGPT-selected default model instead of automatically opening the model list and choosing its first entry. The first-turn paid control flow changes only the available effort slider, while explicit model requests continue to use their separate verified selection path.

- Canonical V2 authoring now stores only structural IDs, execution/task states, scheduling and semantic `content_ref` anchors in YAML. Plan title/overview, phase and task descriptions, and acceptance labels are authored exclusively in Markdown content; read projections resolve those anchors for existing clients. Legacy V2 remains readable without changing its prior content identity; the workspace's active V2 plans are migrated through checked CAS writes with their existing task progress, ordering, scheduling, acceptance and completed-history evidence preserved.

- Canonical V2 plans now expose `overview` only at the plan root, not on individual phases. Phase-specific requirements live in semantic Markdown `details`; V1-to-V2 conversion retains phase prose there instead of duplicating it in YAML. The `create_plan` contract rejects nested phase overviews. Existing V2 plans with legacy phase overviews remain readable at their original content identities, and canonical updates preserve that text in Markdown while leaving ordering, priorities, task status and completed history intact.

- Plan authoring guidance now recommends canonical V2 YAML task/acceptance trees for new plans while retaining legacy V1 request compatibility. Built-in skills and workspace instructions distinguish V1 checklists from V2 semantic Markdown, describe the default single-phase execution policy, and require verified canonical closure, a source commit when needed, and fresh scheduler authorization for V2 continuous phase readmission. The HTTP and stdio MCP plan authoring, checkpoint, scheduling and migration contracts have added compatibility coverage; desktop and CLI operation boundaries remain unchanged.

### Fixed

- Completing a primary MCP session no longer permanently closes its shell or interrupts its running background processes. Managed-agent cleanup remains restricted to terminal attempt generations, and already-closed shell identities provide safe recovery guidance.

- MCP shell, workspace, plan execution and native-broker denials now provide stable guard and reason codes with safe recovery guidance. The Desktop Activity inspector shows these diagnostics for failed tool calls, while private control-plane paths and execution details stay out of guard results and activity records; HTTP and stdio MCP clients receive the same structured denial information.

- Protected native-worker broker admission now rejects nil or canceled readiness probes without spawning workers, classifies nonready transport, version and missing-grant errors, and omits untrusted broker status/error text from diagnostics. No readiness-only response grants protected worker execution.

- Protected worker resource-service operations reject missing contexts before grant or OS authority calls. Broker scoped credential operations also recheck canceled contexts after authorizer callbacks and storage verification to prevent authorization or vault work after a request was withdrawn.

- Developer `make run`, `make build`, `make restart`, and the native PowerShell launcher no longer place the Go build cache inside the protected CodeMCP configuration root by default. Go now selects its normal OS cache, while explicit host `GOCACHE` and `CM_GOCACHE` overrides remain supported. MCP shell access to protected configuration, broker and credential state remains blocked.

- Developer `go run` managed-service rebuilds now write their transient Go output in a private temporary directory outside the managed configuration root, then stage the verified executable through rooted file operations. This prevents an externally launched Go compiler from following a replaced configuration directory into an unintended build output and cleans temporary files after success or failure.

- Managed environment snapshot reads and writes now reuse the explicitly selected, pinned configuration-root handle on their initial open instead of trusting a path that may have been rebound before snapshot access. Substituted directory and symlink aliases fail closed without touching the old snapshot or an outside destination. Linux service ownership checks also accept canonical quoted `ExecStart` paths and harmless `systemctl show` metadata separator spacing while continuing to reject ambiguous or changed loaded arguments.

- Selected config roots now retain an open handle to the verified physical ancestor when marking or removing the root marker, so later symlink or directory replacement cannot silently redirect those operations. Installed-service ownership checks also compare the loaded systemd unit and launchd argument list against the verified on-disk definition, failing closed on unverifiable overrides or stale loaded commands.

- Windows managed-service ownership inspection now validates the installed Task Scheduler launcher script and its effective runtime command, not only the task XML and launcher pathname. Invalid or changed launchers are rejected before service operations; historical managed task names remain identifiable without silently changing service IDs.

- Config-root initialization now checks that a selected root still resolves to its originally selected physical location, rejecting changed directory ancestors before writing the managed-root marker. Managed environment snapshots are now persisted using directory-anchored operations and reject linked runtime paths or root changes during writes. Linux managed-service ownership checks also reject systemd drop-in definitions that could override the verified service command.

- Managed service operations now inspect existing service definitions, including stopped services, before writing to a selected configuration root. Aliases that resolve to an already-owned root are rejected without changing historical service IDs, replacing installed definitions, staging binaries or overwriting shared environment snapshots.

- Desktop Activity now lets operators select an authenticated workspace for process, execution and completion records, reads each tool call's canonical diagnostics in its event workspace, and distinguishes expired or unavailable details from missing scope. The tool-call inspector shows sanitized request arguments as soon as the call starts, displays a separate pending response until completion, and preserves the request while loading its result; domain records refresh while active without stale runtime data overwriting the current view.

- Managed `up` and `restart` now reject a conflicting running service identity before staging a development executable or writing a shared environment snapshot. This avoids corrupting a running service's restart environment when a different lexical config-root alias addresses the same directory, without silently changing existing service IDs.

- Development managed-service restarts now validate Go-run source-root metadata and temporary build paths using rooted filesystem access. Symlink-backed metadata and build directories are rejected before rebuilding, while identical rebuilds retain the existing staged executable instead of replacing a binary potentially in use.

- RTK command rewriting now accepts Go, Git and other supported commands preceded by unchanged `env` assignments or shell variable assignments, instead of rejecting valid environment-prefixed rewrites. Invalid RTK rewrites still fail closed, without printing potentially sensitive command arguments in validation errors.

- Refreshing `project_context(plan_execution=true)` after a verified phase closure now retains the closed binding for terminal agent completion instead of silently binding the next phase. Sequential V2 `until_timeout` execution now requires explicit `continue_next_phase=true` and retains scheduler admission, closure verification and receipt safeguards.

- Developer CLI launches pin the selected absolute configuration root across later environment changes, reject explicitly blank `--config-dir`, fail safely without an absolute HOME and preserve flag/environment precedence. Go-run staging now uses rooted filesystem operations, rejects symlink-backed stage ancestors and root entries, verifies the opened root identity at staging boundaries and checks SHA-256 before binary reuse without automatically pruning running executables or clearing active Go build caches. Managed `down` resolves installed service identity without restaging transient executables, so a missing config root does not prevent cleanup. Windows Scheduled Task matching validates structured task XML including account principal, privileges, working directory, trigger and restart policy instead of trusting a few matching strings; safe scheduler defaults are normalized without accepting changed privilege or execution fields. Makefile and native PowerShell launch paths resolve relative Go cache paths, preserve host toolchain choices and keep isolated test caches out of the operator configuration root.

- Configuration initialization and removal now fail closed when managed credentials are missing, inconsistent or unreadable: fresh initialization and destructive cleanup share a stable root-specific filesystem lock with setting mutations, including across processes; the lock is stored outside the removable config tree, forced MCP token rotation validates its persisted hash, and uninitialization preflights every managed secret domain before browser profiles can be removed. Managed inventory includes both tunnel runtime and administrator credential slots even when unconfigured, and reset metadata with retained tunnel credentials requires explicit recovery rather than silently hiding secrets during cleanup.

- MCP credential rotation and forced initialization preserve newly committed one-time tokens when a runtime reload fails, marking runtime synchronization as pending instead of losing the token in a generic error. CLI and TUI now show that the running process may still accept the previous token until reload/restart succeeds; one-time plaintext token visibility remains confined to the intended result/modal. Runtime status fingerprints incorporate hashed credential identity so credential-only changes remain visible as pending after a failed reload without exposing plaintext. Authentication enable and Telegram/TypeSafe setting mutations validate existing configuration before touching stored credentials; tunnel management and Telegram authorization recheck current configuration under a mutation fence to avoid overwriting concurrent token rotations.

- Configuration saves now snapshot managed tunnel credentials alongside JSON metadata, attempt coordinated rollback when a downstream write fails, and leave an explicit recovery-required fence if the previous state cannot be safely restored. Managed root markers are checked through rooted file operations to reject unsafe symlinks and prevent accidental overwrites of existing valid markers.

- The released v0.24 migration now constructs verified staged tunnel metadata before strict canonical configuration validation, preserves migrated tunnel credentials without retaining legacy plaintext admin fields, and refuses inconsistent or pre-existing staged metadata rather than weakening the production recovery guard. Migration also rejects symlink-backed or overlapping physical staging, journal and lock destinations before making writes to protect released source state. Missing mandatory MCP credentials still block promotion.

- Native foreground commands preserve the leader's successful exit status when descendants keep output pipes open past Go's wait deadline, reporting truncated output instead of a generic command failure. Background processes now reap exited leaders without waiting indefinitely on inherited pipes, serialize stop/close operations, and retain failed cleanup records instead of pruning evidence that private state is unsafe to delete. Windows Job Object release checks for remaining processes; Unix termination rejects process groups not owned by the launched command.

- Installing an opt-in native shell launcher now requires an explicit broker readiness preflight and broker-owned worker-root release capability. An OS native launcher additionally rejects missing worker-root provisioning and filesystem-access verification contracts rather than treating a noncancelled context as evidence that privileged broker readiness succeeded.

- Background process admission no longer holds the global process manager mutex during potentially blocking provider preparation, broker checks or OS startup. Pending starts reserve capacity before preparation and remain tracked until execution-journal persistence and process registration finish. Cleanup fences admissions, waits for them, then rechecks the committed process list before deleting agent-private state. Native worker root leases are bound to one canonical workspace for each agent attempt rather than silently accepting cross-workspace reuse.

- Managed-agent cleanup now fences new work, cancels active foreground commands and stops background processes before deleting private HOME/cache state. Foreground commands are tracked by attempt, and a failed private-directory deletion retains its path for a later cleanup retry. A native worker-owned root is never deleted directly by the operator process. Native background readers close inherited stdout/stderr pipes after a bounded drain timeout and report `output_truncated` separately from the actual command exit code; readers that cannot be stopped remain a cleanup failure. On Windows, native processes start suspended, enter a kill-on-close Job Object and resume only after successful assignment; assigned Job Objects replace unsafe process-snapshot fallback when soft termination fails. Protected worker admission remains disabled until broker identity, filesystem rights and native lifecycle behavior are independently verified.

- Linux managed-agent Go module staging now rejects protected credential/config subtrees and entries owned by unrelated host users even if a staging directory is marked ready, preventing accidental disclosure through an operator-configured cache mount. Background process cleanup/shutdown now preserves the first accepted terminal intent, so a cleanup racing with global shutdown cannot misreport shutdown as agent-stopped. Added isolated regression coverage for both cases; full shell package tests still require the pinned Go module sources.

- Linux managed-agent sandbox can opt in to an operator-provisioned **read-only Go module staging cache** without mounting the host `$HOME`, `.cm` configuration, or host `GOCACHE`. The trusted service-only `CM_AGENT_GO_MODCACHE_STAGING` selector validates a finalized Go module cache tree, rejects protected paths, linked/special files and unsafe permissions, and mounts it at `/tmp/go/pkg/mod`; per-agent `GOCACHE=/tmp/cache`, offline Go proxy and network isolation remain unchanged. Synthetic Go modules successfully compile inside real Bubblewrap with `GOPROXY=off`; full CodeMCP shell tests still require provisioning the project's actual pinned dependencies.

- Background `ProcessManager.Shutdown` now permanently fences future process starts under the same admission mutex before snapshotting running processes. This prevents a concurrently admitted process from escaping shutdown; new regression coverage checks rejection after shutdown and idempotent teardown. Full package verification remains blocked by uncached Go `golang.org/x/sys` under the isolated offline runtime.

- Linux sandbox ELF dependency closure now inspects `DT_NEEDED` even when a binary has no explicit RUNPATH and fails closed if an imported library cannot be verified in its scoped dependency closure or mounted system-library roots. Regression fixtures cover a deleted custom shared library, protected `.ssh` library, and real Bubblewrap execution of an ELF with a `$ORIGIN`-relative `.so`; this remains a bounded loader search rather than complete dynamic-linker emulation.

- Linux managed shell mount planning now validates and reserves the required shell executable and its interpreter/library closure **before** consuming the bounded optional host PATH mount budget. Missing/unsafe required executables fail closed instead of being silently skipped when PATH contains hundreds of entries. Added isolated regression coverage for provider-last and provider-missing cases.

- Managed background agent processes now keep their Linux OS-sandbox launcher bound to the process lifetime rather than the MCP request lifetime, preserving active jobs after request cancellation while rejecting canceled requests before launch admission. Added regression coverage for the replaced `exec.CommandContext` wrapper, request cancellation and explicit agent-owned process cleanup. Full `start_process` integration and Go package tests still require the isolated offline module cache.

- Added a native Linux Bubblewrap process-start regression exercising a large `--args FD` manifest through `exec.Cmd.Start` and `Wait`, verifying the expected background command output. This tests the launcher FD transport independently; CodeMCP's `start_process` orchestration/transport and cleanup acceptance remain separate.

- Linux managed shells now prioritize executables named by a bounded inspection of their command arguments and shell source before mapping optional host PATH binaries. This makes explicitly invoked custom tools reachable beyond the 256-file mount budget without mounting whole toolchain folders; regression tests cover late-PATH ordering and the real Bubblewrap foreground command path. Dynamically constructed commands and full OS-level acceptance remain pending.

- Managed Linux executable closure now rejects an unavailable `#!/usr/bin/env` interpreter for a required shell provider, while skipping an invalid optional PATH entry without blocking unrelated agents. System executable symlinks are resolved and checked before trusting their target, preventing references to protected host paths. Added synthetic missing-interpreter and optional-tool regression coverage.

- Linux managed-agent shell preparation now skips broken **optional** PATH executables (such as invalid shebang or symlink closures) while failing closed for the selected required shell provider. This prevents an unrelated host utility from denying every agent shell launch; regression tests check both paths. Foreground/background end-to-end verification remains separate.

- Managed Linux agent executable closure now discovers ELF `DT_NEEDED` libraries from explicit `RUNPATH`/`RPATH` entries (including `$ORIGIN` paths), recursively maps individual trusted shared-library files, and rejects protected library sources without binding whole runtime directories. Synthetic GCC-built dynamic executable tests cover permitted and protected library locations. Broader loader search rules and full Bubblewrap runtime regression remain pending.

- Linux managed-shell toolchain mounts now inspect bounded shebang chains and ELF `PT_INTERP` to locate interpreter executables without granting broad host filesystem mounts. `#!/usr/bin/env` accepts arbitrary safe executable names rather than a language allowlist; protected paths, invalid links and interpreter cycles fail closed. Removed the blanket read-only `/opt` system mount so third-party executables must use scoped per-file mappings. Additional dynamic-loader search paths and complete Bubblewrap integration tests remain outstanding.

- Fixed Linux managed-shell Bubblewrap `--args FD` dispatch: only sandbox setup options are loaded from the argument file; the command and its arguments remain on the caller argv as required by Bubblewrap. Previously a large mount plan could produce only a usage message because Bubblewrap received no executable. Added regression assertions that the FD manifest contains options and preserves the inline command, and rejects manifests without a command.

- Linux Bubblewrap launch now supports passing large argument manifests through an unlinked private file descriptor (`--args FD`) instead of process argv. This reduces host `execve` argv pressure for long mount plans without changing Bubblewrap's independent 9,000-parsed-argument limit; executable mount counts remain separately bounded. The manifest excludes environment values; tests cover NUL validation, manifest ordering and a real Bubblewrap fd handoff.

- Managed Linux agent shells now bound external executable mounts to avoid both the previous 4,096-executable startup failure and Bubblewrap's 9,000-argument limit, prioritizing the selected shell provider and earlier host PATH entries. PATH discovery preserves user ordering; Bubblewrap also accepts commands with empty Args and preserves explicit argv[0]. Added regression coverage for oversized lists, the Bubblewrap argument budget and environment-value exposure; tools beyond the current mount budget still need on-demand closure support. Full Bubblewrap integration tests remain required before acceptance.

- Linux managed-agent Bubblewrap now discovers additional executable files from effective host PATH instead of a fixed set of system directories and maps selected host binaries read-only without binding whole user homes. Managed shell PATH retains accepted external tool directories; Bubblewrap no longer serializes its current child environment values through `--setenv` argv. Comprehensive runtime/toolchain integration acceptance remains pending the isolated Go dependency-cache setup.

- Plan execution lease recovery can now revoke an unattributed legacy lease after verified local operator approval, without forging ownership metadata or bypassing active locks. Recovery records whether the lease had verified provenance, rejects inconsistent owner metadata, and rechecks ownership before revocation. Plan recovery approval responses now explain local Desktop and CLI review options and report pending requests when a waiting tool call expires.

- OpenAI Tunnel now attempts bounded generation recovery when repeated control-plane `tunnel_client_not_seen` or `tunnel_client_not_connected` poll errors persist for at least two minutes and three failures. Isolated poll errors, normal empty long polls, and authorization failures do not trigger that recovery; successful polls reset the failure history.

- Plan execution lease recovery now uses an exact, one-shot operator approval decision instead of an unconfigured production authorizer; a cross-process worktree owner lock prevents revoking active runtimes, and recovery revalidates the marker after approval without holding the manager mutex during reviewer actions and writes an on-disk approval/outcome journal without exposing lease tokens. Queue previews distinguish abandoned durable leases from eligible plans and continue to permit verified same-session phase readmission. Generic workspace file tools cannot modify or delete the managed execution lease directory, and managed Linux agent shells see a private mount instead of the host's execution markers.

- Managed-agent background sandbox regression coverage now executes the actual Linux Bubblewrap launcher and verifies workspace access, isolated HOME, and denial of a private credential fixture outside the workspace.

- Destructive config lifecycle operations now validate the entire managed root and owned-entry structure before purging secrets or removing files; browser profile discovery/locking runs before secret purge, and unsafe or substituted paths fail closed.

- Tunnel admin verification is now persisted through a dedicated credential-and-scope-checked path; ordinary config writes cannot forge or promote verified Read/Manage access, stale scope/key changes invalidate proof, and legacy plaintext verification metadata is removed from `config.json`.

- Encrypted secretstore master-key publication now synchronizes key and parent directories on Unix, verifies file identity through publish and read paths, and fails closed on observed substitution. Windows retains file sync and directory identity checks without promising unsupported directory-metadata fsync.

- Linux/WSL managed-agent shell commands now use OS-enforced Bubblewrap filesystem/network isolation with private HOME/config, while agent background processes use the same restricted launcher and process-tree cleanup; unsupported hosts fail closed. Trusted Bubblewrap discovery also handles root-owned executables appearing with unmapped UID in nested user namespaces. Developer shell and Makefile access to `$HOME/.cm` remains unchanged.

- Legacy tunnel admin credentials are scrubbed from merged `config.json` during migration after being stored in the encrypted secretstore, preventing plaintext admin key retention across repeated config saves.

- Recovery of uncertain plan execution leases now validates the canonical marker token and rechecks file identity and contents after operator authorization; malformed or replaced markers remain preserved and recovery fails closed.

- Canonical plan runtime tool registration now includes `set_plan_execution` capability metadata, scheduling changes to a different plan are fenced without blocking active worktree execution, and bound final-phase completion permits valid terminal acceptance. Regression tests also cover inline recovery approval metadata and CLI resolver pagination with an expanding public command catalog.

- Configuration persistence now refuses to recreate an initialized or orphaned root over existing state, preserves tunnel credentials unless an explicit Set/Clear intent is supplied, and reports reconciliation instead of rolling back with stale settings on runtime reload failure. Developer Makefile commands continue to use the normal `$HOME/.cm`.

- Encrypted secretstore state now fails closed when its master key is missing, corrupt, changed or incompatible with existing records; writes and deletes validate existing ciphertext instead of silently losing recoverable secrets.

- OpenAI Secure MCP Tunnel no longer forces a full backend and embedded MCP server restart solely because no tool request arrived for ten minutes. Healthy long-poll sessions remain connected during inactivity; SDK poll recovery, explicit stop, configuration changes, and actual backend failures retain their existing lifecycle handling.

- Managed ChatGPT Web subagents now require verified effort control discovery before any connector mention or prompt input, including when controls hydrate late, are missing, or become ambiguous. Composer-local effort dropdowns take precedence over separate header model selectors. Real WebView2 tracing confirmed that the power slider's ARIA thumb is `aria-hidden`, while native Arrow keys must be sent to its focusable `data-reasoning-slider` menu row; driver discovery and per-step verification now handle this layout without changing the default model. The combined model/effort menu is never treated as a selectable model-radio effort menu. Native connector activation waits for its first `@` to settle and safely clears an exact duplicate before proceeding. The Go driver also recognizes ChatGPT's current contenteditable textbox and conversation search-unit DOM, so successful submissions and completed assistant replies are recognized using per-turn status and final response actions rather than obsolete message attributes.

- Desktop Activity tool-call inspection now requires an explicit matching Go workspace ID rather than authorizing a detail by call ID alone; authenticated Go transport and UI regressions prove cross-workspace denial and stale-run isolation. Telemetry enable/disable now has authenticated Desktop socket tests for persisted preference and effective override readback. The Desktop configuration read path now returns bounded, redacted, filename-only metadata instead of leaking absolute source paths; a read-only Runtime inspector renders only the safe projection.

- Go update checks now enforce bounded HTTP/check timeouts and project validated current/latest/status data to the Desktop Runtime view, while retaining the shared JSON viewer. Offline browser doctor, integration probes and runtime service terminal-receipt regressions keep unavailable, unverified and initiation ACK distinct from canonical terminal success.

- ChatGPT Web managed subagents now adjust the paid effort slider with trusted browser keyboard Arrow keys and verify each DOM-reported step instead of relying on ignored synthetic key events. When a detected paid slider or standalone Think control cannot be verified, the managed turn stops before prompt submission rather than silently falling back to the default effort.

- Desktop Activity now offers a bounded, authenticated Go runtime journal inspector with cursor-safe log reads and explicit stale-session refusal; approval stream projections suppress expired pending decisions. Deep-linked workspace and approval routes require the selected runtime target, run and generation before exposing resource context, and System Center regressions cover unknown/disabled/foreign component states.

- Runtime telemetry preference changes now verify the saved Go state and re-read the effective policy before displaying confirmation; managed Skill review freezes the selected scope/source/name and checks the returned Go result before showing completion. Process list/detail Desktop parity is backed by authenticated workspace-isolated Go control transport regressions.

- Desktop grant revocation now requires matching, nonempty request and workspace identities and checks both under Go's approval-manager lock before revoking a runtime grant; cross-workspace or unconfirmed requests cannot remove another grant.

- Desktop Runtime diagnostics and observability now offer deliberate, run-bound Go health, interface, version and telemetry reads with filtered sensitive metadata and stale-result protection. System Center no longer presents Go health, operation receipts or safe-summary revisions from a replaced runtime as current, and keeps Developer tools behind the mode gate. Upstream tool discovery distinguishes saved configuration from an observed tool catalog and clears stale results on refresh.

- Desktop reviewer approval and denial now enforce the native confirmation boundary for review-classified mutations; authenticated Go reviewer tests prove no unconfirmed dispatch. Canonical Desktop coverage now certifies Go-bound approve/deny terminals, explanation status/detail, signed Runtime status synchronization, and the full LLM management UI after independent transport, stale-session, redaction and first-class UI regression checks.

- Desktop Setup configuration inventory now reads the canonical Go FieldSpec catalog in bounded eight-item pages, preventing oversized Desktop protocol frames while retaining run binding and redacted secret settings. CodeGraph boolean configuration updates use serialized Go-owned compare-and-set validation to reject stale concurrent Desktop mutations.

- Desktop managed-agent cancellation and TypeSafe integration enable/disable now require confirmed native operations, and TypeSafe rejects unexpected payload fields. First-class LLM provider inventory/details, agent lifecycle and scoped approvals/upstream inspection received authenticated Go transport plus typed Desktop UI regression coverage; remote OAuth, destructive grant scope and unverified external integrations remain explicitly gated.

- Desktop ChatGPT WebSurface allocation no longer caps managed subagents at eight while `agent.max_parallel` allows more. The native host now uses the Desktop protocol's bounded surface ceiling, leaving configured managed-agent concurrency to the Go manager and preserving a separate surface for the primary ChatGPT session.

- Workspace CodeGraph index initialization and synchronization now require an explicit Desktop confirmation in both the typed client and authenticated Go operation gateway. Project Context reads classify missing workspace IDs, unknown registrations and out-of-scope project paths with typed errors instead of generic internal failures; Desktop context/index tests verify checksum and truncation reporting, source-change freshness, stale run rejection and real offline init/sync receipts.

- Desktop runtime configuration actions now require confirmed safe export and reject generic credential reveal/rotation or unrestricted configuration mutations. The Integrations CodeGraph enable/disable path remains limited to Go-owned boolean settings with an expected value, while independent Go transport and UI tests verify secret-excluded exports and configuration validity. Desktop version/about responses now exclude private executable and configuration filesystem paths.

- Desktop now requires explicit confirmed Go-bound requests for MCP authentication enable/disable, and refuses raw-token rotation through its generic operation transport until a trusted one-time credential delivery path exists. The Runtime security screen continues to show only Go-owned configured/enabled flags, never the token or token hash.

- Desktop MCP Server management now uses a Go-issued keyed revision token for configure, enable, disable and remove requests. The Go owner validates the precondition and commits each update under the same per-server mutation gate, preventing concurrent Desktop and CLI writers from silently overwriting changes after a stale check. Rejected writes perform no connection/OAuth cleanup; sensitive upstream environment/header fields stay redacted in Desktop responses, while non-secret configuration edits preserve managed secrets.

- Runtime Telemetry & notifications no longer changes Go-owned service cards to `not_observed` during a same-run status resynchronization. A complete validated full-resync reply replaces the canonical status snapshot atomically, without an intermediate empty loading state; paginated or regressed replies still fail closed and require a fresh full read. During actual status transport failures, notification and Telegram owner cards retain only same-target/run/generation last-observed evidence explicitly marked Stale, with no implied current readiness or authorization. The independently read Go telemetry, provider and legacy prerequisite states remain separate.

- Desktop Runtime Components no longer uses a page-level scrollbar around nested panes. The Runtime shell now provides a fixed-height viewport, an independently bounded runtime overview, and full-height list/inspector ScrollAreas so long component inventories fit the window. Temporary Go status resynchronization no longer collapses the component list or inspector: last observed entries remain visible with an explicit Stale state, while restart authorization stays disabled until current run-bound Go evidence returns. Genuine runtime switches invalidate cached observations. System Center applies the same read-only stale presentation without introducing another Go status poller.

- Go runtime readiness now reports completion-notification availability from its own completion hook instead of incorrectly substituting the background-notification bridge status, preventing false Pending prerequisites in Desktop and Telegram status summaries. Desktop recovery warnings now distinguish pending Go service prerequisites from actual native host or runtime connection degradation.

- Desktop OpenAI Prompt insertion now waits for the primary native ChatGPT WebView to become visible after its picker dialog closes, restores focus before inserting, and rejects stale runtime/session bindings. The composer bridge also recognizes nested editable fields, preserving drafts without submitting messages.

- Desktop workspace administration now verifies current Go-owned workspace and container records before access changes, membership edits, unregister, purge or relocation. Stale registry reads, session switches and in-flight operations cannot reuse old access data or navigate a replaced workspace. Relocation exposes reviewed Go conflict-resolution policies instead of requiring CLI fallback; all operations retain native target/run binding and Go authorization.

- Fixed System Center's four tabs clipping overflowing content instead of scrolling: the popover now has a bounded resolved height, its tabs and shared ScrollArea own the remaining vertical space, and switching tabs resets scroll position while keeping the header, tab list and footer pinned. Long operation labels and Developer diagnostics wrap within the available width.

- Desktop System Center now presents four compact areas (Overview/Issue Center, Services, Activity, Tools) and the Runtime page shares its searchable, filterable Go-owned service explorer with detailed health and operation progress. Developer-only WSL rebuild data and logs no longer appear in ordinary Overview/Activity or mount on the Runtime page outside Developer Mode. Independent service Restart follows guarded confirmation, fresh scoped Go authorization and observed terminal readiness; ungranted component actions remain inspect-only.

- Desktop now shares one runtime-bound, reference-counted Go status-sync store across System Center, Home/Connections, tunnel health and approval change detection. Signed cursor snapshots and deltas replace redundant passive status polling; stale/disconnected health becomes Unknown, while native offline ownership, Developer Restart, approval detail hydration and existing native WebView placement remain separate authorities.

- Desktop now reads the Go runtime's versioned `runtime.status.sync` snapshot/delta/page contract over its existing authenticated native operation transport. Workspace permission filtering and signed cursors stay in the single Go status hub; target/run/generation postflight checks reject stale Desktop responses without exposing the local control bearer, creating another status store, or treating status action hints as mutation authorization.

- Desktop offline runtime lifecycle actions now require a fresh native target generation, unchanged inspected state, explicit confirmation and trusted shell origin before invoking the existing Go-owned launcher command. Missing native CodeMCP executables are classified as prerequisites instead of generic retryable discovery failures; shared RuntimeClient rejects malformed target/run/generation bindings and does not infer setup can supply an unverified binary.

- Go runtime status sync now wakes single-target long-poll clients only for changes to their selected owner, rather than scheduling them for unrelated target updates. Bounded all-target HTTP pagination clones only the authorized current page instead of the entire catalog, while preserving signed run/scope/revision cursors and existing 409 resync behavior. New high-concurrency and 104-request admission tests cover wakeup fanout, overflow/tombstones, authorization, redaction and slot cleanup; latency and memory benchmarks are included.

- CLI, TUI and Telegram now share the Go runtime's canonical component status contract without replacing existing service-control routes. New `cm service status` supports typed target selection and delta/page cursors, while `service restart --wait` and manual `service reconnect tunnel --wait` verify a fresh health transition rather than assuming ACK means ready. TUI shows compact per-target health and operation progress; Telegram exposes only fixed global status through its authenticated, signed navigation and preserves its released `/status` presentation. No additional restart permission or browser-side bearer access is introduced.

- Runtime MCP HTTP listener candidate binding now rejects cancelled reload attempts without disturbing the existing listener. Desktop Go transport stops and drains its internal workers and callbacks if endpoint discovery publication fails, and never advertises a canceled runtime as ready. ChatGPT Web Desktop login preparation now uses its canonical browser lifecycle lock and browser profile retirement checks pending as well as active agent leases atomically, preventing an agent acquire from being cut off by an otherwise idle-looking browser replacement. Native WebView ownership remains with Rust; no new public restart action is exposed.

- Runtime component discovery now distinguishes CodeGraph's authorized workspace index refresh from service restart, exposes Node REPL reset only as a workspace-scoped domain operation, and reports telemetry enablement using its effective environment/config override. Unsupported independent recovery for Telegram Mini App, telemetry recorder and monitor workers is not offered as an executable restart; the existing `cm service` aliases remain unchanged.

- Manual `cm service restart` now preflights Telegram bot credentials and authorization before replacing its polling generation, so an invalid token or failed validation does not tear down a working poller. Notification and approval-explanation workers use bounded shutdown waits with generation fences, preventing overlapping replacements when an earlier worker is stuck. Forced upstream refresh now reports disconnect failures instead of claiming recovery, aborts before mutation on cancellation, and refuses to publish tool schemas from a superseded or disabled upstream configuration. Tunnel polling errors still do not trigger automatic hard restarts.

- Desktop Setup Wizard now uses an accessible, controlled ReUI vertical stepper with explicit skipped, completed, and locked states, while retaining saved setup progress and keyboard navigation. Runtime rebuild/restart, OpenAI Tunnel reconnect, System Center activity, setup execution, and Activity Explorer share a read-only ReUI lifecycle timeline with distinct active, failed, warning, and historical event indicators instead of unrelated hand-built step lists.

- Desktop now keeps Go Runtime connection health separate from OpenAI Tunnel readiness during manual reconnect. System Center reports the tunnel as its own in-progress component without demoting the attached runtime or duplicating its readiness entry. Temporary 500ms/1.5s status checks accelerate reconnect confirmation, with serialized requests, native-session fencing, and the normal 2.5s cadence restored afterward; true native transport and ownership failures remain visible.

- Runtime App lifecycle operations now serialize startup, shutdown, configuration reload and independent service restart under one cancellable transaction lane and per-target mutation fences. Shutdown cancels and drains generation-owned initial discovery/catch-up workers before tearing down resources; failed startup and reload preserve explicit rollback boundaries, prevent stale worker activity, and reject service restarts against a stopped generation without holding broad state locks across I/O.

- Desktop System Center now widens its popover when Developer Mode adds a fifth section, keeping every tab visible without horizontal scrolling; on narrow windows tabs wrap while service details retain independent vertical scrolling.

- Release installers and built-in upgrades require verified Sigstore provenance in addition to SHA-256 integrity. Fresh installs no longer require Go or Cosign on the user's machine: Unix and PowerShell bootstrap scripts authenticate an independently pinned, precompiled Sigstore verifier before executing it to validate the release signature. Missing or invalid verifier hashes, signature bundles or trusted signatures fail closed instead of silently downgrading to checksum-only trust. The release publisher checks the latest exact main-branch push CI run for the tagged commit rather than an unrelated or older successful run.

- ChatGPT Web connector prompts now validate exact multiline structure and code/YAML indentation across native and DOM composer insertion, including a final check immediately before Send. The editor's logical text extraction tolerates its paragraph wrappers without collapsing meaningful whitespace; changes to indentation or blank lines now prevent submission. Final assistant-turn detection requires a recognizable completed-message action belonging to the newest assistant turn rather than any action-bar button. Canonical unbounded `agent_complete(result_markdown)` remains authoritative over later DOM plaintext, with no automatic Copy capture.

- Desktop OpenAI Workspace now prevents stale native ChatGPT WebViews from overlapping the primary session or selected managed agent when switching tabs or reconnecting. Opening a Desktop popover or dialog parks the browsers outside the visible window without closing their sessions, tolerates harmless differences in offscreen placement and transient failures, and restores the selected surfaces when the overlay closes. Unsafe native overlap still blocks the overlay rather than hiding its decision controls.

- Desktop approval and ChatGPT Web status polling now serialize requests within each runtime binding and reject late results after a newer binding or login action. A pending approval that temporarily disappears and returns opens its review dialog again without repeatedly stealing focus, while expired requests, oldest-first tabs, and explicit Approve/Deny-only dismissal remain intact. Failed approval deep-link inspection retries without accepting stale runtime results.

- Desktop OpenAI native managed-agent synchronization now requests authoritative snapshots after runtime reconnect instead of resuming only incremental stream cursors. Missing/truncated snapshots trigger bounded resubscriptions, and the native agent stream excludes unbounded result Markdown. Stalled synchronization changes from a permanent info toast to a diagnostic error with a runtime-bound Retry action, including the specific stream failure category when recovery is exhausted.

- Desktop notifications retain their centered position on ordinary pages and move to the top-right, closer to the titlebar, in the native ChatGPT WebView workspace. The original position and spacing return when leaving that workspace.

- Managed ChatGPT Web child agents now abandon browser turns that finish without an accepted `agent_claim` after a short race-safe grace period, rather than keeping unclaimed tabs until the full claim timeout. The managed-agent watchdog independently expires idle and completion-pending sessions without requiring client polling, and terminal cleanup failures are retained for bounded orphan retries. Native browser tab release revokes logical access before close but reserves failed physical closures for retry, while revoked managed sessions' owned `.cm/tmp` directories are reaped without affecting ordinary or still-active agents.

- Desktop OpenAI Workspace now allows Managed Agents to occupy up to half of the shared session area while preserving the previous one-third default. Panel defaults match persisted layouts, and native WebView placement, visibility acknowledgements, failed-move fallback, and agent geometry reconciliation reduce stale browser rectangles overlapping resized panes.

- Canonical V2 plan writes now enforce bounded-phase ownership and complete dependency-cycle checks before persistence, fence scheduling changes against concurrent execution admission, and preserve exact persisted revisions across legacy context normalization. Failed execution-lease marker creation is cleaned up safely; repeated managed-agent completion with changed title or summary no longer creates a second completion record.

### Added

- Desktop capability coverage now has a deterministic, source-derived review snapshot for every canonical Go operation, plus native launcher and Desktop navigation entry points. CI detects capability, permission, ownership and risk drift; incomplete typed Desktop workflows remain explicit gaps, agent-only operations remain excluded, and Desktop surface activation remains disabled until parity is proven.

- Desktop now includes the complete public ReUI UI component registry as reusable local source, with the ReUI registry configured for future additions. The components share Desktop semantic theme tokens and Canvas surface transparency/blur preferences without replacing customized existing shadcn controls.

- The Go runtime now has an internal run-scoped status hub with revisioned, scope-bound signed cursors, atomic full/delta snapshots, bounded tombstones and change retention, safe long-poll wakeups, and coalesced passive owner reconciliation. This is not yet exposed as a new HTTP endpoint and does not alter current runtime-control or CLI contracts.

- Runtime status infrastructure now projects canonical owner health into sanitized, read-only Go status targets and emits non-sensitive post-commit lifecycle/config/service invalidation hints through the existing activity stream. The existing CLI/control endpoints are unchanged; no additional status HTTP route or management permission is exposed.

- Desktop OpenAI Workspace now provides a searchable Global/Workspace Prompt picker with bounded scroll areas and readable long workspace paths. Selecting a Prompt inserts its Go-rendered text into the existing primary ChatGPT draft without sending a message or requiring a typed slash command; workspace overrides are respected, and stale selections cannot inject after the scope or session changes.

- Desktop Runtime management now offers **Dev rebuild & restart** only when native Developer Mode is enabled and a CodeMCP source directory is verified in the selected managed WSL distribution. Source selection supports bounded automatic discovery (including the stored development runtime source) or a manually configured absolute WSL directory; profile settings persist with Desktop launcher preferences and untrusted WebViews cannot change them. The native launcher rebuilds the embedded frontend and Go CLI, restarts the managed service, and verifies the new run before reporting readiness. A native-owned lifecycle remains available while Go reconnects; concurrent actions are rejected.

- Desktop Header and Titlebar now use one compact **System Center** badge and popover instead of separate runtime, refresh, appearance and development-progress controls. Overview, Services, Activity, Appearance and Developer sections aggregate real runtime, tunnel, readiness and native build state without duplicating service ownership. OpenAI Tunnel reconnect remains a page-specific control on the left; System Center stays on the right with responsive icon-only presentation in Titlebar mode.

- Desktop Header and compact Titlebar now provide an OpenAI Tunnel status control with an explicit manual Reconnect action. A session-fenced lifecycle timeline distinguishes restart request, tunnel-generation replacement, OpenAI polling verification, successful reconnection, rejection, and overdue verification; the UI also displays the most recent successful poll and failure diagnostics. Reconnect uses only the existing `runtime.service.restart` tunnel operation and never restarts the full CodeMCP process or automatically retries on disconnection.

- Independently restartable runtime services now have `cm service list` and `cm service restart <name>` with `--json` support through the authenticated local control endpoint and canonical operation dispatcher. The runtime TUI provides list and targeted restart actions. OpenAI tunnel, Telegram, approval explanations and notification bridges, and individually enabled `upstream:<id>` servers can reconnect without replacing the Go process, MCP listeners, or unrelated sessions. Upstream restarts also refresh only that server's published MCP tool schemas. Core ownership and stores that cannot safely be restarted remain outside this list.

- Claimed managed subagents can provide complete, verbatim final Markdown through optional `agent_complete(result_markdown)`, with **no CodeMCP application-level size limit**. Trusted agent/generation binding, UTF-8 validation, durable publication, idempotency and stale-attempt rejection protect the canonical result; it overrides browser DOM plaintext and remains available to both Desktop Inspect views after native tab release. Existing `summary` stays short metadata, other agents' results retain their previous bounds, and the CLI Markdown-to-plaintext adapter no longer truncates the canonical tool result. Without a valid tool payload, DOM plaintext is the only fallback.

- Managed-agent results now support an optional `result_format` (`markdown` or `plaintext`) alongside the existing bounded `result` string. Legacy results remain plaintext by default; Go preserves the format through idle, follow-up, completion, and terminal snapshots, while human-readable CLI output converts typed Markdown to text using a GFM-aware parser. JSON output retains the original result and format for future Desktop inspection.

- Added an approval-guarded `archive_plan` MCP tool to discontinue an unfinished implementation plan without marking its phases complete. The plan is preserved under the worktree-specific `.cm/plans/archive/` directory, removed from active project instructions, and protected against stale content identities, unsafe paths, and conflicting reuse of the archived name. Dry-run previews require no approval.

- Desktop Command Center replaces the simple `Ctrl/Cmd+K` page picker with searchable pages, actions, native runtime targets, and appearance settings. Category prefixes (`>`, `/`, `@`, `#`), pinned commands, recent history, keyboard navigation, and a command details pane make the controls available without leaving the current page.
- Managed ChatGPT WebViews now intercept `Ctrl/Cmd+K` before the embedded website handles it, preventing its own command/search interface from opening inside primary and agent surfaces.

- Desktop approval prompts now group concurrent requests from agents and sessions in one non-dismissible, oldest-first tab list. Each request can be reviewed and approved or denied independently; resolved and timed-out requests leave the list automatically, while new requests do not interrupt the currently selected tab or repeatedly steal window focus.
- Go runtime now permits up to three approval attempts for the same session and guarded action when a pending request times out (the initial request plus two retries). Agent-facing approval responses explain when and how to request another review; denied requests cannot use timeout retries, and the retry budget resets after an approved action is consumed.
- Desktop Developer options now offers **Export Diagnostics** backed by a reusable, transport-neutral CodeMCP diagnostics collector. The versioned, numeric-only event and incident schema supports multiple independent subsystem sources and cross-source before/after snapshots, with bounded in-memory retention and manual JSON export. WebView2 geometry tracing is its first producer; runtime, IPC and other clients can adopt the same format without moving ownership of native surfaces or recording ChatGPT content, URLs or credentials.

- ChatGPT Web managed-agent Temporary Chat now adjusts the Free Think toggle directly from task effort: simple tasks leave Think off, while analysis and implementation tasks enable it when supported. The driver verifies the live ARIA state, avoids duplicate clicks, preserves follow-up settings, and skips unavailable or disabled controls without suppressing composer safety checks. Temporary Chat onboarding now recognizes only its own education dialog, clicks the exact Continue action at most once, waits for verified dismissal within the readiness timeout, and never dismisses unrelated permission or upgrade dialogs.

- ChatGPT Web managed-agent Temporary Chat now prefers Chat mode, selects the first enabled real model when no explicit model is requested, and applies task-derived paid thinking effort using bounded, ARIA-verified slider keyboard steps. Explicit model selection remains authoritative, follow-ups preserve the current controls, and unavailable or drifting optional UI is skipped without weakening composer, connector, or submission checks. Browser DOM fixtures cover nested and flat picker variants, disabled options, 3/6-level sliders, rerenders, ambiguous controls, and nonresponsive sliders.

- ChatGPT Web managed-agent turns now resolve a deterministic, bounded thinking-effort intent (`low`, `medium`, `high`) from the original task rather than bootstrap or quoted examples. Typed internal overrides take precedence; Free Think and arbitrary discrete slider scales share validated monotone mappings. Existing managed-agent spawn/client schemas and explicit model selection are unchanged; automatic UI adjustment is introduced in subsequent phases.

- Desktop Settings includes a hidden seven-tap Build number unlock for Desktop-only Developer options. The Developer options card appears beneath Desktop → General only after unlocking, persists locally across launches, and can be turned off to hide it again without changing Go runtime configuration. Unlocking shows one confirmation toast, with no tap-count hints.

### Changed

- OpenAI tunnel now confirms a new SDK generation with 2-second initial control-plane polls while preserving the SDK's normal 30-second long-poll timeout after the first successful response. The adjustment is isolated to a credential-guarded, loopback-only HTTP adapter owned by CodeMCP; the upstream SDK is unchanged, and failed initial polls still use SDK-managed retries.

- Desktop Header and Titlebar now reserve the left side for page-specific controls and the right side for global runtime/appearance actions. Page actions (including the OpenAI Tunnel manual reconnect control on OpenAI Workspace) stay together on the left in both layouts; the tunnel control is hidden on unrelated pages. The dedicated page-title card no longer carries the page action toolbar. In compact Titlebar mode, the Tunnel control follows the page-action separator and precedes Select Prompt workspace.

- OpenAI tunnel now uses the embedded SDK's default 30-second long polling interval instead of forced 2-second polling. Runtime status, `cm tunnel status --verbose/--json`, and `cm status --verbose` expose SDK-observed last poll attempt/success, structured polling errors, and OpenAI request IDs for diagnosing 300-second `tunnel_client_not_seen` failures. Poll failures still never trigger an automatic tunnel restart.

- OpenAI tunnel polling failures no longer trigger a backend-managed hard restart, including prolonged failures and `tunnel_client_not_seen` / `tunnel_client_not_connected` errors. Polling health remains visible, SDK reconnection continues, and operators can restart the tunnel manually with `cm service restart tunnel`.

- Desktop now displays activity, agent, approval, Mini App, and local-data timestamps using the viewer's system locale and timezone, including daylight-saving changes. Shared formatting covers calendar dates, clock times, and relative timestamps without changing stored or transmitted timestamps.

- Desktop Agents Result and released OpenAI agent tabs now share one safe `AgentResultInspect` view: only explicitly typed Markdown is rendered as GFM, while legacy and unknown formats remain literal plaintext. Agents keeps Overview, Raw JSON, follow-up drafts, and scrolling while providing inline detail-read errors and Retry. Both entrypoints reject stale or mismatched agent ID, workspace, backend, revision, and attempt generation before displaying results, using the existing runtime-bound `managed-agent.get` request rather than a second result stream.

- Desktop OpenAI Workspace now retains previously observed completed, failed, partial, cancelled, blocked, and expired agent tabs after their native WebViews are released. Selecting a retained tab opens a read-only result inspector with a run-bound Go detail fetch, loading, errors, and retry; closing a tab never cancels the agent. Live WebViews and the primary session remain independent, and tab history resets only when its runtime binding changes or the user dismisses it.

- Desktop responses and message content now use a shared GitHub-flavored Markdown renderer for tables, task lists, nested lists, strikethrough, links, and fenced code in Standard and Canvas modes. The renderer preserves streaming and code-language labels, supports narrow panes and reduced-motion preferences, rejects raw HTML and unsafe URL schemes, and displays remote image descriptions without automatic network requests.

- Desktop Command Center is centered onscreen and honors the Canvas surface transparency and blur preferences. Category prefixes also work when the search field is unfocused, and legacy single-letter page shortcuts have been removed.
- Desktop Titlebar page actions now use true 28px icon buttons instead of visually squeezing text-sized buttons. Neutral actions use ghost styling, while primary actions retain their emphasis; standard Header mode preserves its original button sizes and labels.
- Desktop Appearance now offers a persisted Header/Titlebar layout choice. Titlebar mode preserves the 36px native window bar, moves shared runtime and sidebar controls plus page-specific actions into compact, tooltip-labeled titlebar buttons, and hides both the standalone app header and page title card. The centered `Ctrl+K` page title automatically condenses when space is limited; classic Header mode retains its existing layout.
- Desktop operational status badges now share consistent success, error, warning, information, debug, active, and neutral colors across runtime and ChatGPT connection headers, agents, approvals, activity, setup, workspaces, tools, Canvas, and the Telegram Mini App. The verified ChatGPT connection badge now sits beside its session label, while category and count badges keep their original neutral treatment.
- The clickable Desktop runtime connection indicator now renders the shared compact status badge itself, rather than a recolored button. It retains keyboard access, the Runtime navigation action, and the status tooltip in both header layouts.
- Desktop OpenAI Workspace now limits the managed-agent pane to one-third of the available width, reserving at least two-thirds for the primary ChatGPT session. Previously saved wider layouts are automatically constrained on restore, while pane collapse and smaller user-selected widths remain supported.
- Moved Desktop's `Ctrl+K` navigation trigger into the centered titlebar app title, with a clickable shortcut hint separate from the window drag region; removed the duplicate Jump to control from the page header.
- Desktop approvals, Command Palette, runtime confirmations, and OpenAI Workspace menus now use their original shared React/shadcn components. Native ChatGPT WebView2 panels are parked offscreen only while overlapping UI is shown, keeping browser sessions alive without a duplicate presentation layer.
- Moved Desktop toast notifications to top-center and applied the active Standard/Canvas transparency and blur settings to toast portals and native WebView resize placeholders. Restored the default shadcn Sidebar tooltip for collapsed navigation, including OpenAI Workspace.
- Grouped native Desktop notification preferences under Settings → Desktop → Notifications using a nested General/Notifications tab list, instead of a separate top-level Settings tab. Notification delivery and settings remain unchanged.
- Redesigned Desktop General into one compact preferences card combining startup controls, window actions, and application information. Build number remains the seven-click Developer Mode unlock, now presented as unobtrusive version metadata in the card footer; General and Notifications subtabs use text-only labels.

### Removed

- Removed automated ChatGPT assistant Copy capture, document-start clipboard observer and associated production Go/JS fixture code. Managed-agent result extraction now uses trusted `agent_complete(result_markdown)` as the only Markdown source and literal DOM plaintext as the only fallback; neither branch activates Copy or changes the clipboard. Historical offline clipboard fixture research remains isolated from production.

- Removed the extra Windows native-overlay WebviewWindow, its React renderer, Win32 hit-region/focus compositor, presentation IPC, duplicated toast/tooltip mirrors, and obsolete overlay smoke assets. Browser WebView2 placement and the trusted Desktop shell remain separate.
- **Upgrade guidance:** After upgrading from `v0.3.3` or a supported legacy configuration, the removed Browser Admin listener, HTTP API, bearer token and callback endpoint are no longer available. Current configuration automatically drops `http.admin.*` while retaining MCP HTTP authentication, workspace registrations and `tunnel.admin.*` settings. Use native Desktop, CLI/TUI or Telegram to operate CodeMCP; restart an upstream OAuth login and paste the full callback URL through a protected operator input rather than redirecting to the removed Admin endpoint. Providers must approve the exact redirect URI. See the operations and integrations guides for commands and privacy limitations.

- Retired the canonical `HTTP.Admin` configuration and `http.admin.*` settings, Admin HTTP auth rotation/status, CLI/TUI/Telegram Admin authentication actions, and Admin-specific runtime and project-context fields. Existing v0.3.3 and supported legacy configs are upgraded on load/save and import/export without carrying forward old Admin HTTP settings or credentials. MCP HTTP/auth/OAuth, `tunnel.admin.*` administration, and their secrets remain independent; the retired local Admin token is inert and is cleared by managed config purge.

- Removed the retired Browser Admin React application, HTML/router, REST client, event streams, Browser-only tests/components, Vite target and Playwright projects. Go frontend builds and installation/release inputs now generate only the Telegram Mini App; native Desktop continues to build independently, with shared UI and transport-neutral frontend contracts preserved. Desktop status/setup screens no longer advertise the retired Admin interface.

- Retired the Go Browser Admin HTTP listener, REST API, event streams, embedded Web handler and legacy `/oauth/callback/` endpoint. MCP HTTP health/tools and authentication, private runtime control, native Desktop and Telegram Mini App transports, and secure tunnel administration remain independent. Released `http.admin.*` input is migrated out of current configuration; it no longer binds a port, alters MCP network reloads, or causes an Admin auth warning. Upstream OAuth completion now uses protected operator-owned full callback URLs; legacy `redirect_origin` requests fail with guidance to use `redirect_uri` instead.

### Fixed

- Desktop runtime target switching now ignores out-of-order discovery and activation responses, keeps the previous session non-actionable while a native cutover remains unresolved beyond the 20-second UI advisory, and safely reconciles completed or retried native operations. Runtime health polling no longer combines a newly observed native run with a stale target generation; it waits for a matching full target inventory before restoring session actions.

- Telegram now persists an inbound update cursor scoped to the bot and token only after its handler has returned successfully; failed, cancelled or interrupted handling is retried instead of acknowledged early, and the cursor survives restart without replaying already committed updates. Poller generations cannot overlap while an old handler is still stopping. Setup pairing records the verified identity with a one-shot consumed code and can recover authorization persistence failures after restart without accepting a replayed challenge. Missing or deleted approval explanation cards and completed-process notices are delivered as fresh rich messages; replacement approval message IDs are saved for subsequent updates, while uncertain edit failures no longer silently count as successful delivery.

- Upstream MCP connections now fence overlapping reconnects and configuration changes per server ID, so a delayed connection cannot replace a newer endpoint or authentication binding and a cancelled in-flight Connect cannot resurrect a closed server. Concurrent requests for the same configuration share connection establishment, and cleanup failures after a saved server update or removal explicitly report that configuration was already committed. Stdio upstreams now retain only a bounded stderr tail, use one bounded-frame stdout reader and one process reaper per child, cancel blocked stdin writes and stdout waits, and wait for forced termination without duplicate `Wait` calls or incorrectly treating an intentionally stopped nonzero-exit child as an unreleased process.

- Background-process continuation ownership is now durably registered before a tracked start is acknowledged, including owner generation, workspace, execution, call and late task correlation. On runtime restart, the broker restores registrations and reconciles against running process state and persisted execution outcomes; unverifiable exits are explicitly interrupted rather than reported as success. Terminal materialization write failures are retried with bounded backoff and lifecycle diagnostics without emitting uncommitted deliveries. Source subscription overflow now triggers an atomic terminal snapshot resubscription and registration reconciliation. Duplicate terminal notifications no longer corrupt recent-event FIFO retention, stale registrations are bounded, and failed ownership persistence for an already-started owned process is surfaced with its process ID instead of silently promising automatic delivery. Doctor exposes active retry and overflow indicators.

- Desktop Managed Agents now keeps long session tab lists within their pane and makes offscreen tabs reachable through horizontal scrolling. Agent Result content now uses a consistent ScrollArea, while the Agents inspector reuses its existing scroll container to avoid nested scrolling.

- Upgraded the embedded OpenAI tunnel-client to `v0.0.16`.

- ChatGPT Web managed-agent Temporary Chat navigation now retries the exact ChatGPT URL once when a new native WebView2 remains on `about:blank` **or** its JavaScript evaluation repeatedly fails or stalls after navigation acknowledgement. Every DOM observation has a bounded per-call timeout, leaving budget to retry and verify the authenticated composer. Foreign redirects remain rejected, prompts are never submitted on an unverified page, and the deadline reports whether navigation stayed blank or DOM evaluation failed.
- Desktop Rust backend now passes warning-free `cargo check --all-targets` and strict `cargo clippy --all-targets -- -D warnings`. Native attachment failures publish credential-redacted diagnostics, a successful attachment clears the failure state, and native placement, screenshot chunks and regression fixtures have been updated without loosening runtime/session guards.

- Desktop managed-agent result inspection now retains completed agent records for the lifetime of the connected Go runtime instead of silently expiring them after one hour. Retention remains bounded to the latest 256 terminal agents, and native WebView release does not delete the result. Missing managed agents return a structured `not_found` Desktop protocol error rather than a misleading `Internal: operation failed`; previously pruned tabs show an actionable unavailable-result message without an ineffective Retry.

- Claimed managed `agent_complete(result_markdown)` now treats validated, durably accepted UTF-8 Markdown as the canonical final result and publishes the terminal state immediately without waiting for ChatGPT DOM turn-final detection or browser Copy. Physical WebView cleanup follows asynchronously after a short tool-response safety grace; duplicate identical receipts stay idempotent while conflicting or stale attempts remain rejected. Without canonical Markdown, `completion_pending` still waits for a proven final assistant turn, then publishes terminal before asynchronous browser cleanup. Shutdown waits boundedly for cleanup workers, and result Markdown retains precedence over late browser text.

- Desktop OpenAI's broad agent/surface stream projection now permits only correctly typed scalar metadata, preventing nested JSON in ostensibly allowed fields from carrying unexpected result content. The projection retains numeric `attempt_generation` for precise Agent Inspect execution checks, while canonical Markdown and plaintext result bodies remain available only through the bound detail API.

- ChatGPT Web managed-agent final-response detection still requires completed-turn action controls owned by the newest assistant turn, excluding unrelated controls, but no longer activates Copy. The browser/backend publish DOM plaintext only when the managed agent did not provide canonical Markdown through `agent_complete`.

- ChatGPT Web managed-agent plain-text connector fallback now inserts long, multiline prompts through bounded native browser input when available, closes any mention menu reopened by the literal `@` prefix, and verifies the full prompt before Send. Composer hit-testing samples reachable points in the visible editor instead of treating a tall editor's toolbar-covered midpoint as an obstruction; genuine full-overlay interception still blocks submission.

- Desktop-hosted ChatGPT Web subagents now route the developer connector selected by `integrations.chatgpt_web.connector_name` in three ordered modes: select its exact item in ChatGPT's native `@` plugin list (including names containing spaces), type `@connector_name` followed by Space and verify a structured mention, or submit a verified literal `@connector_name` prompt prefix as an explicitly unverified last resort. Each route appends and verifies its prompt immediately after activation; a selected mention whose prompt cannot be preserved blocks Send instead of falling through to another route. Native `@` input recovery, asynchronous plugin menu loading, bounded menu dismissal, and rich-editor paragraph-aware integrity checks prevent unnecessary plain-text fallback without accepting altered task text. Only structured mentions are reported as activated plugins; plain-text fallback results carry a route warning. Session-scoped WebView2 native keyboard callbacks, keyboard focus recovery and layered model-picker dismissal preserve the same composer safety boundaries.

- Windows Desktop development source sync now updates Vite/TypeScript root configuration and removes obsolete copied source files after the Desktop frontend moved to `src/`. The initial launcher and `-SyncOnly`/`-Watch` paths keep the Windows-local app in sync without deleting dependency caches or restarting the Go runtime.

- Added end-to-end Desktop Settings configuration and first-run Apply regression tests that exercise the native runtime transport with the same immutable session binding; both read and protected write operations retain target, switch generation and run identity. Completed the Desktop and native Rust session regression gates without changing backend schema or session-fence semantics.

- Desktop Configuration now renders accessible loading, missing-target, offline, empty and error states instead of blank content, with an inline Retry action. Canonical setting edits, clears, verification and rotation remain disabled while the session is stale or a write is in progress; secret fields remain masked and shared Settings controls carry accessible labels.

- Desktop Setup now reloads canonical configuration once per active target/run/generation and only retries after an explicit refresh or verified session change. Configuration and inventory responses from obsolete sessions are discarded, staged first-run changes are cleared on target selection, and Setup target switching uses the Desktop shell rather than silently activating another runtime.

- Desktop pages now consume a shared, validated runtime-session identity from the shell (target, switch generation and run ID), with the bound RuntimeClient provided to route descendants. Navigation no longer reconstructs potentially mixed session bindings; connecting, target-switch and incomplete-session states do not authorize operator actions or mount Setup configuration. First-run staged configuration writes capture the activated session before applying changes, preserving the native session guard.

- ChatGPT Web managed-agent turns now treat unavailable optional model and effort capability detection as a bounded, non-blocking preflight while preserving strict verification of explicitly requested models. The Desktop WebView and Chromium paths close recognized model pickers and verify a unique, focused, unobstructed composer before inserting prompts; unsafe popovers, dialogs, or lost focus prevent accidental submission.

- ChatGPT Web managed-agent explicit model selection now recognizes the current model button and nested picker in addition to the legacy control, and validates the selected model before continuing. Added bounded read-only DOM capability detection for model rows, Think, effort sliders, and Temporary Chat onboarding without changing automatic effort or prompt submission behavior.

- Fixed Desktop showing Connected in the header while the Runtime page still reported an unattached target until manual refresh. Desktop now reconciles the native connection identity with its target inventory after startup and reconnects, refreshes stale inventory automatically without creating another runtime session, and reports Connected only when both views agree.

- Desktop OpenAI Workspace now retries restoring an authenticated primary WebView2 when its runtime attachment is lost, and automatically re-reveals a native controller that becomes hidden. If the primary native controller disappears, the Desktop host recreates it using the persisted profile and saved ChatGPT page while preserving route and dialog visibility guards; managed-agent WebViews are not replaced during recovery.

- Fixed Desktop getting stuck reconnecting until the Go backend was restarted: authenticated Desktop sessions are released when both channels disconnect, expired sessions are reclaimed automatically and during handshake admission, and abandoned sockets or unresponsive request handlers no longer occupy transport capacity indefinitely. Desktop bootstrap calls now time out instead of hanging, and session-capacity or stale-runtime handshake rejections return safe structured errors that Desktop can identify and retry. One-channel reattachment still works without restarting the runtime.

- Desktop dialogs and menus now wait for a Tauri UI-thread WebView2 parking acknowledgement before opening over native browser bounds. Offscreen parking no longer calls `show()` unnecessarily, reducing focus-steal risks; rapid route transitions continue to use ordered native placement requests.

- Stabilized the retired Admin HTTP regression check by disabling keep-alive reuse in its temporary MCP HTTP test client before bounded graceful shutdown. The test still verifies that retired API, Admin and OAuth callback endpoints are absent while MCP health, reload and private runtime control remain functional; production listener semantics are unchanged.

- Restored the complete Desktop frontend regression gate after retiring Browser Admin: native confirmation unit tests now exercise the supported shadcn fallback without an attached native overlay host, and the shared JSON viewer contract only checks surviving Desktop consumers. Native overlay and Canvas wallpaper effects update React refs after commit and schedule status changes without render-phase writes, while existing native WebView resize callback semantics are preserved. The Canvas/WebGL factories retain their imperative API without React Fast Refresh false positives.

- Desktop's shared Radix tooltips now display above native ChatGPT WebView2, including navigation labels when the sidebar is collapsed. The trusted shell mirrors only plain-text content and its already-calculated tooltip rectangle into a passive owner-attached native overlay; no event handlers or HTML cross the WebView boundary. Tooltip hover/focus behavior remains owned by Radix, and the original tooltip stays available until the native renderer confirms the matching surface. Switching routes, closing the tooltip or opening a higher-priority approval does not reload ChatGPT or change the toast/approval lifecycle.

- Desktop Sonner notifications in OpenAI Workspace now render as passive native overlay toasts above ChatGPT WebView2 rather than being covered by the browser. Simple text notices, severity, optional actions and dismissals are mirrored from the existing Sonner store into the local compositor; the shell copy remains until the native renderer confirms visibility. Native toast hit regions accept clicks without stealing ChatGPT composer focus on arrival, and an incoming approval dialog correctly takes precedence over an already visible toast.

- Desktop Approval prompts now wait for a verified, visible native React dialog before suppressing the full request review. Failed or stalled overlays automatically return to the trusted shell fallback, and pending requests remain discoverable while the runtime session binding is being restored (decision actions remain fenced). Native WebView2 placement now obeys the active Desktop route, so late visibility updates cannot put ChatGPT over Connections, Approvals, or other pages; authenticated browser sessions remain alive offscreen.

- Desktop primary WebView2 now automatically reconciles its native bounds against the React workspace viewport after runtime synchronization, window resizing, or transient native layout drift. Position and size are applied atomically, corrected only when device-pixel geometry differs, and checked periodically without reloading ChatGPT; parked background agent surfaces remain offscreen.

- Canonical operation input decoding now accepts known snake_case and legacy PascalCase aliases (including nested input structs) without accepting unknown or duplicate/conflicting fields; adds regression coverage for workspace, config, upstream, approvals, and Skill scope contracts while preserving existing callers.

- Audited Desktop operation input/output contracts and added regression fixtures for 30 concrete canonical operation input shapes, JSON key validation, representative output DTOs, and empty request/grant arrays. Empty approval collections now serialize as `[]` rather than `null` for Desktop list consumers.

- Fixed `prompt.list` failing with `InvalidArgument` for Desktop's canonical `workspace_id` payload; added regression coverage for strict Desktop dispatch and rendered `prompt.get`.

- Desktop OpenAI Workspace now automatically removes finished managed-agent tabs after their native WebViews are released or their agents disappear from the runtime snapshot, preserving active sessions and removing the redundant Focus agent footer so both panels align at the bottom.
- Fixed shell OS notifications continuing after disabling `notifications.*.shell`: delivery now rechecks both live and persisted policy before invoking Windows PowerShell (including WSL), macOS `osascript`, or Linux `notify-send`, and does not misreport suppressed sends as delivered. Removed a server-side Shell provider re-registration that bypassed the policy guard, and made the runtime notification-status operation report active provider preferences rather than only persisted settings; Desktop and Telegram delivery remain independent.
- Telegram Assets now receives native-resolution lossless screenshot PNGs rather than the potentially JPEG-compressed or downscaled MCP inline preview (now capped at 10 MiB rather than 4 MiB). Outbound Telegram document uploads use the Bot API's separate 50 MiB boundary while inbound downloads remain limited to 20 MiB.
- Desktop now opens centered and raises its main window to the foreground once at startup, without keeping it always on top or blocking other applications.
- Desktop-managed ChatGPT WebViews now remain in a usable, offscreen native WebView2 viewport when their OpenAI Workspace panel is closed, covered, or not yet mounted. The Rust host retains the same browser controller and authenticated session across route changes, without hiding the controller and potentially throttling ongoing managed-agent work; reopening the panel only repositions the existing native surface. Diagnostic probe surfaces retain real hide/show behavior.
- Desktop Workspace Context now loads large canonical project context responses through reusable, session-bound chunk transfers instead of failing at the 48 KiB protocol frame limit. Transfers verify SHA-256 integrity, spill larger snapshots to restricted temporary files, enforce per-session/resource quotas, and support visible download progress and cancellation without truncating instructions or rules.
- Desktop OpenAI Workspace now synchronizes CodeMCP Light, Dark, and System color preferences to primary and managed-agent native ChatGPT WebViews using per-surface `prefers-color-scheme` emulation. Active, collapsed, and newly created agent surfaces receive theme changes without inheriting primary-only Canvas transparency or wallpaper.
- Desktop primary ChatGPT Canvas appearance now includes a bounded, position-aligned wallpaper mirroring path with stylesheet and image-source fallbacks, session reload restoration, and live transparency adjustments. The wallpaper remains isolated from managed-agent WebViews.
- Fixed primary ChatGPT Canvas wallpaper appearing opaque despite a successful injection: native WebView2 now paints the wallpaper and theme-aware translucent tint together on the ChatGPT main/sidebar surfaces instead of relying on opaque workspace layout layers or cross-WebView transparency. Disabling Canvas also cancels pending wallpaper decoding so stale backgrounds cannot return.
- Fixed remaining opaque ChatGPT composer/input, header actions, and scroll-to-bottom controls during primary Canvas synchronization by applying theme-aware raised-surface transparency to ChatGPT's independent composer and `bg-surface` styles. The bottom conversation scrim and gradient are cleared so the region behind the input matches the conversation wallpaper, while the input and primary Send button retain their own appearance. All overrides are removed when Canvas sync is disabled.
- Desktop runtime, workspace, operator, OpenAI, and setup notices now use deduplicated Sonner toasts instead of transient inline banners. When an approval dialog, inspector, or status surface already displays the same information, redundant toasts are suppressed; recovery actions and distinct operation errors remain available.
- Desktop primary ChatGPT WebView now restores its last safe conversation path across restarts instead of reopening Temporary Chat. Reauthentication preserves an already open primary page, while managed-agent Temporary Chat isolation remains unchanged; logout clears the saved path.
- Fixed Tauri Desktop runtime attachment recovery: reload and Retry now reconnect a selected ready target instead of only refreshing discovery, disconnected active targets can be reselected, and native startup/explicit attach operations are serialized. Reattaching an already-connected identical runtime preserves the existing session, workspace selection, and native surfaces.
- Fixed managed-agent liveness after spawn: unclaimed attempts (including browser-idle children) now retry at the claim deadline; claimed ChatGPT Web children with verified generating/tool activity get bounded protection from false 10-minute tool-response stalls, up to an absolute 30-minute no-response ceiling. Stale provider evidence cannot revive fenced generations or change canonical MCP activity timestamps.
- Decoupled managed-agent retry from stale ChatGPT Web tab and Desktop WebSurface cleanup. Each backend generation owns a separate physical lease while retaining the same public AgentID; slow or failed close operations are handled by bounded orphan cleanup and reaping, with a separate resource ceiling and bounded runtime shutdown instead of blocking replacement work.
- Hardened managed-agent recovery by fencing claimed generations after 10 minutes without completed MCP tool responses, while allowing in-flight calls to finish. Stale sessions lose tool, workspace, checkpoint, and completion authority before another generation can proceed; backend callbacks and runtime shutdown cannot revive fenced attempts.
- Fixed Windows Desktop setup reporting `endpoint_target_mismatch` against a running WSL systemd service: managed environment snapshots now preserve the stable `WSL_DISTRO_NAME` identity across service restarts without persisting session-scoped `WSL_INTEROP` handles, keeping service endpoint discovery and CLI inspection target IDs consistent.
- Kept generated shadcn `components/ui/scroll-area.tsx` free of application-specific changes; moved optional horizontal/bidirectional scrolling into `components/ui/custom/scroll-area.tsx` and updated shared consumers to import that wrapper.
- Corrected local UI component import aliases after moving the generated component library under `components/ui/localmode`; restored bidirectional ScrollArea handling in shared dialogs, JSON viewers, and Telegram Mini App views; and updated browser destructive-action confirmation evidence to remain valid after formatting changes.
- Fixed MCP upstream tool discovery and proxy registration for servers such as ShadCN that publish JSON Schema Draft-07: CodeMCP now validates Draft-07 (HTTP/HTTPS) alongside Draft 2020-12 through an extensible dialect registry, retains the original upstream schemas and dialect semantics, and continues to reject unsupported dialects and external references.
- Split the Desktop setup configuration editor into compact, navigable namespace subpages derived from canonical config keys, avoiding oversized all-in-one Runtime and other scope cards while preserving staged values across pages.
- Fixed Desktop setup's Windows-to-WSL runtime discovery when `cm` is installed in user-local paths absent from WSL's non-login PATH. First-run setup now uses the actual launcher icon, starts its progress at 0%, retains progress across Back navigation, stages all configuration choices without mutating the runtime, applies and verifies them before the terminal 100%-complete screen, and displays target-discovery errors with a retry control. The runtime picker prevents progression for unavailable, incompatible, transitioning, or ownership-conflicted targets while still allowing unconfigured/stopped targets to stage setup, and shows the canonical target diagnostics. Canonical setup inspection now supplies the full user-facing config catalog before runtime startup without revealing managed secrets or exceeding the live Desktop protocol's payload limit. Fixed first-run setup JSON decoding by emitting empty arrays instead of Go nil slices for required setup fields and tolerating optional null arrays in the Tauri read model.
- Fixed TUI Tool Calls timeline canonical-detail loading: only calls within the visible viewport plus one viewport page above and below fetch and render their request/response; calls outside that range retain lightweight loading placeholders. Wheel and keyboard scrolling now move the viewport immediately while coalescing expensive canonical re-rendering after a short idle interval, including stable sticky-header sizing, scroll anchoring, resize/history prefetch, and bounded failed-request retries.
- Fixed `cm up` startup parity with `cm restart`: both wait for configured Telegram and secure-tunnel readiness, stream readiness milestones, and render the same compact server summary, without restarting an already-running managed service.
- Fixed canonical plan authoring so an invalid active plan can repair itself through `create_plan mode=update` using the exact current content hash, while malformed sibling plans, unsafe filesystem state, stale writers, and archived-plan conflicts still fail closed.
- Hardened Desktop runtime transport isolation and launcher-hosted WebSurface cleanup: WSL loopback is available only from WSL runtimes, macOS Unix sockets verify the connecting peer belongs to the current user, and idle/cancelled/shutdown managed-agent WebSurface leases release capacity deterministically.

### Added

- Prepared the Browser Admin retirement without removing the surviving clients: native Desktop and Telegram Mini App now import transport-neutral frontend DTOs instead of Browser Admin HTTP code, with retained Mini App fetch/security regression checks. The cross-process release smoke registers its isolated test workspace through the supported CLI and verifies MCP HTTP health/discovery/tool operations without Admin REST endpoints; full release smoke still runs on native CI.

- Telegram Upstream OAuth now uses owner- and session-bound private-chat protected replies to complete manual authorization without an Admin Web callback; it rejects group and foreign-user attempts, supports bounded concurrent sessions, cancellation, retry and expiry, and removes callback messages when Telegram permits. TUI retains its automatic loopback OAuth login and adds a manual mode with exact registered redirect URI and masked callback entry. CLI manual OAuth now refreshes upstream connection health after credential storage, with clearer guidance for providers and browsers that cannot use dynamic loopback redirects.

- Desktop now displays pending Go approval requests, the global Command Palette, and simple quit/agent/runtime confirmations through an owner-attached native React/shadcn overlay above live ChatGPT WebView2 surfaces. Native actions remain target/run/generation-fenced in the trusted shell; full approval arguments remain in the canonical Approvals page and are never transferred to the isolated overlay. Unsupported or failed native hosts retain the existing dialogs, with a short native startup grace period to avoid hiding authenticated WebViews while overlays prepare.

- Upstream MCP OAuth now supports Go-owned, operator-authorized completion using a full browser callback URL, without requiring the Admin HTTP callback listener. The new `upstream.server.auth.complete` operation validates the registered redirect URI, pending session/upstream, OAuth state and issuer before one-time PKCE token exchange and returns credential status without exposing secrets. Operators can use `cm upstream server auth complete <id>` to start and finish a manual flow in one process with masked/protected callback input; `--redirect-uri` supports provider-approved pre-registered callbacks while the default uses an unserved loopback URI. The existing CLI/TUI automatic loopback OAuth login remains available.

- Desktop primary ChatGPT composer now offers inline slash Prompt prefix autocomplete (`/c`) and expands an exact `/name` on Space to Go-rendered text without sending a chat message or creating a managed agent. The old Prompt dialog is removed; users select global/workspace scope in the header, with built-in directives and Skills taking precedence.

- Desktop Settings now includes launcher-local controls for native OS notifications: a master switch, independent approval/completion/background-job event switches, and optional suppression while Desktop is focused. Disabling Desktop toasts does not affect approval dialogs or the backend's Shell and Telegram notification channels. A Windows-specific NSIS bundle uses the CodeMCP Desktop application identity and icons for installed native notifications; regular Tauri development builds continue to use Windows PowerShell branding.

- ChatGPT Web managed agents now capture the generated conversation title after their initial prompt, wait for title changes to settle, and publish a bounded, generation-scoped `title` in canonical agent snapshots and events. Desktop Agents displays and searches these titles while retaining agent IDs; recovery attempts clear stale titles, and other clients can read the same metadata.
- `cm doctor --cleanup-services` previews verified broken CodeMCP per-user service definitions on Linux (systemd), macOS (launchd), and Windows (Task Scheduler), including historical `chatgpt-mcp-user-*` entries from previous configuration roots. A selected service can be removed using `--service-id <id> --apply`; cleanup verifies ownership and executable/launcher failures, rejects active/current or ambiguous services, rechecks state before deletion, and preserves runtime configuration and healthy services.

- The Desktop primary ChatGPT composer can recognize exact workspace Prompt slash names and open the existing confirmation dialog without submitting them as chat messages. The native bridge exposes only the matched name, preserving normal chat input and managed-agent separation.

- Authorized Telegram users can preview a saved workspace Prompt with `/name ws:ws_id [key=value]`; Telegram's dynamic command fallback remains read-only and respects built-in command precedence and bot identity. The Desktop OpenAI composer uses inline Prompt expansion rather than a separate managed-agent launcher.

- Operators can execute saved single-message workspace or global Prompts through `cm prompt run <name> --workspace <id>`, passing template arguments with `--arg`. The command reuses managed-agent spawn and rejects multi-message transcripts instead of flattening conversation roles; regular agent approvals still apply.

- Telegram managed topics now separate Requests, Completions, Agents, Processes, Workspaces, Network, Integrations, Runtime / System, Activity, and Assets. Approved screenshots are also delivered to authorized users' Assets topics when Telegram topics are active, with protected content, no fallback to General chat, and independent error handling; outbound media supports common image, video, PDF, and ZIP types without expanding inbound document permissions.

- MCP agents can resolve exact `/prompt-name` chat directives against authorized workspace and global Prompts using the read-only `resolve_prompt_invocation` tool. Built-in commands and Skills retain precedence, required template arguments are validated, and executing rendered instructions remains the host agent's responsibility under existing approvals.

- Desktop Appearance now groups general presentation, wallpaper/surface, and Canvas effect/rendering controls into responsive child tabs with a horizontally scrollable tab list. Wallpaper Recents keeps up to eight recently selected preset or device images across Desktop restarts, allows previously imported local images to be reselected without uploading again, and prunes evicted image data.

- Desktop Appearance now has a persisted, default-off `Sync Canvas to ChatGPT` setting. Light/Dark/System theme synchronization always runs for primary and managed agents, independently of this preference. Opting in mirrors the entire Desktop Canvas presentation (wallpaper, translucent surfaces, and lightweight Grid, Ripple, Clouds, Glitch, or VHS companions) to the primary native ChatGPT WebView; turning it off restores the normal ChatGPT background without changing Desktop Canvas, theme, or managed agents. Existing effect-sync preferences migrate to the unified switch; unsupported effects keep wallpaper and glass surfaces.

- Added the workspace-scoped `screenshot` MCP tool with approved screen, monitor, window, and region capture on Windows, macOS, Linux (Wayland/X11), and WSL. Occluded-window capture uses HWND-specific rendering on Windows instead of leaking overlapping desktop pixels, with optional `raise_window` to foreground the target where the OS permits; X11 and macOS also support optional activation. Added managed Chromium and native Windows Tauri WebView2 viewport/full-page/CSS-element capture, including explicitly approved primary WebView capture and protected managed-agent leases; native images are transferred via bounded expiring 16 KiB Desktop callback chunks with session/surface isolation and ambiguity rejection, width/height downscaling for large images, window/monitor discovery on supported hosts, consent-mediated XDG Desktop Portal Screenshot with guarded file-URI handling plus compositor CLI fallbacks, bounded PNG/JPEG output, pre-capture pixel limits, one-shot approval replay protection with exact MCP-session binding, race-safe native WebSurface cache invalidation, opt-in metadata-only live OS acceptance tests, and redaction of image bytes from activity records. Desktop permissions, compositor policies, and platform screenshot utilities still apply.

- Added one read-only MCP tool, `cli_command_resolve`, to inspect the versioned public CodeMCP CLI command catalog, list commands through bounded profile-filtered pagination, search/explain commands using source-backed keyword matching, and validate literal `cm` command text or structured argv without execution. Validation checks known flags, arguments and constraints while rejecting shell operators, unknown syntax, and unsafe partial canonical argv; uncertain runtime conditions remain explicit. English and limited Vietnamese keyword prompts are supported without claiming general language understanding. Results include canonical capability security metadata and scoped settings; narrow reviewed translation of foreign Claude MCP/config commands now returns source-backed partial mappings through canonical CodeMCP validation, without asserting equivalent cross-provider semantics. Credential-bearing argv, header and environment values are redacted from resolver output, with additional untrusted-input and hidden-command security tests.

- Added a platform-aware custom titlebar for the Tauri Desktop window across onboarding and the control center, following the Windows/macOS layout of the Tauri template: Windows-style controls on Windows/Linux and traffic lights on macOS, with native host detection, draggable chrome, double-click maximize/restore, edge and corner resizing, and focus-aware appearance. Only the trusted local Desktop shell receives the necessary window-control permissions.
- Added end-to-end managed-agent recovery validation and a stable operations guide covering completed-response inactivity, bounded checkpoint/tool-fact continuation, generation-scoped claims, orphan cleanup, and restart compatibility. Automatic tool facts now include conservatively allowlisted changed-file, process, and validation metadata instead of raw tool arguments or outputs.

- Added a launcher-local Standard/Canvas appearance switch for CodeMCP Desktop, with 15 selectable Canvas UI effects in matching WebGL/WebGPU variants, capability probing, GPU failure fallback and manual retry, reduced-motion/visibility-aware animation pausing, and local preference persistence. Integrated Localmode status, event-log, approval, agent-result, and structured-output components into the corresponding operator screens without changing Go-owned actions or native ChatGPT WebView bounds.
- Added automatic managed-child retry continuation after inactivity fencing. Replacement generations use fresh ChatGPT Web tabs and one-time claims under the same public AgentID, with bounded checkpoint/tool facts, current-state verification instructions, capped retry backoff, and deterministic failure on exhaustion. Existing workspace mutations are preserved without rollback.
- Added trusted managed-child MCP response activity accounting and a bounded `agent_checkpoint` tool, with generation-fenced progress snapshots and a compact allowlisted continuation journal for bounded recovery. Tool request starts do not refresh activity timestamps.

- Added generation-aware managed-agent claim and session authority with private recovery policy defaults, bounded attempt generations, stale-session fencing/tombstones, and additive operator-visible recovery metadata. Existing AgentID, completion, and turn semantics remain unchanged.
- Added the native Desktop lifecycle: a system tray with canonical active-target, running-target, agent, and approval summaries; close-to-tray with a safe fallback where the OS tray is unavailable; explicit launcher-only Quit and separate Go-owned Stop Runtime; reversible launch-at-sign-in; bounded Go-driven native notifications; and validated, target-bound deep links for approvals, agents, workspaces, activity, and setup. Stale runtime notifications are rejected, and development builds avoid replacing an installed Desktop URI handler.
- Added the Canvas UI React effects registry to Desktop with 35 effects in standard and WebGPU variants, including compatible WebGPU texture creation and asynchronous pixel readback for Floyd dithering.

- Added Desktop operator workflows driven by canonical Go capabilities: runtime lifecycle and update checks, paged journal/live activity with stream-gap recovery, managed-agent list/detail/send/cancel, reviewer approval/grant decisions, and scoped operations for workspaces, connections, integrations, tunnels, providers, configuration, tools, executions, and completions. Native stream projections remain redacted and bounded, shared Desktop reads/mutations are fenced to the selected target/run/generation, and the Desktop shell provides explicit setup, protocol, replacement, authentication and host-degradation recovery.
- Restructured the frontend source into feature-owned pages and grouped reusable components, retaining shadcn registry primitives, desktop/mini-app entrypoints, and route behavior; documented the ownership conventions under `desktop/src/README.md`.
- Added `desktop/scripts/windows-dev.ps1` to synchronize WSL checkout sources into a Windows-local dev directory and launch the real Tauri/WebView2 app with Windows pnpm/Cargo, avoiding Rust incremental-file locking on WSL UNC paths. The launcher detects its WSL development checkout, uses `go run .` from the matching Go source for runtime discovery and Desktop adapter operations, and does not overwrite or build an installed release CLI.
- Added the Desktop OpenAI Workspace with runtime-owned native ChatGPT and managed-agent WebSurfaces, automatic resizable primary/fanout composition, live child tabs and terminal retention, local layout/collapse preferences, explicit Go-owned agent cancellation, and non-cancelling tab hide. The Rust bridge now projects bounded canonical agent/surface streams, recovers from stream gaps, fences target/reconnect state, and restricts child visibility to surfaces created in the current native host session without exposing agent results or login storage.
- Added agent-owned project-local temporary directories under the workspace state tree, with explicit create/release tools plus automatic cleanup on agent completion, runtime shutdown/startup recovery, and workspace-state merge.
- Added the Tauri v2 Desktop native shell foundation with shadcn-first React chrome, least-privilege capabilities, explicit Rust native-host boundaries, launcher-private Vite wiring, Windows WebView2 child surfaces, shared persistent browser-profile/session storage without cookie export, and deterministic native acceptance for multi-WebView bounds, resize, native visibility/focus, keyboard/IME/clipboard, shared session/persistent cookies, restart persistence, navigation/evaluation, and React-shell coexistence while preserving Rust-free Go build/test/release workflows.
- Added the secure Rust Desktop runtime protocol client with bounded framed transport, single-use bootstrap/session handshakes, in-memory redacted credentials, isolated control and stream channels, request/callback/subscription flow control, heartbeat timeouts, bounded reconnect backoff with runtime-replacement recovery, typed safe connection-state projection to React, and shared Go/Rust wire conformance fixtures.
- Added Desktop launcher runtime-target discovery and switching across native Windows, native Unix, and WSL environments, with launcher-local target selection, authenticated short-lived bootstrap rendezvous, canonical runtime start/retry handling, destination-first control/stream validation, subscription rebinding, workspace-scope reset, safe credential-free React target models, and target-independent OpenAI profile identity while leaving the previous Go runtime running after a switch.
- Added a shared frontend RuntimeClient boundary with Browser Admin HTTP and Desktop Tauri adapters, canonical operation-ID dispatch through the active Desktop runtime, shared runtime read models, and cross-adapter contract coverage while keeping the Telegram Mini App transport independent.
- Added resumable Desktop first-run setup and a reusable Settings setup dashboard backed by canonical Go setup inventory, with native/WSL target selection, required-step gating, neutral recommended/optional skips, existing-install reuse, versioned launcher-local onboarding state, final health verification, and no persisted setup/session secrets.
- Expanded Desktop first-run setup to review the complete user-facing canonical config catalog by runtime/access/shell/integrations/tunnel scope, reuse canonical FieldSpec form metadata, include resource-scoped selector templates in coverage, and fail closed in tests/runtime when a future config section has no matching wizard scope.
- Added the production Desktop control-center shell with independent Desktop routing, collapsible responsive shadcn navigation, command palette, persistent presentation-only layout state, active runtime-target controls, explicit runtime connection states, and a Home dashboard prioritizing attention, runtime health, workspace availability, and connection readiness while keeping Admin routing and later native-surface/operator workflows separate.
- Added the production Desktop WebSurface host with runtime-scoped WebView2 callbacks, active-runtime-only native bounds/visibility/focus controls, persistent launcher-local OpenAI profile identity and authentication readiness, bounded surface/evaluation limits, HTTPS-only controlled navigation with popup/download blocking, deterministic session-loss cleanup, dynamic host capability advertisement, and explicit Unix capability fallback that preserves Go Chromium/CDP.
- Added `workspace clean` with `workspace clear` alias to atomically unregister every workspace whose registered root currently fails filesystem `stat`, while preserving project files, local `.cm` state, valid roots, and workspaces that are unavailable only because of identity or local-state validation errors.
- Added default-on `attribution.commit` and `attribution.pull_request` settings. Commits created through CodeMCP append a deduplicated `Co-authored-by: CodeMCP <verified-email>` trailer when commit attribution is enabled and the build contains the verified attribution email. Official releases inject that email at build time, while source and developer builds remain attribution-free by default.
- Added the versioned Desktop runtime protocol contract with bounded control/stream envelopes, opaque runtime/session/target/surface identities, redacted bootstrap/session credentials, structured errors, and launcher host capability advertisement.
- Added ephemeral authenticated Desktop runtime sessions with single-use bootstrap tickets, runtime/run/target-bound session credentials, independent control and stream attachment, bounded request cancellation/timeouts, stale-runtime invalidation, heartbeat cleanup, and an in-memory Go reference client for bidirectional protocol verification.
- Added Desktop local transports: current-user Unix sockets, current-user Windows Named Pipes, and WSL loopback TCP, all using the same authenticated framed protocol with independent control/stream connections and credential-free endpoint discovery.
- Added canonical Desktop operation projection over the authenticated control channel, with capability-ID dispatch through the application dispatcher, strict typed JSON input, paged operation presentation/readiness inventory, destructive confirmation enforcement, cancellable requests, stable structured errors, and Desktop operation telemetry.
- Added sequence-aware Desktop runtime streaming for events, activity, approvals, executions, completions, and tool calls with atomic snapshot/live handoff, canonical source cursors, bounded batching and subscription limits, server heartbeats, explicit overflow/projection/resync gaps, disconnect cleanup, presentation-neutral public payloads, and stream isolation from control RPC. Added journal-backed paginated `logs.query` with bounded structured results, opaque filter-bound cursors, current-run defaults, rotation-safe paging, and explicit stale-cursor semantics.
- Added structured Desktop runtime target discovery and switching for native Windows, native Unix, and WSL runtimes, with stable location-based target identities, install/running/version/protocol/readiness state, managed-owner conflict reporting, canonical up/down/restart dispatch, safe attach/switch preparation, and bounded WSL distribution probing that never parses human CLI output.
- Added managed-agent lifecycle streaming to Desktop from canonical AgentManager revisions, including atomic snapshot/live handoff, bounded replay and overflow/resync behavior, plus engine-neutral logical surface associations for managed agents and launcher-primary surfaces without exposing browser tab or CDP identities.
- Added a Desktop WebSurface host bridge with authenticated session-scoped callback RPC, neutral logical surface leases, bounded remote navigation/evaluation, deterministic cancellation and launcher-loss cleanup, surface-capacity/session-isolation enforcement, and compatibility with the existing ChatGPT Web driver while preserving the native Chromium/CDP path.
- Added Desktop-hosted ChatGPT profile integration with opaque launcher profile readiness, launcher-primary and managed-agent surface sharing, Go-owned authentication and agent logic, manual login preparation/verification callbacks, Desktop-first provider selection with Chromium fallback, forced profile logout cleanup, and profile reuse across Windows/WSL runtime-target switches without transferring browser credentials or storage.
- Added launcher-backed native Desktop notifications under the canonical notification coordinator, with advertised host capability, authenticated `notification.show` callbacks, safe resource deep-links, canonical approval-operation actions, a Desktop-only delivery channel independent of shell OS notifications, and distinct unavailable/disconnected/delivery-failure diagnostics while preserving Go-owned notification suppression policy.
- Added a resumable Desktop setup workflow with stable required/recommended/optional setup steps, target-aware inspect/execute/verify operations, canonical install/init/runtime/integration delegation, existing-install reuse, bounded progress and retry diagnostics, optional-unconfigured state, and Windows/WSL/native-Unix target projection without persisting launcher skip state or exposing generated secrets.

### Changed

- Desktop OpenAI Workspace now collapses the managed-agent panel when its resize divider is dragged to the right edge, keeps the divider available for dragging back to expand, and preserves the last expanded split. The existing Collapse/Expand menu actions remain synchronized with the draggable panel without interrupting running agents.
- Renamed notification provider settings from `*.desktop_enabled` to `*.shell` and from `*.telegram_enabled` to `*.telegram` across approval, completion, and background jobs. Existing configuration is migrated automatically without losing explicit disabled preferences; shell and Desktop-launcher notification providers use independent delivery identities and policies without cross-client suppression. The shell client uses Linux notify-send, macOS osascript, or Windows PowerShell (including WSL host interop) for OS notifications. Disabling shell delivery leaves the Desktop client unchanged. CLI commands and notification diagnostics reflect the shell provider.
- Redesigned the Tauri Desktop operator experience around the installed shadcn Radix Nova component system: compact navigation and connection status, searchable workspace and operation tables, responsive Home metrics, filtered agent and approval queues, denser runtime/log views, a scoped setup checklist and numbered first-run wizard, and clearer native ChatGPT/fanout framing. Existing Go-owned operations, native WebView bounds, destructive confirmations, and runtime session isolation remain unchanged.
- Changed persisted plan lifecycle so completed plans are archived per Git worktree instead of remaining in active discovery, `project_context` defaults to active plans with explicit completed-history lookup, canonical plan files carry validated human-readable metadata, and final `create_plan` updates return the archived canonical path while preserving worktree-scoped execution isolation.
- Moved the shared React frontend package from `frontend/` to `desktop/` and split Vite into explicit Desktop, Browser Admin, and Telegram Mini App targets. The default frontend build now produces launcher-private Desktop assets, while Go build/test/run/release workflows invoke an embedded-only Admin + Mini App build and continue to require no Rust/Tauri toolchain.
- Added Desktop to the canonical product-surface inventory as an inactive planned surface until its production adapter is available, preserving strict reachability guarantees for the existing live surfaces.

### Removed

- Removed managed-agent reasoning-effort overrides from the public agent contract, CLI/TUI controls, tool schemas, observability, and ChatGPT Web browser automation; ChatGPT Web now leaves reasoning mode entirely to the account/UI default while retaining explicit model selection.

### Security

- MCP HTTP OAuth authorization now ties each browser consent to the exact validated client, redirect, state, scope and PKCE challenge shown on the approval page. Allow/Deny accepts only a one-time browser-session-bound decision, rejects altered form fields and foreign origins/hosts, limits pending consents and request sizes, and displays the actual redirect destination. RFC 7636 PKCE verifier/challenge syntax and browser response protections are enforced while preserving valid S256 exchanges and registered-client redirects.
- Protected outbound HTTP requests (including upstream MCP, OAuth metadata/token flows and managed skill review) now validate both the initial URL and redirects, recheck resolved IP addresses at socket-creation time, and connect to that exact checked address instead of resolving again. Implicit environment proxies cannot bypass destination checks through CONNECT. Explicitly configured private MCP/OAuth origins still work; an advertised OAuth issuer cannot inherit the configured server's private-network trust. OAuth's default client now uses this hardened transport while injected test clients retain their explicit fixtures.
- Workspace file-writing tools now stage one-file replacements inside their rooted destination directory, sync complete file contents before an atomic rename, and sync the parent directory on supported Unix filesystems. Failed staging preserves the previous file without truncation, existing regular-file permission bits are retained, and writes reject symlink, read-only, nonregular, or privileged-mode targets rather than silently replacing them. Single-file write/edit/patch flows retain their rewind checkpoint contract; multi-file transactional updates remain separately scoped.
- Multi-file `apply_patch` now preflights all targets and hunks, rejects duplicate or overlapping paths, stages replacements before changing original files, and attempts reverse-order inode-preserving rollback on a commit error while retaining rewind checkpoints. `copy_file` and cross-root `move_file` stage and sync the destination without truncating an existing file, preserving or restoring destination contents if the copy or source deletion fails. Rollback is best effort when external writers interfere; atomic visibility across multiple paths/roots and power-loss recovery are not guaranteed.
- Managed Git tools now remove inherited `GIT_*` repository/index/config overrides, disable implicit hooks and filesystem-monitor executables, and use noninteractive Git while preserving ordinary author configuration. Recursive add/restore and `stage_all` validate actual repository paths against workspace authorization, restrict subdirectory operations, and refuse external Git metadata. Staging uses a separate index with lock-based publication; failed commits restore the original index only when its exact state remains unchanged, otherwise report the conflict and preserve the current index. The tools refuse configured executable Git filters during managed file mutations, and repository-wide switch, stash, pull, and reset require repository-root selection. Restore no longer silently falls back to a second checkout attempt. Linked worktrees whose Git metadata is outside allowed roots require explicit directory authorization.
- Workspace memory updates now hold a shared filesystem lock across each read-modify-atomic-save operation, so concurrent agents, goroutines and CodeMCP processes cannot silently overwrite unrelated notes. Memory reads and writes fail closed when a managed workspace is missing, unavailable or has an invalid local identity, instead of falling back to a legacy global path; only explicitly unmanaged legacy stores retain that location. Memory search indexing rebuilds from one consistent file snapshot. The on-disk memory format and explicit released-state migration remain unchanged.
- Desktop native WebSurface hosting now tracks Creating, Ready, and Closing generations and serializes native controller operations per surface. Delayed native creation cannot resurrect a released runtime, navigation and evaluation reject a stale surface after teardown, and interrupted close remains retryable without admitting a replacement over its controller. Closed surface IDs cannot be reused within the same runtime because callback requests do not carry a generation token. Native input, Prompt/Canvas evaluation, focus, geometry and visibility observe the same lifecycle gate; a profile logout still permits a subsequent login while terminal window shutdown closes the host.
- Desktop reconnects now preserve native WebSurfaces when the inspected runtime incarnation has not changed. A verified target/run change retires only the previous incarnation during atomic cutover; old Desktop client callbacks are irrevocably revoked before replacement callbacks become active, and connection snapshot publication is serialized so delayed observers cannot overwrite the new binding. A failed native controller close now quarantines the runtime and aborts cutover until a later successful teardown; previously retired runtime IDs can be activated after successful target inspection and cleanup. Profile logout blocks new WebSurface, screenshot, URL snapshot and route operations until native browsing-data cleanup succeeds, and persists the not-ready state before touching native profile data. A failed cleanup remains quarantined for explicit retry, while native callback workers are bounded per Desktop host even if the calling request is cancelled.
- Managed-agent cancellation, expiry, terminal completion, failed backend startup and runtime shutdown now use a bounded physical-cleanup executor instead of waiting synchronously for provider Cancel/Close calls. At most eight backend cleanup operations execute concurrently, and new agent creation is refused when physical handles awaiting disposal reach the safety budget. Backend cancellation and close each receive separate timeouts, while providers that ignore context remain isolated in their occupied worker slots; shutdown reports outstanding cleanup rather than hanging or falsely reporting success. A late Spawn failure cannot overwrite a winning cancelled or expired terminal state, and cleanup errors retain the original canonical agent result. The existing 256-record terminal retention and NotFound eviction behavior remain unchanged.

## [0.3.3] - 2026-10-05

### Added

- Added managed ChatGPT Web agents with workspace claims, browser-backed temporary-chat execution, shared browser tabs, browser authentication, and fanout strategy control.
- Added dynamic tool capability discovery and effective capability projection.
- Added GitHub-backed skill discovery, installation, security review, management CLI, and direct-root skill discovery.

### Changed

- Made `CHANGELOG.md` the canonical source for GitHub Release descriptions; the release workflow now extracts the matching SemVer section and passes it to GoReleaser as explicit release notes instead of publishing generated commit-log summaries.
- Replaced the standalone approval tool with inline guarded retries carrying exact approval metadata.
- Redesigned Admin and Telegram operator surfaces.
- Unified CLI presentation ownership and lifecycle progress.

### Fixed

- Hardened managed restart readiness, runtime persistence, cleanup, startup error handling, and CodeGraph catch-up.
- Hardened managed Chrome lifecycle and WSL browser-host cleanup.
- Restored native release smoke coverage after `cm install` began fully initializing config and managed runtime by tearing down the isolated install lifecycle before exercising standalone `init` and `serve`.
- Isolated the native Windows Inno Setup smoke PATH scenarios and restored the exact pre-smoke HKCU PATH value/type between cases so delegated-install failure checks no longer inherit mutations from earlier successful installs.
- Kept extracted GitHub release notes in the runner temporary directory so GoReleaser can consume the canonical changelog section without treating the release checkout as a dirty Git tree.

### Security

- Reconciled gosec enforcement at browser-launch, managed-skill file access, development-cache path handling, and skill hashing conversion boundaries with explicit local invariants, leaving the CI security baseline with no new unsuppressed findings.

## [0.3.2] - 2026-10-03

### Added

- Ensure install integration assets.
- Add install integration opt out.
- Bind plan implementation phases.
- Guard agent completion with plan progress.
- Add telegram expandable content blocks.
- Add skill and rule slash activation.

### Changed

- Refine install progress output.
- Define install supplement bootstrap options.
- Group install supplement progress.
- Enforce canonical plan progress transitions.
- Update session key handling for plan execution and project context.
- Group long telegram content.
- Replace resolved telegram approvals.
- Define inno setup release contract.
- Replace nsis setup with inno.
- Stage inno setup in release workflow.
- Define slash workflow directives.
- Unify skill activation resolution.

### Fixed

- Enhance systemd ownership verification with alias support.
- Release completed plan bindings.
- Wait for completion hooks to exit on stop.
- Share canonical windows release inputs.

## [0.3.1] - 2026-10-03

### Fixed

- Migrate released production state safely.
- Harden migration file hashing.
- Fall back to fresh install on migration failure.
- Remove release binary packing.
- Preserve release binary during extraction.

## [0.3.0] - 2026-10-02

### Added

- Establish workspace local cm state.
- Harden workspace runtime ownership.
- Finalize workspace state lifecycle.
- Protect workspace local cm from git.
- Migrate workspace state into local cm.
- Migrate feature settings to integrations.
- Add rtk integration lifecycle.
- Add codegraph integration runtime.
- Add codegraph workspace lifecycle.
- Expose native codegraph exploration.
- Migrate upstream persisted state.
- Add cli terminal presentation capabilities.
- Add unified cli presenter.
- Add cli rail progress presentation.
- Add init and uninit commands to Makefile.
- Unify cli help presentation.
- Add universal config operations.
- Migrate released credentials to codemcp.
- Publish canonical approval lifecycle.
- Coordinate approval notifications.
- Broadcast approvals across interfaces.
- Add agent completion domain.
- Expose agent complete signal.
- Add agent completion hooks.
- Sync codegraph on agent completion.
- Notify accepted agent completion.
- Expose completion history across interfaces.
- Expose safe mcp config reads.
- Bind mcp config batches to local approval.
- Apply approved mcp config batches.
- Add openai mcp profile.
- Align openai mcp authentication.
- Publish background terminal lifecycle.
- Add background delivery broker.
- Dedupe background completion delivery.
- Add background continuation adapters.
- Expose truthful background capabilities.
- Expose background lifecycle diagnostics.
- Add mcp resource registry.
- Resolve duplicate workspace identities.
- Merge duplicate workspace local state safely.
- Add native instruction authoring.
- Expose native instruction authoring tools.
- Expose codemcp resources.
- Add mcp resource subscriptions.
- Add native prompt store.
- Expose mcp prompts.
- Expose compatible mcp skills.
- Add typesafe integration settings.
- Add semantic judgment primitives.
- Add bounded semantic runtime.
- Semantically rank project context.
- Semantically rerank memory search.
- Advise canonical approvals with semantic risk.
- Add product telemetry state model.
- Add bounded product telemetry transport.
- Add product telemetry administration.
- Instrument canonical product usage.
- Instrument safe telemetry lifecycle events.
- Add secure telegram runtime.
- Add telegram guided setup.
- Restore typesafe systemone capabilities.
- Implement structured configuration output and enhance presentation rendering.
- Archive retained checkpoint history.
- Improve checkpoint history management and enhance configuration output.
- Separate checkpoint clear and purge.
- Restore single tunnel connectivity behavior.
- Add aggregate diagnostic model.
- Add codemcp doctor command.
- Restore cli capability reachability.
- Restore admin api capability parity.
- Restore browser admin parity.
- Restore tui read capability parity.
- Restore tui action capability parity.
- Add vite-plugin-singlefile for improved build output.
- Add lazy tui log timelines.
- Restore telegram button ui parity.
- Add rich telegram interaction primitives.
- Add telegram private topic routing.
- Add telegram workspace approvals.
- Add telegram network administration.
- Add telegram settings integrations.
- Add telegram system administration.
- Add telegram logs mini app ingress.
- Embed telegram logs frontend.
- Add telegram logs mini app.
- Make telegram mini app more native.
- Add telegram completion experience.
- Add universal cm command aliases.
- Unify cli alias help completion.
- Align cross interface information depth.
- Detect released chatgpt mcp state.
- Stage codemcp state migration.
- Activate migrated codemcp state.
- Finalize codemcp install cutover.
- Define canonical llm provider domain.
- Persist llm provider registry.
- Add llm protocol adapters.
- Add openrouter llm provider.
- Add ollama local and cloud provider.
- Manage custom llm providers.
- Expose canonical llm operations.
- Explain approval requests with llm.
- Add llm cli administration.
- Add browser llm administration.
- Add rich llm model catalog queries.
- Add tui llm administration.
- Add telegram llm administration.
- Close browser admin semantic parity.
- Close telegram semantic parity.
- Implement model browser initialization and resize safety tests.
- Close tui semantic parity.
- Close cli semantic parity.
- Add ollama auto model access checks.
- Refine interface presentation and logs.
- Enhance command progress handling and improve nested field presentation.
- Add structured mutation input flows.
- Unify operator observability surfaces.
- Define canonical plan document.
- Persist workspace plans.
- Add canonical plan authoring.
- Expose create plan tool.
- Add agent plan mode directive.
- Surface workspace plan context.
- Delegate linux package managed upgrades.

### Changed

- Establish codemcp repository identity.
- Make cm the only executable.
- Canonicalize cm machine namespaces.
- Rebrand codemcp release artifacts.
- Establish codemcp domain layout.
- Rename web source to frontend.
- Add thin developer makefile.
- Define canonical operation identities.
- Centralize codemcp application operations.
- Make codemcp interfaces canonical adapters.
- Make codemcp config json only.
- Standardize codemcp state formats.
- Replace config bundles with json envelopes.
- Localize workspace owned state.
- Unify workspace context composition.
- Establish first party integrations.
- Centralize rtk command integration.
- Integrate codegraph with project context.
- Remove features and builtins ownership.
- Canonicalize upstream domain terminology.
- Centralize upstream administration.
- Harden upstream tool proxying.
- Centralize cli output modes.
- Render status through cli presenter.
- Migrate cli config auth request presentation.
- Adopt rail first cli read presentation.
- Normalize cli rail palette.
- Migrate cli resource presentation.
- Migrate cli lifecycle presentation.
- Unify codemcp setting operations.
- Map scoped settings to canonical operations.
- Separate configured and derived settings.
- Centralize transactional setting mutations.
- Unify approval review operations.
- Centralize cli command presentation lifecycle.
- Unify cli phase loading animation.
- Render actionable cli failures in workflow.
- Migrate cli commands to shared presentation lifecycle.
- Make mcp request handling stateless.
- Establish mcp core profiles.
- Apply dynamic setting batches atomically.
- Move secure mcp tunnel under openai profile.
- Define background no poll contract.
- Derive tasks from process lifecycle.
- Centralize mcp non tool features.
- Simplify managed service result layout.
- Normalize cli output hierarchy.
- Project native skills into mcp.
- Inject product telemetry endpoint.
- Map telegram to canonical operations.
- Update Makefile to streamline command definitions and improve help output.
- Enhance Makefile for improved command handling and help output.
- Remove admin mutation ownership.
- Adopt telegram bot api transport.
- Rename telegram frontend to mini app.
- Enhance logs page execution clear handling and help view integration.
- Navigate mini app details as child pages.
- Secure cli alias canonicalization.
- Normalize cross interface operation semantics.
- Unify interface realtime feeds.
- Retire released executable identities.
- Verify codemcp release cutover.
- Isolate legacy migration compatibility.
- Enforce strict four interface parity.
- Remove openrouter provider and telegram user picker.
- Unify local http configuration.
- Normalize interface ux semantics.
- Replace bounded text functions with notification text functions for improved content handling.
- Converge interface realtime lifecycle.
- Standardize presentation blocks and improve semantic clarity.
- Decouple explanations from approval.
- Decouple release version from artifact names.
- Publish stable codemcp archive names.
- Add native linux release packages.
- Add windows setup bootstrap.
- Sign and publish native release artifacts.
- Enable core capabilities by default.
- Make default-on capabilities prerequisite aware.
- Remove global instruction settings.
- Consolidate repository automation.
- Harden runtime and refresh project docs.

### Fixed

- Make installer cosign verification optional.
- Keep cli mutation output in one rail.
- Normalize cli progress completion spacing.
- Restore cobra default help rendering.
- Restore make action target contract.
- Align mcp discovery and version authority.
- Reconcile workspace registry with local identity.
- Expose telegram token setting.
- Expose telegram guided setup command.
- Animate telegram pairing progress.
- Render telegram pairing ready as section.
- Restore codemcp source run classification.
- Enforce source run control plane parity.
- Restore integration executable resolution.
- Update CodeGraph integration state in tests and default configuration.
- Restore integration lifecycle reachability.
- Wire typesafe systemone runtime capabilities.
- Restore windows shell resolution order.
- Reconcile single tunnel lifecycle.
- Close cli capability lifecycle gaps.
- Reconcile codegraph project scope.
- Stabilize tui browser mouse identity.
- Separate tui log retention semantics.
- Clean frontend build and runtime regressions.
- Make telegram approval notifications interactive.
- Update telegram approval notifications in place.
- Add inline copy affordances to telegram rich messages.
- Compact telegram approval actions.
- Reconcile telegram tunnel runtime audits.
- Align integration executable ownership.
- Render all telegram integration actions.
- Render and redesign telegram mini app.
- Serve telegram mini app assets directly.
- Serve telegram mini app from tunnel root.
- Make telegram mini app details scrollable.
- Refine telegram mini app tool details.
- Rebuild go-run runtime before restart.
- Paginate telegram tool inventory.
- Restore observability request response details.
- Improve tui log timeline rendering.
- Make ollama cloud the default llm mode.
- Harden telegram topic lifecycle.
- Make root command help-only.
- Resolve 7-Zip for release payload verification.
- Pack release binaries before Windows setup.
- Update EditMessageTextParams to include text and parse_mode in bot API.
- Skip unsupported Windows arm64 UPX packing.
- Align release platform support.

### Security

- Store encrypted secrets in json envelopes.
- Canonicalize codemcp secret storage.
- Centralize codemcp secret inventory.
- Add llm settings and secret lifecycle.
- Unify protected managed secret input.
- Read telemetry endpoint from release secret.
- Validate release telemetry secret contract.

## [0.2.24] - 2026-09-15

### Added

- Standardize editor submit keys.

### Fixed

- Hand off package manager updates.
- Ignore mouse release replays.

## [0.2.23] - 2026-09-15

### Added

- Support grep file paths.

### Fixed

- Accept tunnel integer arguments.
- Bound filesystem and command outputs.
- Align contracts and annotations.
- Allow normal pushes without approval.

### Security

- Publish master key atomically.
- Require approval for workspace and git mutations.

## [0.2.22] - 2026-09-14

### Fixed

- Compact tool call body rendering.
- Resume log follow after navigation.

## [0.2.21] - 2026-09-14

### Added

- Unify log views and tool call streaming.
- Add tab and navbar dividers.

### Fixed

- Align browser mouse hitboxes.

## [0.2.20] - 2026-09-13

### Fixed

- Bound feed replay by event count.

## [0.2.19] - 2026-09-13

### Added

- Compact ids and refresh idle tunnels.

### Fixed

- Remove redundant child page titles.

## [0.2.18] - 2026-09-13

### Added

- Support package manager upgrades.
- Improve command execution logs.
- Refine routed navigation and execution settings.

### Fixed

- Use full log viewport height.
- Restrict package manager commands.

## [0.2.17] - 2026-09-13

### Added

- Improve operation progress and update flow.

## [0.2.16] - 2026-09-13

### Fixed

- Normalize execution output newlines.

## [0.2.15] - 2026-09-12

### Fixed

- Gracefully restart managed runtime.
- Harden local state integrity.
- Harden background process lifecycle.
- Recover runtime stream gaps.
- Make delete fallback portable.
- Bound workspace file memory use.
- Bound stdio message size.
- Bound transient session state.
- Add rooted path operations.
- Anchor filesystem mutations to workspace roots.
- Anchor recursive filesystem reads.
- Snapshot workspace state through rooted handles.
- Verify rooted access anchors.
- Anchor store access to config root.
- Anchor credential store to config root.
- Anchor control plane files to config roots.
- Anchor tunnel metadata to config root.
- Restore risk-based execution policy.
- Preserve existing user configuration.
- Handle canonical path aliases safely.

### Security

- Anchor file backend to config root.

## [0.2.14] - 2026-09-12

### Added

- Add stdio transport runtime.
- Bind stdio sessions to workspaces.
- Add streamable http and sse transports.
- Add mcp oauth authority.
- Project bound workspace tool schemas.
- Surface generic mcp transports.

### Changed

- Move upstream mcp commands.

### Fixed

- Harden oauth consent nonce.
- Drain process output before wait.

## [0.2.13] - 2026-09-11

### Added

- Support workspace relocation.
- Expose relocate control plane.
- Add workspace relocate flow.

### Fixed

- Harden relocation migration.
- Ignore corrupt checkpoint manifests during relocate.
- Separate explicit and remembered navigation.
- Make relocation portable.

## [0.2.12] - 2026-09-11

### Added

- Group execution stream segments.
- Stream background process executions.
- Expose managed process views.
- Add process execution scope.
- Render managed process streams.
- Cleanup detached process views.
- Guard repeated tool loops.
- Block duplicate mutations.

### Changed

- Share background process manager.

### Fixed

- Distinguish running execution tails.
- Stabilize execution frame scrolling.

## [0.2.11] - 2026-09-10

### Added

- Propagate execution attribution metadata.
- Add command execution scope model.
- Wire command execution scope selector.
- Render execution stream segments.
- Support enter completion for non-mutating forms.
- Refine execution stream framing.
- Add session view state lifecycle.
- Remember last stable routes.
- Restore logs session view state.

### Changed

- Move execution id into frame body.
- Space execution stream frames.
- Move end marker to bottom border.

### Fixed

- Handle stale execution scopes.

## [0.2.10] - 2026-09-10

### Added

- Bound runtime grants with TTL.
- Wire grant list/revoke surfaces.
- Fail-closed unauth loopback and shell warnings.

### Fixed

- Make rewind snapshots fail safe.
- Sigstore verify and safe extract.
- Commit config before runtime apply.
- Acknowledge loopback auth-off in release smoke.

### Security

- SSRF policy and header allowlist.
- Encrypt secrets at rest.

## [0.2.9] - 2026-09-10

### Fixed

- Stage go-run binary before system elevation.
- Reload workspace runtime after mutations.

## [0.2.8] - 2026-09-10

### Added

- Expose workspace containers to agents.

## [0.2.7] - 2026-09-09

### Added

- Auto-generate runtime keys from admin access.
- Complete verbose tracing instrumentation.

### Fixed

- Satisfy verbose tracing static analysis.
- Stabilize native release checks.

### Security

- Clear verbose tracing security checks.

## [0.2.6] - 2026-09-09

### Added

- Embed contextual feature guides.
- Support hierarchical embedded guides.
- Navigate guide tabs with arrows.
- Add approval command viewer.
- Allow similar commands for runtime session.
- Relax allow approval policy.
- Switch managed tunnels by admin key.
- Adapt admin UX to verified access.

### Changed

- Use section layout for guide.
- Auto-reload after mutations.
- Render structured code blocks with glamour.
- Separate command from request title.
- Let agent author request title.
- Avoid blocking configure on metadata sync.
- Do not block service startup on tunnel readiness.
- Verify readiness without long poll delay.
- Unify managed runtime lifecycle.
- Expose lifecycle state without blocking status.
- Parallelize shutdown paths.
- Defer upstream proxy discovery.
- Wait on lifecycle changes.
- Minimize listener reload downtime.
- Make bootstrap idempotent.

### Fixed

- Commit editor state before navigation.
- Summarize command in request title.
- Require real poll readiness.
- Reject removed config subcommands.

## [0.2.5] - 2026-09-08

### Added

- Extend shell approval policy.
- Add approval command glob policies.
- Expose shell approval controls across admin UIs.
- Show container members in details.
- Add config field search.
- Expose runtime config state.
- Add approval expiry countdown.
- Add test approval request action.
- Add markdown viewer.
- Add instruction center.
- Manage global instruction rules.
- Manage instruction sources.
- Expose tool profile status.
- Configure workspace project context.
- Preview workspace project context.
- Add schema-driven explain command.
- Move workspace forms to pages.
- Redesign instruction editors.
- Redesign project context editor.
- Support mcp servers json schema.
- Route mcp server editors.
- Add mcp form json create modes.
- Move mcp oauth setup to page.
- Redesign tunnel editors.
- Move config forms to pages.
- Move runtime forms to pages.
- Move log filters to page.
- Move request forms to pages.

### Changed

- Use tabs for approval requests.
- Resolve approval choices directly.
- Add field presentation metadata.
- Add configuration dashboard.
- Group config fields by domain.
- Improve config field details.
- Centralize config maintenance.
- Merge commands and quick open.
- Deepen bubbles integration.
- Build commands on bubbles list.
- Share settings service.
- Add editor-mode form behavior.
- Add shared editor navigation guard.
- Route editor actions through child pages.
- Prefer descriptive form labels.
- Use placeholders for input guidance.
- Remove legacy form dialogs.

### Fixed

- Keep detail state until parent navigation.
- Preserve pending requests after waiter cancellation.
- Wrap long detail content.
- Wrap long dialog and stream content.
- Align config browser layout.
- Simplify escape navigation.
- Align tabbed page spacing.
- Normalize tabbed page spacing.
- Harden instruction context navigation.
- Wrap structured content by default.
- Harden managed tunnel edit loading.
- Stabilize editors tab layouts and approvals.
- Preserve tab navigation and normalize boolean forms.
- Pin browser help to section footer.
- Harden editor responsive layouts.
- Use switches for persistent booleans.
- Harden cross-platform tui checks.

### Security

- Update goldmark security patch.

## [0.2.4] - 2026-09-08

### Added

- Guard destructive shell mutations.
- Classify host and external mutations.
- Add configurable strict shell approvals.
- Confine strict shell reads to workspace.
- Enforce trusted shell executable path.
- Sandbox strict shell filesystem access.
- Isolate strict network egress.
- Add command lifecycle diagnostics.
- Trace core command workflows.
- Complete verbose and debug tracing audit.
- Support detail-only browser actions.
- Dismiss dialogs on outside click.
- Add shared child detail page.
- Support routed child pages.
- Expose command execution in quick open.

### Changed

- Support generic guarded retries.
- Rename update command to upgrade.
- Merge workspace and container views.
- Improve container member picker.
- Align page tabs with navbar styling.
- Move item actions into detail dialogs.
- Inline tunnel key field hints.
- Emit tool call start events.
- Make browser list-only.
- Move workspace details to child pages.
- Route resource detail pages.
- Add config and runtime child details.
- Split logs into routed child pages.
- Remove legacy browser detail state.
- Share page help footer.
- Restore tabbed workspace and logs parents.
- Render toasts as modal dialogs.

### Fixed

- Harden mutation path policy.
- Require approval for dynamic strict reads.
- Minimize sandbox system config mounts.
- Drop sandbox privileges.
- Allow HTTP-only managed startup.
- Hot-reload registry in running runtime.
- Return before tunnel response deadline.
- Keep managed runtime supervised.
- Cap synchronous tunnel calls.
- Terminate command process trees.
- Stage go-run binaries for managed runtime.
- Stage dev binary for runtime actions.
- Preserve connection on request cancellation.
- Retire cancelled in-memory responses.
- Keep log stream status out of toast dialogs.
- Harden Windows architecture detection.

### Security

- Isolate shell environment secrets.

## [0.2.3] - 2026-09-07

### Fixed

- Honor allowed dirs and hide Windows launcher.
- Initialize workspace forms on open.

## [0.2.2] - 2026-09-07

### Fixed

- Decouple managed readiness from tunnel.
- Hide managed runtime console.

## [0.2.1] - 2026-09-07

### Added

- Require an available MCP transport.
- Refresh command center dashboard.
- Toggle MCP HTTP transport.
- Surface state in page and terminal titles.

### Fixed

- Unify command center interactions.
- Complete binary aliases and go run.
- Make page title toasts transient.

## [0.2.0] - 2026-09-07

### Added

- Report server uptime with version.
- Port mode as built-in.
- Configure interactive TUI mode.
- Add command center shell.
- Add unified action registry.
- Add command palette.
- Add quick open and recent state.
- Add shared components and forms.
- Add workspace management.
- Fill terminal layout.
- Add MCP server management.
- Add tunnel management.
- Add approval request inbox.
- Add config center.
- Finalize command center interactions.
- Finalize responsive interaction model.
- Add live logs viewer.
- Add system and runtime actions.
- Copy workspace resource ids.
- Surface pending approvals globally.
- Render update toast bottom right.
- Add logs visibility levels.
- Stream command executions in logs.

### Changed

- Bump google.golang.org/grpc from 1.82.1 to 1.83.1.
- Extract reusable command operations.
- Simplify global navigation hints.
- Remove legacy command interactive mode.
- Unify browser key hints.

### Fixed

- Use config as active mode state.
- Harden command center UX.
- Make logs history and stream reliable.
- Pin browser detail during live updates.
- Preserve expanded browser help.
- Preserve browser help across reloads.
- Stabilize command execution logs.
- Align page key hints with footer.
- Wait for tunnel before runtime ready.
- Pin config logs runtime hints to bottom.
- Read macOS boot time natively.
- Read macOS machine uptime natively.
- Pin supported upx version.

## [0.1.4] - 2026-09-05

### Added

- Add workspace containers.
- Manage workspace containers.
- Add workspace container tui.
- Add workspace container api.
- Manage workspace containers in ui.
- Support multi-workspace sessions.
- Key scoped remember entries.
- Add scoped memory retrieval.
- Add scoped memory removal.
- Add rebuildable memory index.
- Add relevance search.
- Retrieve relevant workspace memory.
- Analyze memory optimization candidates.
- Surface compaction recommendations.
- Add local hybrid retrieval.
- Synchronize derived memory index.

### Changed

- Remove unused server stubs.
- Remove unused file-backed logger.
- Use charm default colors.
- Apply charm defaults consistently.
- Center interactive layouts.
- Require immediate remember on request.
- Scope cross-session notes.
- Introduce canonical memory entries.
- Define canonical memory workflow.
- Allow scope-level notes without duplicate keys.

### Fixed

- Tolerate nullable instruction settings.
- Harden rewind restore.
- Replace files atomically on Windows.
- Bound background process history.
- Harden Windows service and bundle permissions.
- Verify signed release checksums.
- Nest auto memory headings.
- Satisfy staticcheck.
- Avoid hash bucket narrowing.

## [0.1.3] - 2026-09-05

### Fixed

- Use valid Windows restart interval.
- Simplify serve shutdown and hide Windows service.

## [0.1.2] - 2026-09-05

### Added

- Add portable config bundles.

### Changed

- Default portable bundle filename.

### Fixed

- Harden bundle export traversal.

## [0.1.1] - 2026-09-05

### Added

- Add global instruction source policy.
- Expose project context management.
- Add workspace child routing.
- Manage and preview project context.
- Scope requests to workspace routes.
- Stream workspace command executions.
- Route tool calls by uuidv7.
- Add combined command stream.

### Changed

- Share project context builder.
- Use react router for all routes.
- Route command executions.
- Simplify workspace navigation.
- Simplify tool call ids.

### Fixed

- Contain tool schema overflow.
- Auto scroll combined command stream.

## [0.1.0] - 2026-09-05

### Added

- Add progress spinners to slow commands.
- Migrate legacy installs and modernize admin UI.

### Fixed

- Default structured commands to text output.
- Make managed restart deterministic.
- Canonicalize symlinked legacy paths.

## [0.0.15] - 2026-09-05

### Added

- Add installation layout and detection.
- Add transactional binary installation.
- Add alias management commands.
- Add self-install command.
- Add release checking.
- Add verified release downloads.
- Add self-update command.
- Enforce installation method policy.
- Restart managed runtime after update.
- Add automatic rollback on restart failure.
- Cache update availability.
- Add control guard approval domain.
- Add control approval request flow.
- Execute approved one-shot commands.
- Add control approval request commands.
- Expose control approval requests.
- Add control approval dialog.
- Add interactive request management.
- Reuse interactive list experience.
- Refine interactive TUI styling.
- Add approval request management.
- Copy workspace ID from TUI.
- Add dummy approval request command.
- Make request dialog buttons interactive.

### Changed

- Delegate bootstrap installers to binary.
- Remove unnecessary environment variables from capture function.
- Use Charm default TUI palette.
- Tone down TUI help keys.
- Use Bubbles list UI across TUIs.
- Improve workspace detail view.
- Align workspace detail with list browser.
- Show browser details in modal.
- Show request details in modal.
- Refine request approval dialogs.
- Add tabbed interactive detail views.
- Redesign tunnel admin page.
- Prepare embed from fresh frontend build.

### Fixed

- Isolate checkpoint state from startup verify.
- Preserve MCP session identity for approvals.
- Hide resolved approval requests in TUI.
- Harden managed install detection.
- Preserve rollback target identity.
- Subscribe before approval stream ready.
- Avoid duplicate browser empty state.

### Security

- Replace OS keyring with file storage.
- Recover missing tunnel secret files.

## [0.0.14] - 2026-09-03

### Added

- Load project instruction memory.
- Expand project instruction imports.
- Budget project instruction memory.
- Load unconditional project rules.
- Add project git snapshot.
- Add project environment snapshot.
- Load workspace auto memory.
- Summarize project skills.
- Add agent workflow instructions.
- Format project instruction context.
- Build project instruction context.
- Simplify project context options.

### Changed

- Add instruction context domain.
- Share agent instruction guidance.

### Fixed

- Prioritize agents instruction memory.
- Canonicalize instruction context paths.

## [0.0.13] - 2026-09-03

### Added

- Add persistent instance identity.
- Scope workspace ids by instance.
- Add cluster federation protocol.
- Route workspace calls to cluster owners.
- Add cluster runtime discovery.
- Enforce cluster catalog compatibility.
- Add cluster tunnel leader leases.
- Coordinate tunnel cluster leadership.
- Add secure cluster relay config.
- Add websocket cluster relay.
- Bootstrap cluster runtime lifecycle.
- Add cluster relay command.
- Add cluster observability.
- Recover cluster relay connections.
- Configure cluster from admin settings.
- Harden cluster relay.
- Add cluster relay deployment support.
- Propagate MCP session identity.
- Add MCP session workspace binder.
- Enforce MCP session workspace isolation.
- Expire idle MCP session bindings.
- Expose MCP session workspace activity.

### Changed

- Add workspace context resolver.
- Bind filesystem tools to workspace roots.
- Bind git tools to workspace ids.
- Use persisted shell cwd.
- Expose workspace runtime context.
- Remove working directory tool context.
- Remove cluster federation.
- Require explicit workspace selection.
- Restore stable workspace ids.

### Fixed

- Preserve MCP session across tunnel transport.
- Isolate only local workspace tools.
- Patch qs audit vulnerability.
- Make workspace migration tests cross-platform.

## [0.0.12] - 2026-09-02

### Added

- Enrich tunnel metadata and activity details.
- Add tunnel create command and help descriptions.
- Redesign tunnel admin management.
- Use kibo code blocks for raw data.
- Improve tunnel admin ui and task feedback.
- Animate cli task states and slim code highlighting.
- Show tunnel metadata after managed startup.
- Persist tunnel metadata and add restart flow.
- Add admin page routes.
- Reconnect admin activity stream.
- Store credentials in OS keyring.

### Changed

- Replace kibo code block with animate ui.
- Limit code highlighting languages.
- Simplify raw json viewer.

### Fixed

- Refine tunnel cli hierarchy and status.
- Keep code blocks within dialog width.
- Wrap long code block lines.
- Support headless linux keyring.
- Simplify json viewer scrolling.
- Isolate json viewer scrolling.
- Update ci regressions.
- Subscribe before acknowledging tool changes.

## [0.0.11] - 2026-08-31

### Added

- Default logs to latest session.
- Establish admin UI foundation.
- Add reusable admin data views.
- Redesign admin activity view.
- Improve admin resource views.
- Redesign admin MCP servers.
- Polish admin settings and tunnel.
- Improve CLI visual hierarchy.
- Add JSON MCP server import.
- Advertise MCP bootstrap instructions.

### Changed

- Lazy load admin pages.

## [0.0.10] - 2026-08-31

### Added

- Redesign status output.
- Preserve managed execution environment.

### Fixed

- Preserve log alignment in raw terminal mode.
- Improve portability across timezones and IPv6.

### Security

- Harden MCP tool context enforcement.
- Require auth for network exposure.
- Harden direct HTTP and admin UI.
- Restrict upstream OAuth network targets.
- Harden release supply chain.
- Harden managed Linux service.

## [0.0.9] - 2026-08-31

### Added

- Add explicit system service scope.
- Improve runtime log sessions.
- Add shared interactive interrupts.
- Replace cmcp alias with cgm.
- Add focused CLI aliases.
- Add dynamic shell completions.

### Fixed

- Avoid duplicate tunnel degraded events.

## [0.0.8] - 2026-08-30

### Added

- Expose runtime version tool.
- Reload runtime config without restart.
- Add persistent runtime event journal.
- Add runtime log querying.
- Expand local runtime control plane.
- Define managed service runtime.
- Add linux managed service backend.
- Add macos managed service backend.
- Add windows managed service backend.
- Add managed runtime up and down commands.
- Report managed runtime state.
- Add runtime logs command.
- Add runtime log management.

### Fixed

- Make managed service updates version-safe.
- Canonicalize protected shell paths.

## [0.0.7] - 2026-08-30

### Added

- Redesign logger for cli-first output.
- Isolate runtime state and supervise tunnel.
- Add explicit allowed directories.
- Refine exposure and command hierarchy.

### Changed

- Bump golang.org/x/net to 0.55.0.

### Fixed

- Prevent mcp tool self-grants.
- Improve config redaction output.

## [0.0.6] - 2026-08-30

### Added

- Add multi-format configuration.
- Add auth-aware network exposure.
- Add config transform and verify.
- Add configurable caveman and ponytail features.
- Add cmcp installer alias.

### Fixed

- Harden shell workspace boundaries.
- Make tunnel reconfiguration transactional.
- Refresh upstream proxies atomically.
- Harden runtime config concurrency.
- Harden activity stream and tunnel lifecycle.

## [0.0.5] - 2026-08-29

### Fixed

- Unify tool observability across transports.

## [0.0.4] - 2026-08-29

### Fixed

- Restore admin dashboard rendering.

## [0.0.3] - 2026-08-29

### Added

- Polish admin dashboard.
- Polish runtime lifecycle logging.
- Add adaptive network exposure.

## [0.0.2] - 2026-08-29

### Added

- Add structured logger and version fallback.
- Change default ports and standardize cli logging.
- Log mcp and admin urls on startup.
- Add uninit command for config cleanup.
- Implement filesystem, shell and git core tools.
- Migrate mcp runtime to 2026-07-28.
- Add mcp compliant tool results.
- Add workspace-bound local tool foundation.
- Port local coder filesystem tools.
- Port local coder shell and process tools.
- Port local coder git tools.
- Add context skills rules and rewind tools.
- Add stateful node repl and ponytail tools.
- Add upstream mcp bridge and dynamic proxies.
- Complete cli configuration workflows.
- Add config presets.
- Complete admin runtime api.
- Complete admin web workflows.
- Improve runtime activity dashboard.
- Relay upstream mcp input requests.
- Add upstream oauth lifecycle.
- Add admin oauth workflows.
- Sync upstream tool subscriptions.
- Serve mcp tool subscriptions.
- Embed openai secure mcp tunnel.

### Changed

- Use charmbracelet logger for cli output.
- Use single server port for admin and mcp.
- Unify tool runtime and registry.
- Share config presets across cli and web.
- Add cross-platform local install workflow.
- Add package manager distribution.

### Fixed

- Split mcp and admin servers and stop spa redirects.
- Preserve windows shell state and polish cli logging.
- Resolve shell session state collision.
- Harden shell workspace safety.
- Harden upstream mcp protocol handling.
- Refresh upstream runtime on reconfigure.
- Harden native platform portability.
- Stamp server identity on mcp results.
- Validate inbound mcp tool headers.
- Harden mcp conformance and cancellation.
- Finalize mcp release readiness.

### Security

- Harden tunnel secret and process lifecycle.

## [0.0.1] - 2026-08-27

### Added

- Bootstrap go cli and config system.
- Add workspace and state management.
- Add mcp server runtime.
- Add mcp and admin authentication.
- Add workspace context resolver.
- Add disk backed activity store.
- Bootstrap go mcp foundation.
- Implement workspace management and file handling services.
- Add workspace runtime and context foundation.
- Add upstream mcp foundation.
- Extend upstream mcp integration foundation.
- Implement remaining runtime foundations.
- Add mcp protocol and auth runtime.
- Wire mcp tool runtime.
- Register core mcp tools and initialize handshake.
- Connect mcp tools runtime and workspace validation.
- Wire mcp runtime into application.
- Add mcp http session lifecycle.
- Add mcp route auth and sse foundation.
- Integrate mcp http runtime with app routes.
- Add mcp session tracking and activity streams.
- Add disk activity logging and session delete policy.
- Connect activity streams and session delete scheduler.
- Add mcp concurrency recovery and sse lifecycle.
- Finalize mcp recovery and workspace tool validation.
- Add mcp capabilities and notifications.
- Add mcp tool schema catalog.
- Add tool schema registry and admin api foundation.
- Expose tool schemas through mcp runtime.
- Add shadcn admin ui foundation and api routes.
- Add admin api and shadcn dashboard foundation.
- Connect admin dashboard to api foundation.
- Add shadcn admin navigation and api client.
- Add admin pages foundation and sidebar routing.
- Add admin pages routing foundation.
- Add admin tools and upstream pages.
- Add config api and admin settings foundation.
- Improve admin config and server ui foundation.
- Add config persistence foundation and api mutations.
- Add cli config path command and settings save foundation.
- Extend config cli and settings integration.
- Add config cli foundation and default store.
- Add config set cli and settings save action.
- Add upstream store foundation and mcp cli namespace.
- Extend upstream persistence and mcp cli commands.
- Wire upstream manager into admin api.
- Persist upstream manager and add api crud.
- Add upstream api mutations and mcp server cli commands.
- Complete mcp server cli foundation.
- Add server admin actions and api mutations.
- Wire runtime app stores for phase 11.
- Wire admin runtime dependencies in phase 11.
- Complete phase 11 runtime bootstrap wiring.
- Add activity observability foundation.
- Add activity sse endpoint and runtime stream.
- Connect activity events to mcp runtime.
- Emit mcp runtime activity events.
- Connect activity persistence and mcp events.
- Add mcp activity emission helper.
- Wire mcp request activity lifecycle.
- Add tool activity lifecycle events.
- Add tool result activity lifecycle.
- Add session lifecycle activity events.
- Add activity realtime web page.
- Add activity page navigation.
- Add mcp protocol notification foundation.
- Add mcp jsonrpc validation and error codes.
- Apply jsonrpc request validation to http runtime.
- Add mcp method validation and not found errors.
- Improve mcp initialize handshake negotiation.
- Add streamable http session lifecycle.
- Validate mcp initialize and tool params.
- Add session notification streaming parity.
- Integrate managed tunnel runtime and cli.
- Add tunnel admin ui and integration tests.
- Embed admin web into release binary.
- Add version metadata and portable web embed scripts.

### Fixed

- Enforce token auth across runtime and web.
- Harden persistence and server runtime.
- Finalize production hardening and admin runtime.
- Bootstrap auth tokens and cli error handling.
