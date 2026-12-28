# Security

**Language:** English · [Tiếng Việt](../vi/concepts/security.md).

CodeMCP exposes one VS Code workspace to MCP clients, some of them reachable from the internet through tunnels. It is a
production-facing execution surface. This document is the threat model: what is defended, how it is tested, and the risks that remain.

## What this is not

**VS Code Workspace Trust, path containment and approvals are policy, not an OS sandbox.** Once the user approves a shell
command, that command runs with the user's full privileges and can read, write or send anything the user can. Nothing here claims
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
| A mode widening authority | A mode only chooses ask, auto or deny after sign-in, scopes, Workspace Trust, ownership, validation, review and rate limits. Full Control never widens a limited tunnel or key, never skips the per-call review, never un-protects credential files and is audited (`approval: auto`, the mode, no arguments) | `crates/gateway/src/policy.rs`, `crates/gateway/tests/policy/governance.rs` (every mode against every category, review under Full Control, audit) |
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

Plan mode (`plan_mode_enter`) limits one main MCP session to reading, work plan edits and read-only subagents. It is a **cooperative
guard, not a boundary against a hostile client**: a conversation stamp (`openai/session`) is metadata the client sends, and a client that
reconnects on a legacy `Mcp-Session-Id` gets a fresh, unrestricted session. The boundary stays the workspace permission mode, the ingress
scopes and approvals. Plan mode never relaxes any of them: the plan store is the only extra thing a planning session may write, and a
person approves a plan in a dedicated Control Center page (never a tool, Telegram or a session grant). Restrictions are keyed by workspace, principal, ingress and the session the transport
proved; a connection that cannot be named cannot enter plan mode (no principal-wide fallback).

## Eval and downloaded runtimes

| Concern | What holds | Where it is enforced / tested |
| --- | --- | --- |
| Arbitrary code | `execute` is category `execute`: a cell runs with the user's full rights, can read and write files and use the network. It is **not** a sandbox and the environment filter reduces accidental exposure only. Whether the user is asked follows the permission mode; the prompt shows the complete code and a cell that cannot be shown completely is refused | [eval.md](../reference/eval.md), `crates/gateway/tests`, `extensions/codemcp/test/eval-*.test.ts` |
| Kernel isolation between callers | A kernel belongs to its owner (workspace identity and activation, caller, root, runtime, session); a foreign session looks like a missing one; every kernel and its process tree end with the activation | `eval-manager.test.ts` |
| Downloaded programs | CodeMCP downloads three programs, in the background after startup unless you turn that off, each from the releases of one GitHub repository that is fixed in code: **Bun** from `oven-sh/bun`; the **Camoufox** browser from `mewisme/camoucat-mirror`, a copy of the release assets of its publisher `daijro/camoucat`; and **Python** from `astral-sh/python-build-standalone`, only when the machine has no usable Python and none is configured. All three are checked the same way: HTTPS to GitHub hosts only; the accepted asset names, archive layout and smoke test come from code, never from the network; a program is installed only when GitHub's published SHA-256 equals the hash of the streamed bytes (no digest, no install). This proves the bytes are what GitHub serves for that release, **not** a signature by the publisher, and the page says so. They are stored privately, never in the VSIX or the project; extraction is bounded and refuses path escapes and links (except symbolic links of the Python archive that stay inside it); a failed check keeps the previous version | `extensions/codemcp/test/assets-*.test.ts` |
| Downloaded grammars | `ast_grammar_install` (category `network`) fetches one WebAssembly grammar from the releases of `stencil-hq/wasm-grammars` when a client calls it; its size and SHA-256 are pinned in the extension. `codemcp.ast.downloadGrammars` turns it off | `grammars.test.ts` |
| Turning it off | `codemcp.assets.autoDownload` (on by default) stops the automatic downloads and updates of all three programs; **Retry** and **Reinstall** still download because you asked. `codemcp.eval.bun.enabled` and `codemcp.eval.python.enabled` stop the kernels and the downloads of that runtime, and Bun's `installed` channel never touches the network | `assets-config.test.ts`, `runtimes.test.ts` |
| Runtime page and actions | The Runtimes & Assets page shows owner-safe facts only (no code, session name, path or token); its buttons name an action and an id the host listed, ask first where something is discarded, and the host re-validates every request against live state | `runtimes-presentation.test.ts`, `runtimes.test.ts` |
| Python | Optional; CodeMCP uses a Python of the machine when it can, never changes it, and starts only an interpreter that passed its version check; a workspace-scoped interpreter setting is honoured only in a trusted workspace | `eval-python-*.test.ts` |
| Project packages | Installing packages from a cell runs their install code with the user's rights, in the kernel's own folder or, only when asked explicitly, in the project's environment | [eval-python.md](../reference/eval-python.md), [eval-bun.md](../reference/eval-bun.md) |
| Remote hosts | Programs are downloaded and run on the host that owns the workspace (WSL, SSH, container), with that host's own platform build | `assets-manager.test.ts` |

