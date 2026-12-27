# Security

**Language:** English · [Tiếng Việt](../vi/concepts/security.md).

CodeMCP exposes one VS Code workspace to MCP clients, some of them reachable from the internet through tunnels. It is a
production-facing execution surface. This document is the threat model: what is defended, how it is tested, and the risks that remain.

## What this is not

**VS Code Workspace Trust, path containment and approvals are policy, not an OS sandbox.** Once the user approves a shell
command, that command runs with the user's full privileges and can read, write or send anything the user can. Browser chat tasks start no program and have no filesystem authority: a provider's reply is untrusted text. Nothing here claims
that processes on a remote host can be reliably terminated when the connection to it is lost. The same holds for the `execute` tool: a cell runs as you, with no sandbox (see [Eval and downloaded runtimes](#eval-and-downloaded-runtimes)).

## Route and trust boundaries

```mermaid
flowchart LR
  C[MCP client / tunnel] -->|Bearer token, Access JWT, OpenAI tunnel| I[Gateway ingress]
  I --> P[Principal + scopes]
  P --> B[Workspace/generation binding]
  B --> A[Approval + rate limit + audit]
  A -->|IPC: pipe/socket, token, window id| U[CodeMCP extension: UI side]
  U -->|in-process typed envelope| W[CodeMCP extension: workspace side]
  W --> T[Tool / process / native engine]
```

Every hop re-checks: ingress authenticates and maps a principal; the binding captures the lease (window, workspace,
generation) at admission and the coordinator re-admits right before dispatch; the UI re-checks the lease; the workspace
host fences again and aborts running work on a lease change. A stale request fails, it is never re-routed.

## Permission modes and stopping work

| Concern | What holds | Where it is enforced / tested |
| --- | --- | --- |
| A mode widening authority | A mode only chooses ask, auto or deny after sign-in, scopes, Workspace Trust, ownership, validation, review and rate limits. Full Control never widens a limited tunnel or key, never skips the per-call review, never un-protects credential files and is audited (`approval: auto`, the mode, no arguments) | `crates/gateway/src/policy.rs`, `tests/governance.rs` (every mode against every category, review under Full Control, audit) |
| Inferred or stale permission | Default Ask for Approval; the mode is stored per workspace, never derived from grants; changing it is saved first (private temporary file, flushed, renamed; a failed save changes nothing) and then publishes the mode and ends session grants in one step, and a "for this session" answer to a prompt opened before the change records no grant; an open prompt is neither approved nor kept alive against a mode that now refuses | `governance.rs` tests (mode change, restart, race) |
| Stopping someone else's work | Stopping runs from the holder's window over the local IPC channel; a remote MCP client cannot do it; debug sessions the user started are never stopped; other activations' ids look unknown | `tests/runtime/operations.rs`, `extensions/codemcp/test/operations.test.ts` |
| False success | Requested is not confirmed; an unknown outcome stays blocking until the person acknowledges a reconcile; stopping others never clears it | `tests/runtime/operations.rs`, coordinator journal tests |
| Incomplete approval detail | A missing, shortened or oversized subject denies; the detail panel decides only from the extension host and ignores forged messages | `extensions/codemcp/test/approval-detail.test.ts` |

## Approval and consent surfaces

A question that allows an effect or grants access is answered in a themed page (a tab with a strict CSP) that opens directly in the
window's UI host: the approval of a tool call, and the consent of an OAuth client. No notification or Quick Pick comes first, and
none of them can decide: notifications only report outcomes, and the Control Center can start a flow but never approves anything
itself. A request that cannot be shown completely, or whose page cannot be opened, is denied. Details: [Editor UI](../guides/editor-ui.md#approvals),
[OAuth](../connections/oauth.md), [native prompts](../development/native-ux.md).

## Plan mode

Plan mode (`plan_mode_enter`) limits one main MCP session to reading, work plan edits and read-only research agents. It is a **cooperative
guard, not a boundary against a hostile client**: a conversation stamp (`openai/session`) is metadata the client sends, and a client that
reconnects on a legacy `Mcp-Session-Id` gets a fresh, unrestricted session. The boundary stays the workspace permission mode, the ingress
scopes and approvals. Plan mode never relaxes any of them: the plan store is the only extra thing a planning session may write, and a
person approves a plan in a dedicated Control Center page (never a tool, Telegram or a session grant). A session with no managed-agent
binding cannot be told apart from an unclaimed child, so while a claim is pending plan changes need a main attestation or an owner
enrollment. A managed child never changes a plan. Restrictions are keyed by workspace, principal, ingress and the session the transport
proved; a connection that cannot be named cannot enter plan mode (no principal-wide fallback).

## Eval and downloaded runtimes

| Concern | What holds | Where it is enforced / tested |
| --- | --- | --- |
| Arbitrary code | `execute` is category `execute`: a cell runs with the user's full rights, can read and write files and use the network. It is **not** a sandbox and the environment filter reduces accidental exposure only. Whether the user is asked follows the permission mode; the prompt shows the complete code and a cell that cannot be shown completely is refused | [eval.md](../reference/eval.md), `crates/gateway/tests`, `extensions/codemcp/test/eval-*.test.ts` |
| Kernel isolation between callers | A kernel belongs to its owner (workspace identity and activation, caller, managed agent attempt, root, runtime, session); a foreign session looks like a missing one; every kernel and its process tree end with the activation | `eval-manager.test.ts` |
| Bun download | The only program CodeMCP downloads. It comes from the official `oven-sh/bun` GitHub release, over HTTPS to GitHub hosts only; the asset name, archive layout and smoke test come from code, never from the network; it is installed only when GitHub's published SHA-256 equals the hash of the streamed bytes (no digest, no install). This proves the bytes are what GitHub serves for that release, **not** a signature by the publisher, and the page says so. It is stored privately, never in the VSIX or the project; extraction is bounded and refuses links and path escapes; a failed check keeps the previous version | `extensions/codemcp/test/assets-*.test.ts` |
| Turning it off | `codemcp.assets.autoDownload` stops automatic downloads, `codemcp.eval.bun.enabled` stops Bun kernels and downloads, and the `installed` channel never touches the network | `assets-config.test.ts`, `runtimes.test.ts` |
| Runtime page and actions | The Runtimes & Assets page shows owner-safe facts only (no code, session name, path or token); its buttons name an action and an id the host listed, ask first where something is discarded, and the host re-validates every request against live state | `runtimes-presentation.test.ts`, `runtimes.test.ts` |
| Python | Optional; CodeMCP never installs it and starts only an interpreter that passed its version check; a workspace-scoped interpreter setting is honoured only in a trusted workspace | `eval-python-*.test.ts` |
| Project packages | Installing packages from a cell runs their install code with the user's rights, in the kernel's own folder or, only when asked explicitly, in the project's environment | [eval-python.md](../reference/eval-python.md), [eval-bun.md](../reference/eval-bun.md) |
| Remote hosts | Programs are downloaded and run on the host that owns the workspace (WSL, SSH, container), with that host's own platform build | `assets-manager.test.ts` |

## Browser, provider and chat-task security

| Concern | What holds | Where it is enforced / tested |
| --- | --- | --- |
| Browser control channel | Camoufox is driven over an automation pipe the gateway owns: there is no debugging port, public or loopback, for another program to connect to | `crates/camoufox`; `crates/browser/tests/camoufox_session.rs` |
| Session hijacking | A session belongs to the principal and workspace generation that opened it; another principal gets "no such session"; every effect re-checks the generation (a handoff stops the very next effect) and closing a session cancels operations waiting on it | `real_browser.rs` (handoff, close-cancels-queued), `browser_http.rs` |
| Malicious page | Snapshots and screenshots are marked untrusted; every action that changes state asks; allowed origins stop navigation and redirects at the origin; password fields are never typed into or read | `real_browser.rs` (origins by address and by redirect, passwords) |
| Credentials and profiles | No cookie, storage or token is read, logged, returned to MCP clients or copied between profiles; provider sign-in uses the editor's own browser storage or one persistent profile per provider under the gateway's state directory, removed by Forget | `providers_http.rs`, `real_browser.rs` (profile persists, exclusive, not shared) |
| Destinations (SEC-01) | The browser never reaches private, loopback, link-local, metadata or internal destinations unless the owner turns `allowPrivateNetwork` on; names are resolved and judged by the gateway and, on Camoufox, connections go through a filtering proxy that connects to the address it judged (redirects, sub-resources, pop-ups and rebinding included) | `crates/browser/tests/camoufox_net_policy.rs`, `crates/browser/src/proxy.rs`, `crates/gateway/tests/browsing/browser_security.rs` |
| Privileged browser tools and the trace (SEC-02, SEC-03) | Evaluate, init scripts, cookie and storage import or export, uploads, HAR and emulation ask on every call and never offer a session grant; an approval is bound to its call; no browser tool argument or result (page text, typed text, cookies, tokens) is stored in the trace; typing and key presses into password fields are refused | `crates/gateway/tests/browsing/browser_security.rs` |
| Private and loopback destinations | The browser reaches the network through a filtering proxy of the gateway: private, loopback and link-local destinations are refused unless the owner turns `codemcp.browser.allowPrivateNetwork` on | `crates/browser/src/proxy.rs`; `crates/browser/tests/camoufox_net_policy.rs` |
| Chat output | A provider reply is untrusted text with `authority: none`: it is stored and returned with provenance and cannot run tools, edit files, commit or approve; no program or model API is used | `crates/agents/tests/conversation.rs`, `extensions/codemcp/test/exclusions.test.ts`, the decoy-program trap in `agents.test.ts` |
| Provider terms | Unattended use of ChatGPT Web and Gemini Web is against their terms; the opt-in managed web backends below are a documented, owner-directed exception, one acknowledgement per backend (reviewed 2026-12-09 and 2026-12-15, `docs/concepts/provider-terms.md`); chat tasks wait for the person | `conversation.rs`, `agents.test.ts` |
| Git and edits | Commits contain exactly the approved content; edited URIs are canonical and re-checked at apply; saves are observed per file | `gitops.test.ts`, `catalog.test.ts` |

## Managed agent security (opt-in, autonomous)

Managed agents (`docs/guides/chat-tasks-and-managed-agents.md`) run on **backends** the owner turned on, every one optional and off by
default: the web backends (`chatgpt-web`, `gemini-web`) are the one place where CodeMCP drives a consumer web UI by
script, documented as against the providers' terms as written (`docs/concepts/provider-terms.md`); the `model-api` backend calls
model APIs the owner configured and runs the agent loop in the gateway. Every tool call of every backend passes the one pipeline
(limits, delegation table, policy, review, approval, audit, fencing). Tests: `crates/gateway/tests/managed_agents/managed_logic.rs` (real gateway,
scripted "driver + tab" double), `managed_flow.rs` (real driver and headless browser against a local fixture), `managed_backends.rs`
(config migration, several backends), `managed_native.rs` (the model API backend against a local HTTP test server),
`crates/path-policy/tests/policy.rs` (the path matcher), `crates/agents/tests/managed_*.rs` (manager, routing).

| Concern | What holds | Where it is enforced / tested |
| --- | --- | --- |
| Opt-in and terms risk | Every backend is off by default and none is required; enabling a web backend needs `acknowledgeTerms: true`; a stored `enabled` without the acknowledgement time is not trusted; spawn while off, not ready or unknown is an actionable refusal; an unknown backend is refused, never given the weaker chat-task prompt | `backends/web/config.rs` tests; `spawn_is_gated_by_the_opt_in_the_readiness_and_the_provider` |
| Approval of an unattended spawn | Every unattended spawn, on any backend, shows AUTONOMOUS, the backend, the effective scopes, the restrictions, the failover list and the whole task (a task over 4000 characters is refused), is never covered by a session grant, and every effectful call of the agent asks again with its `agentId` and attempt | `an_unattended_spawn_on_a_second_backend_asks_the_owner_with_the_autonomous_prompt`, `governance.rs` tests |
| Ordered failover | One attempt per backend in the owner's order, each with its own session, fencing and claim; the order never widens the scopes (a backend whose ceiling does not cover them is skipped; `gemini-web` only reads); an attempt whose prompt may have been accepted is never retried | `crates/agents/tests/managed_routing.rs` |
| Model egress and keys (`model-api`) | The task and every tool result the agent reads, including file contents, are sent to the endpoint's host: the approval names the hosts and models. Addresses are `https` (plain `http` only on loopback), without user info, and redirects are never followed. API keys and secret header values live in the editor's secret storage and the gateway's memory only (never in settings, SQLite, logs or views); a gateway restart forgets them. Budgets (requests, tool calls, tokens, wall time) are mandatory with hard limits; the endpoint's scope ceiling defaults to `read` and never includes `control` | `crates/llm-api/tests/security.rs`, `managed_native.rs` |
| Agent policy | A per-agent allow/deny of tools and of paths is fixed at spawn, shown in the approval, enforced by the gateway on every call and by the host at the file boundary (canonical paths after symlink resolution, rename needs write on both ends, multi-file edits refused as a whole); a child is never wider than its parent; the owner's `pathDeny` applies to every agent; a tool that cannot be confined (commands, processes, tests, debugging, the browser) is refused once paths are set | `crates/path-policy/tests/policy.rs`, `managed_native.rs` (`the_policy_and_the_scopes_decide_which_tools_the_model_can_even_name`) |
| In-process claim (`model-api`) | The agent claims with a session of its own before its first call, so the model cannot skip the claim; the model sees only the tools the scopes and the policy allow | `managed_native.rs` |
| Claim forgery, replay, oracle | 256-bit one-time secret (hash only), atomic compare-and-consume, one `(principal, session)` per attempt, one generic `claim rejected` for every failure, private reason only in the audit trail; stateless requests, the parent's own session and a session bound elsewhere cannot claim; the secret appears only in the typed bootstrap | `claims_that_are_not_the_one_child_session_fail_with_one_generic_message`, `an_expired_claim_is_rejected_and_a_stalled_claim_is_retried_in_a_new_chat`, manager tests |
| Child over-reach | Authority re-derived from stored state on every call; delegable-tool table (`managed_authority.rs`, every tool classified), scopes subset of the parent's, never `control`; workspace and generation re-checked before dispatch; a fenced or finished child can call nothing and never regains the connector owner's rights; Full Control and session grants skip prompts only | `a_child_can_only_do_what_its_scopes_and_the_table_allow_and_only_in_its_workspace`, `effectful_child_calls_ask_the_owner_with_the_agent_on_the_prompt` |
| Page text as authority | Only an accepted `agent_complete` completes a turn and it is labelled child-attested; page text is a bounded untrusted `lastVisibleReply`; a final answer without a completion is retried then failed | `a_page_that_says_done_completes_nothing_and_is_retried_then_failed`, `an_ambiguous_send_is_never_resent_and_a_page_answer_alone_completes_nothing` |
| Double submission | An ambiguous Send is never resent; retries open a new Temporary Chat only after the old attempt was fenced and its tab confirmed closed | `driver_failures_map_to_retry_or_failure_and_an_ambiguous_send_is_never_resent` |
| Replay after a crash or retry | The checkpoint and the server-observed journal are advisory hints with an "effects unknown" notice; nothing is replayed; a restart interrupts live agents and keeps committed results | `a_replacement_attempt_gets_the_checkpoint_and_the_journal_as_hints_and_nothing_is_replayed`, `terminal_results_survive_a_restart_and_running_agents_are_interrupted_not_resumed` |
| Child delegation default | `agent_spawn` delegates `read` only unless more is asked for; the approval shows the effective scopes and says that `execute` and `network` equal the owner's own rights for those tools | `delegation_defaults_to_read_and_the_prompt_states_what_execute_means` |
| Fail-closed child binding | A session that was ever bound to a child stays one: session tombstones (`session_tombstones`, at least 30 days after pruning, bounded) outlive the pruned agent; a storage error or a failed binding lookup refuses the call; MCP Tasks belong to the owner session only; child calls carry the agent id and attempt in the audit trail | `a_pruned_childs_session_stays_a_child_for_thirty_days_and_cannot_claim_again`, `a_storage_failure_is_an_error_for_the_binding_lookup_not_an_owner_session`, `an_unavailable_managed_store_refuses_every_call_instead_of_trusting_sessions`, `a_child_session_owns_no_task_even_when_it_shares_the_parents_principal`, `the_audit_trail_names_the_managed_agent_behind_a_child_call` |
| Runaway child | The absolute ceiling runs from the claim or turn start and no child call moves it; a claim from another workspace or activation is rejected inside the claim transaction and does not consume the secret | `calls_of_the_child_never_move_the_absolute_ceiling`, `a_claim_from_another_workspace_is_rejected_without_consuming_the_secret` |
| Residual: unclaimed sessions (one connector) | CodeMCP offers one connector for everything and enforces control in the gateway; there is no agent-only principal, and setup asks the owner to allow all of that connector's tools in each provider. Until a web session claims, it has exactly the connector principal's normal rights (the owner's own connector); delegation scopes and the policy are a ceiling for claimed sessions only, never a sandbox. Mitigation: the claim guard (`claimGuard`, on by default) asks for approval of effectful calls from sessions bound to no agent while an agent waits for its claim in Auto Execute and Trusted Workspace; Full Control asks nothing, so the guard does nothing there. The real boundary is the connector's scopes plus the owner's approvals: use read-only connector scopes and the `ask` permission mode for managed work. A reset of a damaged managed database loses the tombstones, so a still-open child chat from before the reset is unclaimed again (`docs/guides/chat-tasks-and-managed-agents.md`) | n/a (accepted) |
| Residual: no OS sandbox | The path policy confines CodeMCP's file tools only. A command or program an agent is allowed to run is not confined to the paths; an agent that may `execute` has the owner's rights for it | n/a (accepted) |
| Cross-principal access | Ownership by principal; foreign ids are indistinguishable from unknown ones, also for MCP Tasks | `agents_belong_to_their_principal` |
| Stale authority | Workspace change, deactivation and every OAuth revocation (manual revoke, revoke all, an RFC 7009 `/revoke` of a refresh token, an issuer change, a replayed code or refresh token) fence agents first, then close their tabs; managed agents block deactivation and are Stop-eligible | `the_owner_sees_agents_without_secrets_and_a_running_agent_blocks_deactivation`, `revoking_a_principal_fences_its_children_and_cancel_by_the_owner_works`, `a_client_revoking_its_refresh_token_fences_the_managed_agents_its_grant_controls`, `an_issuer_change_fences_the_managed_agents_of_every_revoked_grant`, `a_replayed_refresh_token_fences_the_managed_agents_its_grant_controls` |
| Secrets in views | The owner view and the parent view contain no claim token, hash or prompt text | same tests |
| Browser profile | Each profile (an agent account's, a persisted tool profile, a private per-session one) has one owner and its own folder under the gateway's state directory; no profile is copied from or shared with a personal browser; a running profile keeps its window mode; closing a tab or session does not delete the profile; cookies and storage are never read or logged | `crates/browser/tests/camoufox_profiles.rs`, `camoufox_managed.rs` |
| Residual | The live ChatGPT and Gemini pages are not verified by tests (selectors tuned by hand, may break), and neither are real model API endpoints; an owner who enables a web backend accepts the account and terms risk | `docs/development/compatibility.md` |

## Control Center forms

The Control Center page is an untrusted renderer. Besides the allowlisted `ready`, `navigate`, `action` and `filter` messages it can send
`form.submit` and `form.cancel`. Both are decoded field by field in `extensions/codemcp/src/ui/forms/decode.ts`: the form id must be in the registry, every
field id must belong to that form, values must have the declared kind and bounds, objects must be plain, and anything else drops the whole message
(counted, never answered). The page cannot name a setting key, a secret key, a command, a gateway method, a path or a URL: the registry
(`src/ui/forms/registry.ts`) maps field ids to a user-level setting, a secret, or a managed-agents key, and `FormHost` is the only code that writes them.

| Threat | Control |
| --- | --- |
| A forged or oversized form message | strict decode, 64 KiB cap, unknown ids/keys/prototype keys dropped; a deprecated field or a secret sent as a plain value is refused |
| A page that guesses values | the host re-validates every value (hostname, origins, ranges, key shape) and cross-field rules (a Named Tunnel cannot be enabled without token, hostname and Access fields) before any write |
| Overwriting a change made elsewhere | each field carries the revision it was loaded with; a mismatch refuses the save (secrets included) unless the person chose "save only the others" |
| Secret in transit | a typed secret crosses the page-to-host message once, for a declared secret field only, as an explicit replace; it is never in a state message, result, log, error, saved page state or the DOM after the save. A blank box sends nothing |
| Deleting a secret by accident | only an explicit delete operation, after a native confirmation with Cancel as the default |
| Silent exposure | turning the Named Tunnel on and allowing private-network browsing ask first, with the same text as the commands |
| Workspace override or wrong level | writes are user-level only; the value is read back and a workspace value that overrides it is reported as a failure |
| Untrusted workspace | every save is refused while Workspace Trust is off |
| Partial writes reported as success | the result lists applied and failed fields; "Saved" only when every field was written and read back |

Managed-agent settings saved from a form go through the existing `managed.configure`; saving them starts, stops and restarts nothing.

## Change provenance, drafts and stored output

- **Who edited what.** The workspace host records every edit applied through CodeMCP's editor adapter (`edit_file`, `edit_lines`,
  `edit_apply`, `write_file`, rename and delete): it reads the text before, applies the edit once, reads the result back from the
  editor and keeps, per file, a salted digest of every line and the author of the line. The author is the authenticated principal
  of the call, plus the managed-agent attempt when the gateway attested one; a value in the tool arguments is never an author.
  Evidence is `verified` (applied and read back, the text matched the intent) or `observed` (not confirmed, or only partly
  applied; no line is credited). Commands, tests and processes are recorded as observations that claim no file.
- **What is kept.** In memory of the workspace activation only: no source text, no file on disk, nothing in the coordination
  database, the audit log, operation metadata, commits or the package. A reload, a workspace change or deactivation drops it, and
  attribution then answers "unattributed". Limits: 500 records, 300 files, 20 000 lines per file and 400 000 lines in total; files
  over 1 MiB, binary files and credential files are not tracked line by line.
- **Who can see it.** `changes_list` returns only the caller's own records (another caller's ids do not exist for it). The editor
  user sees every caller's records, as paths and counts, on the Changes page; no MCP call reaches that view.
- **Drafts.** `git_draft` classes each uncommitted hunk as `own`, `other`, `review` or `unattributed` for the requesting caller (and
  attempt), preselects only `own` hunks of saved, unstaged, non-credential files, and never stages or commits. A draft belongs to
  one caller, attempt and activation, lives 15 minutes, and is refused after HEAD, branch, index or a selected file changes or a
  selected file has unsaved changes. `git_commit_plan` accepts a `draftId` and then the ordinary plan, `git_commit_apply`, approval
  and alternate-index commit run unchanged: a draft gives no commit authority. Another caller's hunks can never be selected;
  `review` and `unattributed` hunks only with `acceptUnverified`. A hunk that only removes lines, a deleted file, a rename or a
  mode change is never preselected because deletions carry no recorded author.
- **Stored output.** Output of a long `run_command`, `process_start` or `test_run` beyond 256 KiB is also written, already masked by
  the stream masker (secrets split across chunks included), to a private directory of the extension's storage. Reading it takes
  `artifact_read` by the owning caller in the same activation; unknown, foreign, forged, stale and expired ids answer identically.
  Limits: 8 MiB per output, 50 outputs, 64 MiB in total, one hour; dropped when the activation ends. When it cannot be stored the
  result says so and the exit status is unaffected.

## Call history (Activity)

The gateway keeps a private, durable record of every tool call (input before any gate, the result as returned, approvals, outcome) for the person using the editor. It is reachable only through the authenticated window connection: there is no MCP tool, resource, prompt or alias for it, so no caller, tunnel, managed agent or `execute` cell can list, export, clear or configure it, even in Full Control. Input and results are filtered *before* they are queued or written: credential-bearing keys, token and key patterns and image data are masked or omitted, calls that name a credential file are withheld whole, and the search index holds no payload text. The filter is heuristic and says so on screen. The files are private to the user account (0700/0600; on Windows the per-user state folder's access control, not independently verified) and are not tamper-proof against a process running as that account. Nothing is uploaded or synchronised. See [Activity and call history](../guides/activity-and-call-history.md).

## Threat model

| Attack | Defence | Evidence | Status |
| --- | --- | --- | --- |
| Access JWT bypass (alg confusion, `none`, wrong audience/issuer, expiry, unknown key id) | RS256 pinned, `kid` required, `exp`/`iss`/`aud` required, fail-closed key cache, JWKS only from `*.cloudflareaccess.com` over HTTPS, mandatory caller allow-list, Host and Origin checks | `crates/cloudflare/tests/access.rs`, `crates/gateway/tests/ingress/cloudflare.rs`; independent code audit | holds |
| Reaching the tunnel origin from the local machine | There is no origin: tunnel requests are served in memory from the Edge connection, no TCP/Unix listener exists for the tunnel (source scan test, process socket test) | `crates/cf-tunnel/tests/mock_edge.rs`, `crates/gateway/tests/{cloudflare,process}.rs` | holds |
| Connector token used as caller identity | The token only registers the connector with Cloudflare; every route authenticates callers itself (Access / OAuth / Quick bearer), selected by a host-keyed table, never by request content; no fallback between schemes | `crates/gateway/tests/{cloudflare,oauth_tunnel}.rs` | holds |
| Malicious Dashboard configuration (TCP/SSH/RDP/Unix/private routes, loops, huge or stale rules, path confusion) | Non-HTTP services reject the whole configuration atomically (last good stays), 503 before the first valid one, bounded size and rule count, stale versions ignored, services never dialled, encoded dot segments refused, WebSocket and raw TCP refused | `crates/cf-tunnel/src/{ingress,stream}.rs` tests, `tests/mock_edge.rs` | holds (mock Edge) |
| Local MCP endpoint left reachable | Off by default; enable binds loopback with a fresh bearer; disable deletes the descriptor, closes the port, refuses requests on lingering connections and revokes sessions; re-enable rotates the token | `crates/gateway/tests/runtime/local_http.rs` | holds |
| Spoofed IPC peer | Windows pipe DACL for the user's SID, Unix `0600` socket in a `0700` directory with a peer UID check, token on the first frame (constant-time), envelopes bound to the authenticated window id, a connected window id cannot be taken over | `crates/gateway/tests/runtime/ipc.rs` | holds; same-user caveat below |
| Forged editor commands | `_codemcp.*` test hooks exist only when the extension is not in Production mode; there are no bridge commands (the UI and the workspace runtime are one extension) and the in-process envelope still carries a pairing proof | `extensions/codemcp/test/host.test.ts`; the host suite asserts that no `codemcp.ws.*` command exists in VS Code 1.93 and stable | fixed (audit F1, and the command surface was removed) |
| Stale generation / handoff races | Fencing at admission, dispatch, UI and host; unknown fate of a dispatched write blocks the lease instead of re-running it | `crates/gateway/tests/{ipc,governance,detach}.rs`, randomized race suites (112 and 96 rounds) | holds |
| Path traversal, URI schemes | Lexical rules (no `..`, schemes, backslashes, control characters, reserved names, nested percent-encoding) plus canonical `realpath` containment. The credential-file rule is applied to the requested name and to the canonical target, so an in-root link to `.env` or into `.ssh` is refused like the file itself; read, search, structural search, outlines, hover/code actions, edits and instruction files share `readBoundary`/`resolveTarget` in `workspace/files.ts` | `extensions/codemcp/test/{catalog,files}.test.ts` | holds; check-then-use race on symlinks is documented in code |
| Symlink race | Canonical containment (OS `realpath`, so links, junctions and 8.3 short names resolve) before use; the editor APIs read by URI, so a link swapped in between check and use is not eliminated | `files.ts` comment | residual (low) |
| Exfiltration from shell | Allow-listed environment, output masking, head/tail bounds, approval of the exact command; the user must be able to read the whole command (calls that cannot be shown completely are refused) | `crates/gateway/tests/policy/governance.rs` | mitigated, **not a sandbox** |
| Prompt injection / tool output poisoning | Browser pages, agent output and memories are marked as untrusted data; approvals are bound to the exact arguments and never carry model-written justification; session grants are narrow | `crates/gateway/tests/browsing/browser_http.rs`, `extensions/codemcp/test/intelligence.test.ts` | mitigated (marking and approvals reduce, they do not prevent) |
| Memory contamination | Assistant writes are never verified and confidence is capped; credentials refused; imports unverified; a memory is one line so text cannot forge another header | `crates/memory/tests`, `intelligence.test.ts` | holds |
| Cross-principal task/agent/browser access | Ownership checked in the engine and manager; foreign ids are indistinguishable from unknown ids; task methods honour credential scopes | `crates/agents/tests`, `crates/mcp/tests/dispatch.rs`, `crates/browser/tests` | holds |
| OAuth token theft or replay (wrong audience or issuer, revoked, refresh token or code as bearer, local or Access token on the OAuth origin, OAuth token on other ingresses) | Tokens are random, stored as hashes, bound to issuer and resource, verified before any body is read; refresh rotation with reuse detection; code reuse revokes the grant; the OAuth origin accepts nothing else and no other ingress accepts OAuth tokens | `crates/oauth/tests`, `crates/gateway/tests/ingress/oauth_http.rs` (`mcp_without_a_valid_oauth_token_is_401_before_any_parsing`, `tokens_do_not_cross_ingresses_or_gateways`, `full_flow_scoped_calls_rotation_and_revocation`) | holds |
| Unauthenticated flood of the OAuth endpoints | Rate limiters evict their oldest keys instead of refusing new ones; `/authorize` and `/token` are limited per remote address first and per client second; DCR is keyed on the IPv6 /64; an unused dynamic client lives 1 h and the oldest unused one is evicted when the table is full; one waiting consent per client and at most 6 authorization starts per minute across all clients | `crates/oauth/tests/hardening.rs`, `dcr.rs` |
| Scope drift after reconfiguration | A token and a refresh rotation only ever carry scopes the owner currently offers (`scopes_supported`); narrowing is permanent for that grant | `a_grant_never_keeps_a_scope_the_owner_stopped_offering` |
| Forged or stale OAuth consent | Decision token known only to the gateway and the active window; ids must match; scopes cannot exceed the request; the approving workspace must still be the active one; no window, wrong answer or timeout all deny | `oauth_http.rs` (`forged_wrong_or_denied_consents_never_produce_a_grant`, `authorize_without_an_active_window_is_denied`, `consent_after_a_workspace_switch_is_denied_and_grants_stay_bound`, `simultaneous_pending_consents_are_isolated`) | holds |
| Host header injection / forwarded-header spoofing on the OAuth origin | `Host` must equal the configured public name (or the local name only in development); `X-Forwarded-*` and `Forwarded` are never read; mismatches are refused on every route without echoing the header | `oauth_http.rs` (`host_header_is_enforced_and_forwarded_headers_are_ignored`) | holds |
| Open redirect / reflected content on authorization pages | Redirect URIs must match the client's registration exactly (loopback port excepted); errors before validation are static pages; all text is escaped; strict CSP, `frame-ancestors 'none'`, no scripts; binding cookie is `HttpOnly`, `SameSite=Lax`, per flow | `oauth_http.rs` (`authorize_errors_are_static_pages_and_never_redirect_or_reflect`, `full_flow_scoped_calls_rotation_and_revocation`) | holds |
| Scope escalation through OAuth | A call to a tool outside the token's categories is refused with `403 insufficient_scope` before dispatch (batches included); `tools/list` is filtered; Workspace Trust, permission mode and approvals still apply | `oauth_http.rs` (`full_flow_scoped_calls_rotation_and_revocation`) | holds |
| Grant used against another workspace | Each grant is bound to the workspace identity active at approval; other workspaces get `WorkspaceChanged`. The owner may move a grant to the active workspace on a page that shows the client, its permissions and the workspace; the answer counts only for the exact window, workspace and generation that were asked and for an unchanged grant, nothing but the workspace changes, and a denied or unanswered request is not repeated for a minute | `oauth_http.rs` (`consent_after_a_workspace_switch_is_denied_and_grants_stay_bound`, `a_grant_follows_the_owner_to_another_workspace_only_after_the_owner_approves`, `a_denied_or_repeated_rebind_prompt_keeps_the_grant_on_its_workspace`), `oauth-rebind.test.ts` | holds |
| Unauthenticated loopback endpoint exposed publicly | No-auth mode needs explicit acknowledgement, is runtime-only, refuses while any tunnel or OAuth origin is configured and vice versa, and never applies to the OAuth origin | `oauth_http.rs` (`no_auth_loopback_is_explicit_runtime_only_and_exclusive_with_public_ingresses`) | holds |

## Capabilities: upstream servers and definition files

Upstream MCP servers are third-party code or services, and definition files can come from a repository you did not write.
Everything they supply (tool names, descriptions, schemas, results, rules, prompts) is untrusted data. Adding a
definition never grants a permission.

| Attack | Defence |
| --- | --- |
| A repository adds a server that starts a program | Inert until the owner trusts the exact definition digest, shown with the command or URL; never launched from an untrusted VS Code workspace; any change needs trust again |
| A lower definition takes over when a higher one is removed or disabled | It is not connected until it is trusted again |
| A server shadows a CodeMCP tool or claims to be harmless | Dynamic names are namespaced and routed by a binding table; an upstream tool is `network` whatever its annotations say; only the global scope may lower a category |
| A server changes a tool between approval and execution | The approval, session grant and ticket are bound to the definition and schema digests and the running connection, checked again before the call |
| Secret theft through files, logs or the wrong destination | Files hold references only, plaintext secrets are rejected; values live in SecretStorage and gateway memory, bound to the server they were given for, scrubbed from results and call history; OAuth uses PKCE with issuer, resource and redirect checks |
| SSRF and DNS rebinding | HTTPS, or HTTP to loopback; addresses are pinned at connect; private, link-local and metadata ranges are refused; redirects are checked |
| Resource exhaustion, orphan processes | Bounded sizes, servers, tools, concurrency and time; the whole process tree of a stdio server is killed |
| A retry repeats an effect | A timeout or disconnect after sending is `unknown` and is not retried |
| A composite tool or workflow gains authority | Each step is an ordinary governed call; profiles and agent definitions only narrow |

What remains: a trusted stdio server runs with your rights and is **not sandboxed**; trust covers the definition, not the
code it downloads or the service behind a URL, so pin versions (`integrity` in a lockfile is not verified); callers of one
window share its upstream connections; a model can still be persuaded by injected text. Set
`codemcp.capabilities.enabled` to `false` to close every upstream connection. Decisions, unsupported features and the
risk register are in [Capability infrastructure](../development/capability-infrastructure.md).

## Residual risks

| Risk | Why it remains | What to do |
| --- | --- | --- |
| Private-network filtering | The proxy covers Camoufox only; the deprecated Integrated and installed backends are checked at navigation and at the final address; a session started while `allowPrivateNetwork` was on stays unfiltered until it is closed; a verdict is reused for 5 seconds | Keep `allowPrivateNetwork` off; close sessions after turning it off |
| Browser profile folders | A Camoufox profile folder holds the cookies of the accounts you signed in to; it is protected by the operating system's file permissions only | Do not run untrusted local software on the same account |
| Same-user processes | A process the user runs (for example through an approved command) can read the IPC token file, which is readable by the same user. A connected window id cannot be taken over | Approve only commands you understand |
| Instruction files and skills | Skill bodies and instruction files such as `AGENTS.md` are workspace-controlled by design and are shown to clients | Treat an untrusted repository's instructions as untrusted |
| Extension impersonation | An extension that registers command ids before CodeMCP could receive in-process pairing data only if a bridge command existed; there are none, but the pairing proof stays in the envelope | None required |
| Listener hardening | The loopback and OAuth origin listeners have no connection cap or header timeout (the origin is reached only through the embedded connector); the named-pipe name is predictable, so a process that squats it before the gateway starts could receive a stale token (the endpoint file is written after the pipe is bound) | Keep the local endpoint off unless needed |
| Eval code and Bun provenance | `execute` runs approved code with the user's rights, and the downloaded Bun is verified against GitHub's digest, not a publisher signature | Approve only code you understand; use the `installed` or `pinned` channel, or turn Bun off, if you do not accept the supply-chain decision |
| Tool-argument validation | The workspace host does not re-validate tool arguments against the schema; the gateway does | None |
| Check-then-use on links | Editor APIs read by URI, so a link swapped in between the canonical check and the read is not eliminated | Keep untrusted processes away from the workspace |

## Dependencies and supply chain

- `cargo deny check` (advisories, licences, bans, sources) passes with one documented exception: RUSTSEC-2023-0071 (`rsa`
  0.9, Marvin timing side channel) is a **dev-dependency** used to generate throw-away keys in tests; the shipped verifier uses
  patched `rsa` 0.10 through `jsonwebtoken` and only verifies public-key signatures.
- `pnpm audit --prod` reports nothing. `pnpm audit` reports two moderate `minimatch` advisories inside `@vscode/vsce`
  (packaging tool, not shipped).
- Shipped JavaScript is bundled from first-party sources only (no third-party runtime npm packages). The SBOM
  (`dist-vsix/SBOM.cdx.json`) lists the Rust crates in the shipped binaries with versions and licences.
- Bun is the one program CodeMCP downloads, and only on the host that runs it: official `oven-sh/bun` release, GitHub's published SHA-256 checked against the streamed archive, private storage, never in the VSIX. It can be turned off (`codemcp.assets.autoDownload`, `codemcp.eval.bun.enabled`).
- The browser is never bundled or downloaded: the user installs one. There is no `cloudflared`: the Cloudflare connector is
  built into the gateway and no executable is installed, downloaded or spawned for it. Platform binaries are covered by SHA-256 checksums of the VSIX files; **packages are not signed**.

## Secrets and private data

- Credentials: OpenAI key in SecretStorage and an HTTP header only; Cloudflare tunnel token in SecretStorage and gateway memory
  only (never argv, a child environment, settings or logs); the system bearer token in a user-only state file; managed bearer tokens only as hashes in `tokens.json`. None is written to settings,
  logs, audit records, diagnostics or error messages. Telemetry is off by default; when the owner turns it on it carries codes
  only, never content, paths, arguments, URLs or names, and a support report is read by the owner before it is sent
  ([telemetry and support reports](../guides/telemetry-and-support-reports.md)).
- `scripts/verify-vsix.mjs` scans every file of every VSIX, binaries included, for developer paths, user directories,
  API-key, private-key, JWT patterns and release builds remap build paths.
- The copied diagnostics keep their line structure but drop local paths, URL queries and token-like strings.

## Telegram (opt-in, private chat only)

- Off by default. The gateway only makes outbound HTTPS calls to the Bot API (long polling); no listener, webhook, Mini App or tunnel.
- Only a plain message or button press from a human in their own private chat is accepted. Group, supergroup, channel, business, inline, edited, forwarded, bot-sent and sender-chat updates are dropped before any parsing and never answered.
- Pairing is one bearer code (128 bits, five minutes, one use). A valid code only creates a pending request; a local Approve in an authenticated VS Code window, with a one-shot token bound to that request and that window, creates the account and consumes the code in one SQLite transaction. Deny is scoped to that code and user. Telegram does not reveal a device, IP or OS; none is shown or inferred.
- The bot token lives in SecretStorage and gateway memory only. `telegram.*` administration is reachable only from an authenticated window; it is not a tool, resource or prompt and the eval bridge cannot call it.
- Commands read metadata (no arguments, paths or file content). Two owner-only opt-in capabilities send more: *Decide approvals* sends the exact request being approved, and *Call history* sends recorded call payloads that were masked when they were captured. Effectful capabilities are off by default, role-capped, re-checked at the moment of effect and never run `host.exec` directly. An approval can be allowed from Telegram only when the request is shown completely; otherwise it can only be denied there. The decision is the answer the editor window would have sent, so the permission-mode re-check, session grants and audit are unchanged. Telegram cannot change any setting or the permission mode.
- Bot chats are not end-to-end encrypted: Telegram is an external destination. See [Telegram](../integrations/telegram.md).

## Revocation and deletion

Removing a credential command deletes the secret; disabling a tunnel stops it; "Close All Browser Sessions" ends every
browser session; memory entries can be deleted individually and the memory database is private extension storage that the
user can delete (`docs/reference/storage.md`).

## Reporting

Report suspected vulnerabilities privately as described in [SECURITY.md](../../SECURITY.md) rather than in a public issue.