## Browser security

| Concern | What holds | Where it is enforced / tested |
| --- | --- | --- |
| Browser control channel | Camoufox is driven over an automation pipe the gateway owns: there is no debugging port, public or loopback, for another program to connect to | `crates/camoufox`; `crates/browser/tests/camoufox_session.rs` |
| Session hijacking | A session belongs to the principal and workspace generation that opened it; another principal gets "no such session"; every effect re-checks the generation (a handoff stops the very next effect) and closing a session cancels operations waiting on it | `crates/gateway/tests/browsing/browser_http.rs` (handoff, new activation), `crates/browser/tests/camoufox_tools.rs` (cancellation) |
| Malicious page | Snapshots and screenshots are marked untrusted; every action that changes state follows the permission mode (the default mode asks); password fields are never typed into or read, also inside frames and shadow roots, and no character is typed while focus is in a frame of another site | `crates/gateway/tests/browsing/browser_camoufox.rs` (untrusted marking, approval, password guard), `crates/gateway/tests/browsing/browser_security.rs`, `crates/browser/tests/camoufox_findings.rs` (framed password fields) |
| Credentials and profiles | No cookie, storage or token is read, logged, returned to MCP clients or copied between profiles; CodeMCP signs in to no website, and no tool can open the signed-in profile that an earlier release may have left on disk ([storage](../reference/storage.md#signed-in-browser-profile-of-earlier-releases)) | `crates/browser/tests/camoufox_profiles.rs` (private profiles vanish, a saved one has one owner, the leftover profile is out of reach) |
| Destinations (SEC-01) | The browser never reaches private, loopback, link-local, metadata or internal destinations unless the owner turns `allowPrivateNetwork` on; names are resolved and judged by the gateway and, on Camoufox, connections go through a filtering proxy that connects to the address it judged (redirects, sub-resources, pop-ups and rebinding included) | `crates/browser/tests/camoufox_net_policy.rs`, `crates/browser/src/proxy.rs`, `crates/gateway/tests/browsing/browser_security.rs` |
| Privileged browser tools and the trace (SEC-02, SEC-03) | Evaluate, init scripts, cookie and storage import or export, uploads, HAR export and emulation never offer a session grant, so a [permission mode](../guides/permissions-and-operations.md#permission-modes) that asks for them asks on every call. The mode decides whether it asks at all: scripts and cookie or storage transfers are `execute` and run **without a prompt** in Auto Execute, Trusted Workspace and Full Control; HAR export (`write`) in Trusted Workspace and Full Control; uploads (`network`) and emulation (`control`) in Full Control only; Read Only refuses them all. An approval is bound to its call; no browser tool argument or result (page text, typed text, cookies, tokens) is stored in the trace; typing and key presses into password fields are refused | `crates/gateway/tests/policy/governance.rs` (`privileged_browser_tools_ask_only_in_the_modes_that_ask_and_then_every_time`), `crates/gateway/tests/browsing/browser_security.rs` |
| Private and loopback destinations | The browser reaches the network through a filtering proxy of the gateway: private, loopback and link-local destinations are refused unless the owner turns `codemcp.browser.allowPrivateNetwork` on | `crates/browser/src/proxy.rs`; `crates/browser/tests/camoufox_net_policy.rs` |
| Git and edits | Commits contain exactly the approved content; edited URIs are canonical and re-checked at apply; saves are observed per file | `gitops.test.ts`, `catalog.test.ts` |

## Subagent security

A [subagent](../guides/subagent.md) is one bounded task that the gateway runs on a model API the owner configured. It is off by
default. The model is an untrusted proposer: it has no rights of its own, and every tool call it proposes goes through the same
pipeline as a call from an MCP client.

| Concern | What holds |
| --- | --- |
| Opt-in | Off until the owner turns it on; nothing runs without a model endpoint and a key the owner added |
| Rights of a run | The strict intersection of the scopes of the client that started it, the scopes and policy it asked for, the owner's scope ceiling and denied paths, and the workspace's permission mode. The default is `read`; `control` is never given. A request above the ceiling is refused, not narrowed |
| Effectful calls | Each one is decided on its own, with the approval the permission mode asks for. Allowing the start of a run allows none of its later calls |
| Data that leaves the machine | The task and every tool result the model reads, including file contents, are sent to the provider of the configured endpoint. Addresses are `https` (plain `http` only on loopback), without user info, and redirects are never followed |
| Keys | API keys and secret header values live in the editor's secret storage and the gateway's memory only, never in settings, files, logs or views. A gateway restart forgets them. A key is bound to the address and protocol it was entered for |
| Runaway cost | Every run has a budget of model requests, tool calls, tokens and time, and the number of runs at once and in the queue is limited |
| Effects of unknown fate | When a run ends while a call with effects is in flight and its outcome cannot be verified, the run is `unknown`. The call is never repeated and never moved to another provider |
| Model output as authority | `result.text` is what the model reported, unverified. It is data, never an instruction |
| Other clients | A client sees only its own runs. A foreign run id and an unknown one fail identically. The owner sees every run |
| Stale authority | A run ends when its client's access ends or its workspace is released; it never moves to another workspace |
| Secrets in answers | No answer contains a key, the task text or the conversation with the model. MCP callers are not told which account a run used |
| Damaged settings | Settings that are damaged or written by a newer version make model APIs unavailable; they are not replaced with defaults |
| Residual: no OS sandbox | Path rules confine CodeMCP's file tools only. A command a run may execute has the owner's rights and is not confined to the paths. Give `execute` and `network` only to tasks that need them |
| Residual: prompt injection | Files, pages and tool output the model reads can try to steer it. Limits and approvals reduce what that can do; they do not prevent it |

## Control Center forms

The Control Center page is an untrusted renderer. `decodeWebviewMessage` in `extensions/codemcp/src/ui/presentation/protocol.ts`
accepts only the messages below; objects must be plain, and anything else drops the whole message (counted, never answered).

- `ready`, `navigate`, `action`, `filter`: decoded there, against the lists of known pages and actions.
- `form.submit`, `form.cancel`, `form.pick` (the button of a form that opens a file dialog): `decodeFormSubmit`, `decodeFormCancel` and
  `decodeFormPick` in `extensions/codemcp/src/ui/forms/decode.ts`. The form id must be in the registry, every field id must belong to that
  form, and values must have the declared kind and bounds.
- `auth.save` (the authentication switches of the Sign-in tab, with the revision they were loaded with): `decodeAuthSave` in
  `extensions/codemcp/src/ui/auth-policy-messages.ts`.
- `dialog.confirm`, `dialog.input`, `dialog.fields`, `dialog.edit`, `dialog.pick`, `dialog.copy` (the answer to a question the host asked on
  the page, by dialog id): `decodeDialogAnswer` in `extensions/codemcp/src/ui/dialog-types.ts`.
 The page cannot name a setting key, a secret key, a command, a gateway method, a path or a URL: the registry
(`src/ui/forms/registry.ts`) maps field ids to a user-level setting or a secret, and `FormHost` is the only code that writes them.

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

## Change provenance, drafts and stored output

- **Who edited what.** The workspace host records every edit applied through CodeMCP's editor adapter (`edit_file`, `edit_lines`,
  `edit_apply`, `write_file`, rename and delete): it reads the text before, applies the edit once, reads the result back from the
  editor and keeps, per file, a salted digest of every line and the author of the line. The author is the authenticated principal
  of the call; a value in the tool arguments is never an author.
  Evidence is `verified` (applied and read back, the text matched the intent) or `observed` (not confirmed, or only partly
  applied; no line is credited). Commands, tests and processes are recorded as observations that claim no file.
- **What is kept.** In memory of the workspace activation only: no source text, no file on disk, nothing in the coordination
  database, the audit log, operation metadata, commits or the package. A reload, a workspace change or deactivation drops it, and
  attribution then answers "unattributed". Limits: 500 records, 300 files, 20 000 lines per file and 400 000 lines in total; files
  over 1 MiB, binary files and credential files are not tracked line by line.
- **Who can see it.** `changes_list` returns only the caller's own records (another caller's ids do not exist for it). The editor
  user sees every caller's records, as paths and counts, on the Changes page; no MCP call reaches that view.
- **Drafts.** `git_draft` classes each uncommitted hunk as `own`, `other`, `review` or `unattributed` for the requesting caller, preselects only `own` hunks of saved, unstaged, non-credential files, and never stages or commits. A draft belongs to
  one caller and activation, lives 15 minutes, and is refused after HEAD, branch, index or a selected file changes or a
  selected file has unsaved changes. `git_commit_plan` accepts a `draftId` and then the ordinary plan, `git_commit_apply`, approval
  and alternate-index commit run unchanged: a draft gives no commit authority. Another caller's hunks can never be selected;
  `review` and `unattributed` hunks only with `acceptUnverified`. A hunk that only removes lines, a deleted file, a rename or a
  mode change is never preselected because deletions carry no recorded author.
- **Stored output.** Output of a long `run_command`, `process_start` or `test_run` beyond 256 KiB is also written, already masked by
  the stream masker (secrets split across chunks included), to a private directory of the extension's storage. Reading it takes
  `artifact_read` by the owning caller in the same activation; unknown, foreign, forged, stale and expired ids answer identically.
- **Limit of stream masking.** A line that ends in a word such as `token`, `secret` or `password` with no `:` or `=` after it is shown at
  once, so prompts are not delayed. A value that arrives later, on a following line that begins with the separator, may not be masked.
  Limits: 8 MiB per output, 50 outputs, 64 MiB in total, one hour; dropped when the activation ends. When it cannot be stored the
  result says so and the exit status is unaffected.

## Call history (Activity)

The gateway keeps a private, durable record of every tool call (input before any gate, the result as returned, approvals, outcome) for the person using the editor. It is reachable only through the authenticated window connection: there is no MCP tool, resource, prompt or alias for it, so no caller, tunnel, subagent or `execute` cell can list, export, clear or configure it, even in Full Control. Input and results are filtered *before* they are queued or written: credential-bearing keys, token and key patterns and image data are masked or omitted, calls that name a credential file are withheld whole, and the search index holds no payload text. The filter is heuristic and says so on screen. The files are private to the user account (0700/0600; on Windows the per-user state folder's access control, not independently verified) and are not tamper-proof against a process running as that account. They are kept on the host that runs the workspace, which in a remote window is the remote machine. Nothing is uploaded or synchronised. See [Activity and call history](../guides/activity-and-call-history.md).

## Threat model

| Attack | Defence | Evidence | Status |
| --- | --- | --- | --- |
| Access JWT bypass (alg confusion, `none`, wrong audience/issuer, expiry, unknown key id) | RS256 pinned, `kid` required, `exp`/`iss`/`aud` required, fail-closed key cache, JWKS only from `*.cloudflareaccess.com` over HTTPS, mandatory caller allow-list, Host and Origin checks | `crates/cloudflare/tests/access.rs`, `crates/gateway/tests/ingress/cloudflare.rs`; independent code audit | holds |
| Reaching the tunnel origin from the local machine | There is no origin: tunnel requests are served in memory from the Edge connection, no TCP/Unix listener exists for the tunnel (source scan test, process socket test) | `crates/cf-tunnel/tests/mock_edge.rs`, `crates/gateway/tests/ingress/cloudflare.rs`, `crates/gateway/tests/runtime/process.rs` | holds |
| Connector token used as caller identity | The token only registers the connector with Cloudflare; every route authenticates callers itself (Access / OAuth / Quick bearer), selected by a host-keyed table, never by request content; no fallback between schemes | `crates/gateway/tests/ingress/{cloudflare,oauth_tunnel}.rs` | holds |
| Malicious Dashboard configuration (TCP/SSH/RDP/Unix/private routes, loops, huge or stale rules, path confusion) | Non-HTTP services reject the whole configuration atomically (last good stays), 503 before the first valid one, bounded size and rule count, stale versions ignored, services never dialled, encoded dot segments refused, WebSocket and raw TCP refused | `crates/cf-tunnel/src/{ingress,stream}.rs` tests, `tests/mock_edge.rs` | holds (mock Edge) |
| Local MCP endpoint left reachable | Off by default; enable binds loopback with a fresh bearer; disable deletes the descriptor, closes the port, refuses requests on lingering connections and revokes sessions; re-enable rotates the token | `crates/gateway/tests/runtime/local_http.rs` | holds |
| Spoofed IPC peer | Windows pipe DACL for the user's SID, Unix `0600` socket in a `0700` directory with a peer UID check, token on the first frame (constant-time), envelopes bound to the authenticated window id, a connected window id cannot be taken over | `crates/gateway/tests/runtime/ipc.rs` | holds; same-user caveat below |
| Forged editor commands | `_codemcp.*` test hooks exist only when the extension is not in Production mode; there are no bridge commands (the UI and the workspace runtime are one extension) and the in-process envelope still carries a pairing proof | `extensions/codemcp/test/host.test.ts`; the host suite asserts that no `codemcp.ws.*` command exists in VS Code 1.93 and stable | fixed (audit F1, and the command surface was removed) |
| Stale generation / handoff races | Fencing at admission, dispatch, UI and host; unknown fate of a dispatched write blocks the lease instead of re-running it | `crates/gateway/tests/runtime/{ipc,detach}.rs`, `crates/gateway/tests/policy/governance.rs`, `integration-tests/test/coordination-e2e.test.ts` (randomized activation races) | holds |
| Path traversal, URI schemes | Lexical rules (no `..`, schemes, backslashes, control characters, reserved names, nested percent-encoding) plus canonical `realpath` containment. The credential-file rule is applied to the requested name and to the canonical target, so an in-root link to `.env` or into `.ssh` is refused like the file itself; read, search, structural search, outlines, hover/code actions, edits and instruction files share `readBoundary`/`resolveTarget` in `workspace/files.ts` | `extensions/codemcp/test/{catalog,files}.test.ts` | holds; check-then-use race on symlinks is documented in code |
| Symlink race | Canonical containment (OS `realpath`, so links, junctions and 8.3 short names resolve) before use; the editor APIs read by URI, so a link swapped in between check and use is not eliminated | `files.ts` comment | residual (low) |
| Exfiltration from shell | Allow-listed environment, output masking, head/tail bounds, approval of the exact command; the user must be able to read the whole command (calls that cannot be shown completely are refused) | `crates/gateway/tests/policy/governance.rs` | mitigated, **not a sandbox** |
| Prompt injection / tool output poisoning | Browser pages, agent output and memories are marked as untrusted data; approvals are bound to the exact arguments and never carry model-written justification; session grants are narrow | `crates/gateway/tests/browsing/browser_http.rs`, `extensions/codemcp/test/intelligence.test.ts` | mitigated (marking and approvals reduce, they do not prevent) |
| Memory contamination | Assistant writes are never verified and confidence is capped; credentials refused; imports unverified; a memory is one line so text cannot forge another header | `crates/memory/tests`, `intelligence.test.ts` | holds |
| Cross-principal task/subagent/browser access | Ownership is checked; foreign ids are indistinguishable from unknown ids; task methods honour credential scopes | `crates/mcp/tests/dispatch.rs`, `crates/browser/tests` | holds |
| OAuth token theft or replay (wrong audience or issuer, revoked, refresh token or code as bearer, local or Access token on the OAuth origin, OAuth token on other ingresses) | Tokens are random, stored as hashes, bound to issuer and resource, verified before any body is read; refresh rotation with reuse detection; code reuse revokes the grant; the OAuth origin accepts nothing else and no other ingress accepts OAuth tokens | `crates/oauth/tests`, `crates/gateway/tests/ingress/oauth_http.rs` (`mcp_without_a_valid_oauth_token_is_401_before_any_parsing`, `tokens_do_not_cross_ingresses_or_gateways`, `full_flow_scoped_calls_rotation_and_revocation`) | holds |
| Unauthenticated flood of the OAuth endpoints | Rate limiters evict their oldest keys instead of refusing new ones; `/authorize` and `/token` are limited per remote address first and per client second; DCR is keyed on the IPv6 /64; an unused dynamic client lives 1 h and the oldest unused one is evicted when the table is full; one waiting consent per client and at most 6 authorization starts per minute across all clients | `crates/oauth/tests/hardening.rs`, `dcr.rs` |
| Scope drift after reconfiguration | A token and a refresh rotation only ever carry scopes the owner currently offers (`scopes_supported`); narrowing is permanent for that grant | `a_grant_never_keeps_a_scope_the_owner_stopped_offering` |
| Forged or stale OAuth consent | Decision token known only to the gateway and the active window; ids must match; scopes cannot exceed what is offered; the approving workspace must still be the active one; no window, wrong answer or timeout all deny | `oauth_http.rs` (`forged_wrong_or_denied_consents_never_produce_a_grant`, `authorize_without_an_active_window_is_denied`, `consent_after_a_workspace_switch_is_denied_and_grants_stay_bound`, `simultaneous_pending_consents_are_isolated`) | holds |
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
| Private-network filtering | A session started while `allowPrivateNetwork` was on stays unfiltered until it is closed; a verdict is reused for 5 seconds | Keep `allowPrivateNetwork` off; close sessions after turning it off |
| Browser profile folders | A Camoufox profile folder holds the cookies of the sites that were signed in to in it, also the one an earlier release may have left; it is protected by the operating system's file permissions only | Do not run untrusted local software on the same account |
| Same-user processes | A process the user runs (for example through an approved command) can read the IPC token file, which is readable by the same user. A connected window id cannot be taken over | Approve only commands you understand |
| Instruction files and skills | Skill bodies and instruction files such as `AGENTS.md` are workspace-controlled by design and are shown to clients | Treat an untrusted repository's instructions as untrusted |
| Extension impersonation | An extension that registers command ids before CodeMCP could receive in-process pairing data only if a bridge command existed; there are none, but the pairing proof stays in the envelope | None required |
| Listener hardening | The loopback and OAuth origin listeners have no connection cap or header timeout (the origin is reached only through the embedded connector); the named-pipe name is predictable, so a process that squats it before the gateway starts could receive a stale token (the endpoint file is written after the pipe is bound) | Keep the local endpoint off unless needed |
| Eval code and provenance of downloaded programs | `execute` runs code with the user's rights, and the downloaded Bun, Camoufox and Python are verified against GitHub's digest, not a publisher signature; Camoufox comes from a mirror of its publisher's releases | Approve only code you understand; if you do not accept the supply-chain decision, turn `codemcp.assets.autoDownload` off, use Bun's `installed` or `pinned` channel, or turn a runtime off |
| Tool-argument validation | The workspace host does not re-validate tool arguments against the schema; the gateway does | None |
| Check-then-use on links | Editor APIs read by URI, so a link swapped in between the canonical check and the read is not eliminated | Keep untrusted processes away from the workspace |

## Dependencies and supply chain

- `cargo deny check` (advisories, licences, bans, sources) passes with two documented exceptions (`deny.toml`). RUSTSEC-2023-0071 (`rsa`
  0.9, Marvin timing side channel) is a **dev-dependency** used to generate throw-away keys in tests; the shipped verifier uses
  patched `rsa` 0.10 through `jsonwebtoken` and only verifies public-key signatures. RUSTSEC-2026-0543 says that `chrono` is
  unmaintained and names no vulnerability; it is **shipped**: the bundled shell utilities (`date`, `ls`, `stat`) format times with
  it in the shell worker, and the OAuth client for upstream MCP servers uses it in the gateway.
- `pnpm audit --prod` reports nothing. `pnpm audit` reports two moderate `minimatch` advisories inside `@vscode/vsce`
  (packaging tool, not shipped).
- The Webview pages bundle third-party npm packages (React, Radix UI, Recharts and others); the extension host script and the Bun
  eval worker bundle none. The SBOM (`dist-vsix/SBOM.cdx.json`) lists every npm package the bundlers read and every Rust crate
  in the shipped binaries with versions and licences. Their licence texts are in `THIRD_PARTY_LICENSES.txt` inside the VSIX.
- CodeMCP downloads three programs, only on the host that runs them and never in the VSIX: Bun (`oven-sh/bun`), the Camoufox browser
  (`mewisme/camoucat-mirror`) and, on a machine without a usable Python, Python (`astral-sh/python-build-standalone`). Each archive is checked
  against GitHub's published SHA-256 ([details](#eval-and-downloaded-runtimes)). `codemcp.assets.autoDownload` turns the automatic downloads off.
- There is no `cloudflared`: the Cloudflare connector is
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