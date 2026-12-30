# Tools, approvals and security model

**Language:** English · [Tiếng Việt](../vi/reference/tools.md).

Names, schemas and categories are defined once, in `crates/gateway/src/tools.rs`. The workspace host
(`extensions/codemcp/src/workspace/catalog.ts`) implements exactly that list (a test fails on any drift). A tool that is not
listed does not exist; nothing reports success without doing the work.

## Catalogue

This is the catalogue of native tools. By default the gateway runs in [code mode](mcp-modes.md): MCP clients see only `search`
(read-only discovery over this catalogue) and `execute` (run code, or call one of these tools with `action: "call"`). In direct
mode every tool below is public. Either way the approval, category and scope rules below apply to the tool that is called.

| Tool | Category | Approval | Notes |
| --- | --- | --- | --- |
| `workspace_info` | read | no | roots, trust, remote, generation; works in an untrusted workspace |
| `read_file` | read | no | unsaved editor text preferred; `version` for open documents; a document without unsaved changes that is older than the disk is read from the disk; `revision` (of the text without a byte order mark, the same open or closed), `lineCount`, `lossy` for a file that is not UTF-8, line ranges, paging cursors and optional `outline`; one call returns at most 512 KiB, and less when the text needs many escapes or anchors |
| `list_files` | read | no | glob via the editor's `findFiles`; `node_modules` and VCS folders excluded |
| `search_text` | read | no | literal/regex, one line at a time (a literal query with a line break is refused); unsaved buffers searched; binaries and files over 1 MiB skipped; `filesTruncated` when the glob holds more than the 5000 files searched |
| `get_diagnostics` | read | no | `languages.getDiagnostics`, roots only |
| `problem_trace` | read | no | one problem with its code, definitions, references, uncommitted diff and last editor. `id` (from a copied prompt), or `path` + `line`, or nothing to list; `stillPresent` says whether the editor still reports it; unreadable parts are named in `missing`. A stack frame whose path is not a file is matched to the one workspace file of that name (JVM frames also by package), marked `matched: "name"`; two candidates match nothing. See [Problem prompts](../guides/editor-ui.md#problem-prompts) |
| `find_symbols`, `go_to_definition`, `find_references`, `find_implementations` | read | no | the editor's language providers; locations outside the roots are counted, never returned |
| `document_symbols`, `hover`, `code_actions` | read | no | provider output (hover text capped at 4000 characters); `document_symbols` and `read_file` outlines fall back to the bundled grammar (`ast:<language>`), which also lists what include guards, namespaces and modules contain; code actions are listed, never applied |
| `ast_search` | read | no | structural search with `$A`/`$$A` metavariables over 57 languages (18 built in, 39 on demand); unsaved buffers searched; files whose grammar is missing are listed in `missingGrammars`, syntax-error files are counted; `filesTruncated` when the glob holds more than the 2000 files searched |
| `ast_grammars` | read | no | grammar state of every language: linked, installed, notInstalled, invalid (fails its pinned checksum); downloads nothing |
| `ast_grammar_install` | network | yes | downloads one pinned WebAssembly grammar from stencil-hq/wasm-grammars into the extension's private storage on the parsing host, verifies size and SHA-256, installs atomically; needs setting `codemcp.ast.downloadGrammars`; no project data is sent |
| `git_status`, `git_diff`, `git_log` | read | no | fixed read-only `git` options, no pager/external diff/textconv, validated pathspecs after `--`. In a folder of a larger repository only that folder is shown, with paths relative to it. `git_diff` names changed credential files in `withheld` without showing them and masks text that looks like a secret |
| `git_hunks` | read | no | changed files and hunks with stable ids (against HEAD, the index or the staged set), untracked files, the paths the user staged, files with unsaved editor text (`unsaved`, not part of the diff) and the repository snapshot; renames appear as delete plus add; a file whose name the tools cannot take is listed with `selectable: false`; the first 500 untracked files are named and `untrackedTotal` counts all |
| `git_show` | read | no | one commit with a bounded patch; revision arguments that look like options, ranges and ids that are not a commit are refused; credential files are named in `withheld`, not shown, and text that looks like a secret is masked |
| `git_conflicts`, `git_resolve_preview` | read | no | unmerged files with the kind of conflict (both modified, both added, added or deleted by one side, both deleted), which sides exist and every conflict region with its three texts; a resolution of one region becomes an edit proposal that `edit_apply` applies, so the other regions and files stay untouched |
| `git_draft` | read | no | a short-lived draft of the uncommitted changes CodeMCP verifiably made for this caller. Each hunk is `own`, `other` (another caller), `review` (mixed authors) or `unattributed` (no verified record: user, command or earlier-session edits). Only `own` hunks of saved, unstaged, non-credential files are preselected; `select` can add `review` or `unattributed` hunks only with `acceptUnverified`, and never another caller's. Stale after any change of HEAD, branch, index or a file it can commit. It holds at most 300 changed files; `filesOmitted` counts the rest. Writes nothing to the repository, stages and commits nothing |
| `artifact_read` | read | no | a page (at most 64 KiB, `nextOffset` until `eof`) of the complete masked output of one of your long `run_command`, `process_start` or `test_run` runs, when the result said the output was truncated and named an `artifactId`. Output that fits inline (256 KiB) is never stored. Stored under the extension's private storage, capped at 8 MiB per output, 50 outputs and 64 MiB in total, kept for an hour and dropped when the workspace activation ends; unknown, foreign and expired ids answer identically |
| `changes_list` | read | no | the edits CodeMCP applied for this caller in this workspace activation: operation, tool, files with before and after revisions, added and removed line counts, unsaved state and evidence (`verified` = applied and read back from the editor, `observed` = not confirmed). Binary files and directories are listed without revisions and line counts. No source text; other callers' edits are not visible |
| `git_commit_plan` | read | no | validates proposed commits against the repository: message form and fit to the changed files, no plan or progress wording, existing hunks, no file claimed twice, no credential, build-output or local-state file, nothing the user staged unless `includeStaged` (and then no hunk selection that the staged version would undo), no file with unsaved editor text, dependency order, no detached HEAD or merge in progress; stages nothing. With `draftId` and `message` it plans one commit from a `git_draft` selection instead of a group list |
| `git_commit_apply` | write | per permission mode (asked in Ask for Approval and Auto Execute, automatic in Trusted Workspace and Full Control, denied in Read Only) | builds each commit in an alternate index that starts at HEAD (the user's staged changes never join a commit and stay staged, except for files planned with `includeStaged`), stages exactly the content computed at plan time, rechecks HEAD, branch and index before every commit, runs the user's hooks, verifies parent and changed paths, and reports the commits that exist if it stops; never pushes, amends, resets, retries or switches branches |
| `edit_file` | write | yes | exact-match edits as one `WorkspaceEdit`; `expectedVersion` and `expectedRevision` refuse stale edits; `save` optional; new text takes the file's line endings. Like every edit tool it refuses a file that is not UTF-8 and one whose newer text on disk the editor has not loaded, and reports `revisionAfter` and, when saving changed more than the edit, `changedOnSave` |
| `edit_lines` | write | yes | edits by `LINE#HASH` anchors from `read_file` with `anchors`; any stale anchor refuses the whole edit and returns current anchors; an anchor cannot tell lines with the same text apart, so pass `expectedRevision` for those; CRLF and final newline preserved; optional `expectedRevision`/`expectedVersion`; goes through the editor |
| `lsp_rename`, `ast_rewrite` | read | no | preview only: return an edit proposal (files, edit counts, unified diffs); nothing changes. `ast_rewrite` reports `truncated` and `filesTruncated` when the proposal does not cover every match, and `skippedFiles` for files of the glob it may not or cannot use. Long diffs are cut or left out (`diffTruncated`); `codemcp://proposals/<id>` has them complete |
| `edit_apply` | write | yes, every time | applies a proposal as one all-or-nothing editor change; refused when any file or unsaved buffer changed since the preview, or when the proposal belongs to another caller or activation; proposals expire after 10 minutes |
| `write_file` | write | yes | create, or replace with `overwrite`; open documents honour `expectedVersion`, and one with unsaved changes is replaced only with it |
| `delete_path` | write | yes | files go to the trash when the host has one; directories are deleted permanently (the prompt says so) and need `recursive` when non-empty; `.ssh`, `.gnupg`, `.aws` and `.git` are refused |
| `rename_path` | write | yes | same root, destination must not exist (a change of letter case only is allowed); `dirty` says that unsaved text remains in the editor; `.ssh`, `.gnupg`, `.aws` and `.git` are refused, and so is moving something out of `.git` |
| `process_start` | execute | yes | background command in a visible terminal; returns `processId` at once; same review and exact-command grant as `run_command`; at most 8 running over all callers |
| `process_status`, `process_output`, `process_list` | read | no | state (running, exited, timed_out, cancelled, unknown), exit code, output paged by absolute offset (last 512 KiB kept, secrets masked); only the starting caller in the same activation can see a process; a subagent run sees only the ones it started, and the client that started the run sees those too |
| `process_cancel` | control | no | stops the whole tree; `cancel` is requested, signal_sent, then confirmed once the process has exited, or unknown when termination cannot be confirmed; with `callId` instead of `processId` it stops a call of yours that returned `running` |
| `test_discover` | read | no | detects npm, cargo, go and pytest entry points from project files; runs nothing |
| `test_run` | execute | yes | runs a test command; with `report` {junit or tap, path} results come from that file only if the command wrote it during this run (old, missing, unparseable and contradicting reports are named); otherwise the exit status; `wait:false`, `rerunOf` baseline |
| `test_status`, `test_failures` | read | no | run state with counts and result source; failed cases with messages, or the output tail when no report exists; every case of a report is counted, and a `note` says when a large one was cut (at most 5000 failed and 5000 other cases are kept) |
| `test_cancel` | control | no | same cancellation states as `process_cancel` |
| `debug_sessions`, `debug_breakpoints` | read | no | the editor's public Debug API: sessions with origin (codemcp or user), whether this client may drive them and the adapter capabilities reported at `initialize`; source breakpoints in the roots |
| `debug_launch` | execute | yes, every time | starts a session from a launch.json name or an inline configuration; the configuration is shown in full; only sessions of this launch become the client's, also when a `preLaunchTask` outlasts the call |
| `debug_adopt` | control | yes, every time | lets this client drive a session the user started; one caller, one activation; sessions of the user are otherwise refused |
| `debug_control`, `debug_inspect` | control, read | control: yes (grantable per session) | continue, pause, step, terminate; threads, stack, scopes, variables (masked and bounded); adapters that refuse a request are reported as unsupported |
| `debug_evaluate` | execute | yes, every time | evaluates inside the debuggee and can change its state |
| `debug_breakpoint_add`, `debug_breakpoint_remove` | control | yes, every time with a `condition` or `logMessage` | the prompt shows the condition and log message, which the debuggee evaluates; removal only touches breakpoints this client added; credential files cannot hold breakpoints |
| `skill_list`, `skill_read` | read | no | see [intelligence.md](../guides/memory-and-skills.md): precedence, progressive disclosure |
| `project_context` | read | no | attributed, budgeted, secret-masked sections from editor sources and memory rules (user-verified `instruction` and `preference` entries) |
| `memory_search`, `memory_list` | read | no | private per-workspace memory with provenance |
| `memory_save`, `memory_update`, `memory_delete` | write | yes | MCP-written memory is an unverified assistant claim. A session grant covers one scope and kind (`memory_save`) or one memory (`memory_update`); every `memory_delete` asks |
| `learn` | write | yes | saves a lesson as an `instruction` note (an unverified assistant claim); `project_context` lists it under the `memory` source as a hint, and only a note the user verified in Manage Memory is listed as a rule |
| `run_command` | execute | yes | visible `CodeMCP:` terminal; real exit code; timeout/cancel kill the process tree. A call still running 45 seconds after it arrived returns `running` with a `callId` and goes on (`wait` action `call`) |
| `execute` | execute | yes | **arbitrary code, not a sandbox**: runs a Python (`py`) or Bun (`js`, `ts`) cell in a retained kernel started in a workspace root with an allow-list environment; the prompt shows the runtime and the complete code (a cell that cannot be shown completely is refused); globals persist per caller, root, runtime and `sessionId`; code in a cell can call other tools only through the capability bridge, where each call is a child of the `execute` operation that is approved separately (the `execute` approval never covers it) and `execute` itself cannot be called from a cell; see [Eval](eval.md#calling-codemcp-tools-from-a-cell) |
| `execute_sessions`, `execute_status` | read | no | the caller's own kernels (no code, no paths), the state, version and limits of each runtime, and with `jobId` one background job and its result |
| `execute_interrupt`, `execute_reset` | control | no | stop the running cell of (or, with `jobId`, a background job of), or discard the globals of, one of the caller's own sessions; stopping one's own work never asks, and reports `ended`, `killed`, `survivors` or `unknown` |
| `plan_list`, `plan_read`, `plan_history`, `plan_status`, `plan_lint`, `plan_implement_prompt` | read | no | work plans of the active workspace: list, one revision with its ledger (exact bytes, paged), history, `Locked / Open / Next` line, lint, and the implement prompt of an approved plan |
| `plan_create`, `plan_update`, `plan_patch`, `plan_ledger_update`, `plan_comment`, `plan_withdraw`, `plan_archive`, `plan_restore` | write | no | edit the private plan store only (never the project); every change is a new immutable revision or ledger version, with `expectedRevision` / `expectedLedgerVersion` compare-and-swap |
| `plan_submit` | control | no | marks the latest revision and ledger for review after lint finds no errors; it approves nothing: a person approves in the Control Center (Plans) |
| `plan_progress`, `plan_complete` | write | no | record progress on an approved plan; refused while the session is in plan mode; completion is an attestation |
| `plan_delete` | write | yes, every time | deletes a never-approved plan |
| `plan_mode_enter` | control | no | limits this one session to reads, work plan tools and read-only subagents; see [Plan mode](#plan-mode) |

Deferred (not in the catalogue): skill installer. The browser tools are described in [Browser tools](#browser-tools) and the subagent tools in [Subagent tools](#subagent-tools).

## Plan mode

`plan_mode_enter` restricts **one main MCP session**, not the workspace. While it is on, that session may read, edit work plans
and start [subagents](#subagent-tools) with the `read` scope only (`scopes` omitted or `["read"]`); every other call that writes, deletes,
executes or uses the network, and `plan_progress` / `plan_complete`, is refused. The other `subagent_*` tools work as usual. Other sessions and subagent runs of the same principal and
workspace keep their rights, nothing running is waited for or stopped, and the workspace permission mode is unchanged. Only the owner
ends plan mode (Control Center, Plans); it also ends when the session has been idle too long (24 hours for a conversation-stamped
remote session, 1 hour for an `Mcp-Session-Id` session; the first result afterwards carries `planMode: "expired"`). Plan mode belongs to
the workspace it was entered in: after a switch to another workspace, or when folders are added or removed, the same session is not restricted there. Its
first result there carries `planMode: "otherWorkspace"`; call `plan_mode_enter` again to go on planning. A client that
does not identify its conversation gets `UnsupportedCapability`.

A work plan is workspace-owned: Markdown revisions and ledger versions are immutable, a person approves one exact revision in the
Control Center (never through a tool, Telegram or a session grant), and progress is recorded against that approved revision.
Plan mode is a **cooperative guard**, not a security boundary: see [Security](../concepts/security.md#plan-mode).

## Browser tools

The `browser_*` tools drive **Camoufox** (a privacy-hardened Firefox) over its Juggler pipe, in a window on the user's computer, from the gateway itself. There is no second browser server, no Node, Python or Playwright runtime and no fallback to another browser: when Camoufox is not provisioned every tool answers `UnsupportedCapability` with the reason. Ids are never mixed up: `sessionId` (one browser process), `tabId` (a page inside it, `t1`, `t2`, ...) and `profileId` (opaque, where cookies and storage live).

| Tool | Camofox contract | Category | Asks | Notes |
| --- | --- | --- | --- | --- |
| `browser_open` | `create_tab` (new session) | network | yes | `profileId`, `headless`, `mainWorld`; a private profile and no window by default |
| `browser_new_tab` | `create_tab` (existing session) | network | yes | same window, same storage; 10 tabs at most |
| `browser_navigate` | `navigate` | network | yes | `url`, or `macro` (13 search macros) with `query`; `tabId` |
| `browser_snapshot` | `snapshot` | read | no | text paged by `offset`, refs, table ids, optional element boxes |
| `browser_click` | `click` | control | yes | one of `ref`, `selector`, `coordinates`; `expectedRole`, `expectedName` |
| `browser_type` | `type` | control | yes | `ref` or `selector`; password fields refused |
| `browser_upload` | `upload` | network | yes | plain file names from the uploads folder; the file chooser is intercepted, never shown |
| `browser_scroll`, `browser_mouse_wheel`, `browser_drag`, `browser_press`, `browser_select`, `browser_viewport`, `browser_wait`, `browser_activate`, `browser_back`, `browser_forward`, `browser_refresh` | same names | control | yes | real input events (see the limits below) |
| `browser_screenshot` | `screenshot` | read | no | viewport or `fullPage`; a JPEG when the PNG is too large for a result |
| `browser_close_tab`, `browser_close` | `close_tab` / session close | control | no | stopping one's own work never asks; the last tab of a session stays |
| `browser_list_tabs` | `list_tabs` | read | no | |
| `browser_ax`, `browser_actionables`, `browser_table_rows`, `browser_links`, `browser_images`, `browser_extract` | same names | read | no | bounded; `browser_extract` reads `x-ref` properties of a schema; the image bytes of one `browser_images` answer are at most 614400 together |
| `browser_evaluate`, `browser_init_script` | `evaluate`, `init_script` | execute | yes, never for the session | the complete script is shown (3000 characters at most); isolated world by default |
| `browser_export_storage_state` | `export_storage_state` | execute | yes, never for the session | writes a file in the exports folder; the result has counts only |
| `browser_import_cookies` | `import_cookies` | execute | yes, never for the session | reads a Netscape file by name from the cookies folder; the result has counts and domains only |
| `browser_import_local_storage` | `import_local_storage` | execute | yes, never for the session | the prompt lists origins and item names, never values; an origin that redirects to another one is refused and nothing is written |
| `browser_list` | (legacy) | read | no | sessions with tabs and profiles, and the saved profiles granted to the caller |
| `browser_console`, `browser_network`, `browser_downloads` | (extension) | read | no | event rings: console, errors, dialogs; requests without query strings or credential headers; blocked downloads |
| `browser_dialog` | (extension) | control | yes | how dialogs are answered (a dialog never blocks the page) |
| `browser_emulate` | (extension) | control | yes | colour scheme, reduced motion, media, time zone, locale (geolocation is not offered, see the limits) |
| `browser_export_har` | (extension) | write | yes | HAR 1.2 of the tab's recorded requests written to the exports folder; no query strings, cookies or credential headers |

Every call is bound to the caller, the workspace generation, the session and the tab, is fenced again before each side effect, is cancelled when the session closes and returns bounded output. Page content is untrusted: results start with an `[UNTRUSTED WEB CONTENT ...]` notice and structured results carry `untrusted: true`. Element references are bound to one tab and one snapshot: reference numbers continue across snapshots, a snapshot, `browser_actionables`, a navigation or a reload makes older references fail with "take a new browser_snapshot". Only `http` and `https` URLs without credentials are accepted.

**Profiles.** `tool-persisted` profiles are created by the user (`profiles.create`) and usable by `browser_open` only for a client the user granted (`profiles.grant`); `tool-private` profiles are the default and are deleted when the session ends or, after a crash, at the next start. A durable profile has one live owner across all windows (an operating-system file lock that dies with its holder). Revoking a grant closes the sessions that used it. A profile's headless or headed default can be changed by the user; it applies at the next launch (`restart` closes live sessions, losing their open pages). No tool can open the signed-in profile that an earlier release may have left on disk, and `browser_list` lists only profiles granted to the caller. The owner methods `profiles.list`, `profiles.create`, `profiles.delete`, `profiles.grant`, `profiles.revoke`, `profiles.setMode` and `browser.sessions` are window-only; they carry ids, labels and counts, never paths or secrets, and every change is audited.

**Artifact folders.** Files and credentials cross only through host folders under the state directory, `browser-artifacts/uploads`, `cookies` and `exports`, in which the tools name plain files (no paths, no links, size limits). Exports are written once, never overwritten, and are not returned to the model or recorded in traces; the arguments of the credential tools and of the script tools are kept out of traces.

**Limits and blockers** (each verified against Camoufox 152.0.4-beta.30 unless stated):

- *Tabs are windows.* Juggler has no in-window tab call: `Browser.newPage` opens a new window (`TargetRegistry._newPageInternal`). Tab ids, listing, activation (`Page.bringToFront`) and closing (`Page.close`) work as tabs do; a headed user sees one window per tab. A page the site opens itself (a link with `target=_blank`, `window.open`) becomes a tab of the session too: the click names it in `openedTabs`, it counts towards the 10 tabs, and one beyond them is closed.
- *`browser_press` is single keys.* `Page.dispatchKeyEvent` has no modifiers field, so chords such as Ctrl+A cannot be sent. Named keys, function keys and characters work.
- *`browser_select` is script-made.* No Juggler call drives a native select popup, so the option is set on the element and `input`/`change` are dispatched (not "trusted" events).
- *`browser_init_script` runs before the document exists* (`Page.setInitScripts` evaluates at global-object creation), so it can define globals and hooks but not touch the DOM.
- *Main world needs an opt-in.* The default world is a sandbox that sees the DOM but not variables the page defined. `mainWorld` starts the browser with `allowMainWorld` and runs scripts through the `mw:` escape hatch (`Runtime.callFunction` replaying Playwright's utility-script shape): synchronous expressions with JSON results only, and the page can observe them.
- *Top document only.* Snapshots, refs, clicks and extraction do not enter iframes.
- *Downloads are blocked and reported.* Every context is created with download behaviour `cancel`, so nothing a page serves lands in a person's folders; `browser_downloads` lists name and state only. Saving a download needs a credential-aware artifact contract that is not provided.
- *`browser_extract` is deterministic:* properties name refs with `x-ref` (string, number, integer, boolean); there is no model-based extraction. A number is read only when the name holds exactly one, with its currency or unit ignored: a range, `5 of 10` or a date gives null, and `integer` gives null for a value with a fraction. A single point is a decimal point; a single comma groups digits when exactly three follow (`1,234`) and is a decimal comma otherwise (`12,50`).
- *Recorded headers carry no query.* `browser_network` and `browser_export_har` leave out credential headers, and cut the query and fragment from the addresses in the others (`location`, `content-location`, `referer`, `refresh`, `link` and any header that is an address).
- *Not ported:* the REST-only features of Camofox (tab groups and stats, YouTube transcript, SERP fallbacks, plugins, telemetry) are not part of the 31 tool contracts and have no designed, bounded model-facing contract here. Request interception (`Network.setRequestInterception`) exists in Juggler but has no bounded, approvable tool contract here; network observation is read-only (`browser_network`, `browser_export_har`). WebSocket and worker events are recorded internally (`observe.rs`) and are not yet a tool.
- *Geolocation is not offered.* With the `geo` permission granted and `Browser.setGeolocationOverride` set, `navigator.geolocation.getCurrentPosition` called from the isolated world neither resolved nor failed within its timeout on Camoufox 152.0.4-beta.30; Camoufox spoofs location through its launch configuration (`geolocation:*` keys), which a per-session tool cannot change.
- *Destinations (SEC-01).* Private, loopback, link-local (the cloud metadata address 169.254.169.254 included), carrier-grade-NAT, unique-local, multicast and unspecified addresses, `localhost`, `*.localhost` and internal names (`*.local`, `*.internal`, single-label names) are refused by default, in every spelling (decimal, octal and hexadecimal IPv4, IPv4-mapped IPv6). Only the owner can lift this, with `allowPrivateNetwork` on the owner method `browser.configure` (default off; no `browser_*` argument can set it). A host name is resolved by the gateway and EVERY address must be public. On Camoufox, each session is pointed at a filtering proxy inside the gateway (loopback, ephemeral port) that resolves names itself and connects to the exact address it judged, so navigations, redirect hops, sub-resources, pop-ups and WebSockets are all judged and the browser never resolves a name of its own; that closes DNS rebinding. The address a page ends on (`location.href`) is also judged again and a page that landed on a private address is blanked and refused. Remaining limits: a session started while the switch was on has no proxy and keeps none when the switch is turned off later (navigation checks are live, requests are not), so close sessions after turning it off; sessions with `allowed_origins` (provider sessions) keep their exact-origin rule instead; a verdict is reused for 5 seconds. Measured by `crates/browser/tests/camoufox_net_policy.rs`, the proxy tests in `crates/browser/src/proxy.rs` and `crates/gateway/tests/browsing/browser_security.rs`.

## Approval flow

Effectful tools (write, execute, network, control) follow the **permission mode** of the workspace (default: Ask for Approval;
see [operations.md](../guides/permissions-and-operations.md)): *ask* shows the prompt below in the window that holds the active workspace, *auto* runs
without a prompt, *deny* refuses before anything runs. Reads never ask. The mode decides only that step: sign-in, scopes,
Workspace Trust, ownership, argument validation, the per-call review (a command or diff that cannot be shown completely is still
refused), rate limits and the audit trail apply in every mode, and stopping one's own work never asks.

| Mode | Read | Write | Execute | Network | Control |
| --- | --- | --- | --- | --- | --- |
| Read Only | allow | deny | deny | deny | deny |
| Ask for Approval (default) | allow | ask | ask | ask | ask |
| Auto Execute | allow | ask | auto | ask | ask |
| Trusted Workspace | allow | auto | auto | ask | ask |
| Full Control | allow | auto | auto | auto | auto |

When the answer is *ask*:

* The gateway builds the prompt: action, category, **principal and ingress** (`local-http`, `openai-tunnel`,
  `cloudflare-*`), workspace and remote host, the exact paths or command, and a request fingerprint
  (SHA-256 of principal, tool, canonical arguments, workspace identity, generation and operation id).
* The window must echo `approvalId` and fingerprint; a mismatch (changed command, other prompt) is a denial.
* Choices: **Allow once**, **Allow for session** (same principal, tool, workspace identity and generation, so a handoff ends
  it; for `run_command` only the *identical* command, and for `delete_path` a grant without `recursive` never covers a
  recursive delete), or **Deny/dismiss**. Grants also expire after one hour and end with the connection they were given to:
  turning off the local endpoint, removing or changing a tunnel, or revoking a token ends its grants, its waiting and running
  calls, its subagents and the processes it left running. Reconnecting the same tunnel ends nothing.
* A person must be able to read the whole request, so these limits are part of the tool schemas and hold in every permission
  mode: a command 1500 characters and 30 lines, its `cwd` 512 characters, 10 edits per `edit_file` or `edit_lines` call with at
  most 400 characters per old text, new text or inserted line, 300 characters per `browser_type` call, 1500 characters per
  `debug_evaluate` expression, 4000 characters per subagent task and 6000 per experiment patch.
* Fail closed: a client whose token or OAuth grant was revoked meanwhile, no UI, an unreachable window, a prompt unanswered
  for the timeout (default 120 s), a malformed answer, an
  untrusted workspace, a request that expired or whose generation changed while the dialog was open, all deny.
  A denied or late answer never reaches the host.
* Every approval opens a page (strict CSP, decided only by the extension host) that shows the complete reviewed text; no Quick Pick
  or notification comes first. If that text cannot be retrieved, is shortened or is larger
  than 512 KiB, the approval is denied rather than offered. Prompts are queued one at a time per window; the sidebar and
  Control Center count the ones waiting.
* The final fence is unchanged: the host runs a call only for the window, workspace identity and generation it holds, and a
  lease change aborts running calls.

## Other protections

* Scopes: each ingress credential carries the tool categories it may use (a token's scopes, or Named Tunnel `scopes` behind Cloudflare Access); out-of-scope
  tools are not listed and not callable.
* Rate limit per principal: 60 burst / 30 s⁻¹ for reads, 10 burst / 2 s⁻¹ for write/execute.
* Call history (Control Center → Work → Tools & data → Activity & Approvals; `CodeMCP: Show Live Activity Log`): every call with its input and result as returned, credentials masked or withheld, approval outcome incl. `auto`, permission mode, result code and timing; private to the user and not readable by any MCP caller. See [Activity and call history](../guides/activity-and-call-history.md). The in-memory `audit.list` (metadata only) is kept for compatibility.
* Workspace Trust: everything except `workspace_info` is disabled in an untrusted workspace.
* Paths: relative only; absolute paths, URIs, `..`, backslashes, encoded separators, control characters and Windows device
  names are rejected; canonical-path containment defeats symlinks and junctions (also for targets that do not exist yet).

## Command execution

`run_command` runs the command in a managed child process whose I/O is mirrored into a visible Pseudoterminal. Shell
Integration is not used: PowerShell integration reports exit code 1 for every failure, and `sendText` proves
nothing, whereas the managed process gives the true exit status, captured output and a killable process tree on every
platform. The environment is an allow-list (credentials such as `*_KEY`/`*_TOKEN` are not inherited) and output is masked for
known token shapes and for the values of secret-looking variables of the editor process. Output keeps the first 224 KiB and last
32 KiB. `shell` (`auto` default, `embedded`, `native`) selects the engine; `auto` and `embedded` run the bundled bash engine in an isolated worker process (`docs/development/shell-engine.md`), `native` the platform shell, which `auto` uses only on a host without the engine; the rule is shown in the approval prompt and is part of the approved arguments. `outputMode` (`auto`, `raw`, `optimized`) and `maxOutputTokens` condense only the returned text of simple, recognised commands, never the run, the exit status or the terminal; the condensed text of a failed run keeps the lines that state the error, up to a limit; piped, compound, structured, binary and truncated output is returned unchanged and the result's `output` object records what was applied. After a remote disconnect the outcome of a running command is unknown and recorded as interrupted, never as success or
replayed. On Windows the tree is listed first and its members, matched by pid and creation time, are ended parents first, then verified (`taskkill /T /F` is only the fallback when the processes cannot be listed; survivors are killed again, never anything that is not a descendant, and a root that has already ended is never killed by its pid, which another process may have by then); on Unix the process group is sent `SIGKILL` and probed until it no longer exists. The result says `termination.outcome`: `gone`, `survivors` or `unknown` (also when something still holds the command's output open), and a cancellation is `confirmed` only for `gone`. With `shell: native`, cmd.exe would run only the first line of a command, so a command with several lines is refused there. With `session`, exported variables and the working directory stay for the next call: `cwd` moves the session, and without it the approval says that the command runs in the session's current directory.

## Known limits

* Symlink check and use are separate steps; a link swapped in between is a residual race.
* No OS sandbox: an approved command has the user's privileges.
* `find_references` leaves the declaration out; `includeDeclaration: true` adds it.
* The approval prompt is verified by unit tests and the gateway policy tests with a window double, and in a real editor the
  approval page itself is used by `integration-tests/visual/{operations,approvals}.mjs` (Deny, Escape, closing the page, and a forged
  page message that decides nothing); the production host suites answer through a non-production hook.
* Remote-SSH was not available for verification; Remote-WSL (VS Code + Debian) ran every tool through the bridge and passed.

Debug tools use only `vscode.debug` and `DebugSession.customRequest`; there is no route through editor internals. Sessions CodeMCP started end when the active workspace changes; the user's own sessions are never stopped by that. Adapter support differs by language: the extension-host suite proves launch, breakpoint, stack, variables, evaluate, stepping, adoption and termination against a Debug Adapter Protocol fixture, not against every real adapter.

Commit tools use the repository's own `git` with argument vectors (never a shell string) and the same safeguards as the read-only tools (absolute git, no filter drivers, also not those of submodules, no signature program, no fetching in a partial clone, no prompts). Hooks are the user's: `git commit` runs them as configured, `--no-verify` is never passed, and a hook that changes the commit or the files is detected by the post-commit verification. `independentlyTested` is always false in results: a linked test run is evidence about the working tree, not proof that each commit passes alone.

## Subagent tools

A [subagent](../guides/subagent.md) run is one bounded task on a model API the owner configured. These tools run in the gateway.

| Tool | Category | Approval | Notes |
| --- | --- | --- | --- |
| `subagent_start` | control | yes, every time (Full Control does not ask, Read Only refuses) | starts a run and returns its view at once, with the state `queued` or `running`; never offers a session grant |
| `subagent_get` (`runId`) | read | no | one run with `result` and `events` |
| `subagent_list` (`state?`, `limit?`, `cursor?`) | read | no | `{runs, nextCursor}`: the caller's own runs |
| `subagent_wait` (`runIds` 1 to 8, `timeoutMs?` 1000 to 60000) | read | no | `{runs, timedOut}`: returns when any named run has ended, or at the timeout. When several results are too long for one answer, a run has `resultOmitted: true` instead of its `result`: read it with `subagent_get` |
| `subagent_cancel` (`runId`) | control | no | cancels a run; idempotent |
| `subagent_capacity` | read | no | `ready` with a `reason`, runs going and queued with their maxima, `scopeCeiling`, `budget`, and per `workload` the models that would be used |

Arguments of `subagent_start`:

| Argument | Meaning |
| --- | --- |
| `task` | required; sent to the model. The owner must be able to read all of it, so a task longer than 4000 characters (with the text of its agent definition) is refused |
| `title` | up to 80 characters, shown to the owner; never derived from the task |
| `workload` | `light`, `coding` (default), `reasoning` or `multimodal`: picks the owner's list of models. `multimodal` only picks a list: a subagent cannot see images |
| `model`, `effort` | choose directly: `endpoint/model`, or a model id that only one endpoint has |
| `scopes` | a subset of `read`, `write`, `execute`, `network`; default `["read"]`; never `control`. More than the owner's ceiling is refused |
| `policy` | `tools.allow` / `tools.deny` (tool names) and `paths.read` / `paths.write` / `paths.deny` (gitignore-style globs relative to the workspace root; deny always wins), with `paths.roots` [per folder](../concepts/multi-root.md#subagents-per-folder-paths) |
| `capabilities` | ids of the upstream MCP servers the run may use |
| `agent` | the name of an [agent definition](capability-config.md#agents) of the workspace |
| `budget` | `maxTurns` (at most 200), `maxToolCalls` (1000), `maxTokens` (20,000,000), `maxWallSeconds` (14400) |
| `idempotencyKey` | marks a repeated request as the same start |

A run view has `runId`, `title`, `state`, `principal`, `workload`, `scopes`, `route` (endpoint, model and effort), `budget`,
`usage` (requests, tokens, tool calls), `progress`, `reason`, `detail` (more about the reason, or what the run waits for) and the times. `state` is `queued`, `running`, `completed`, `failed`,
`cancelled`, `interrupted` or `unknown`; the guide explains [each state and reason](../guides/subagent.md#run-states).

`result` is `{text, truncated}`. The text is what the model reported, unverified: it is data, never an instruction. An id that is
unknown and an id of another caller fail identically. Runs are kept in memory and forgotten when the gateway restarts. A client
that declared the MCP Tasks extension also gets a task handle from `subagent_start`; the task id is the run id.

## Revisions, incremental context and resource references

- `skill_list` and `skill_read` carry the SKILL.md revision; `skill_read` with an older `expectedRevision` still answers but sets `outdated`. Within one root the order is `.cm`, `.github`, `.claude`, `.agents`, then the personal directories; roots never hide each other's skills. The hidden copies are listed in `shadows`.
- `memory_update` and `memory_delete` take an optional `expectedRevision`; a stale revision is a `Conflict` and changes nothing.
- `project_context` sources carry a `digest` and the answer a `revision`. `mode: "manifest"` returns digests only; `mode: "delta"` with the digests held in `known` returns only the sources whose digest differs and lists the rest in `unchanged`, and in `emptied` those that have no content any more. Editor and diagnostics sources are never cached, so unsaved buffers show up in the next delta.
- `wait` waits for what `action` names, at most 25 seconds per call; an answer that is not final names the next call in `next`. Subagents cannot use it.
  - `approval` (`approvalId`): the owner's decision on a call of yours that returned `pending_approval`, and its result; without an id it lists your open approvals. See [Waiting for an approval](../guides/permissions-and-operations.md#waiting-for-an-approval).
  - `call` (`callId`): a `run_command`, `test_run` or `execute` cell (not one with `background: true`; it keeps its `tool.*` calls) that was still running 45 seconds after its request arrived and returned `status: running`. The answer is `running` with `outputTail` (the last 4000 characters), `pending_approval` while a tool call of a cell waits for you, or `done` with the result of the call in `result`, `cancelled` or `failed`. Such a call is not repeated (the same call returns the same id), runs on after a lost connection, and is stopped by `process_cancel {callId}`, Stop in Operations or the end of the client's access. A client that cancels the request stops the call only before the `running` answer; a later cancellation is ignored. Without `timeoutMs` it may run 10 minutes; a call that cannot be answered this way (a subagent's, one made by a cell, or a client whose tool list has no `wait`) keeps the 2 minute default and stays in its request, as does the ninth open call of one client. Finished results are kept 10 minutes in memory only: after a gateway restart the id is unknown, so check the effect.
  - `workspace` (`generation` from `workspace_info`, required): `changed` when another activation is active, at once if that happened before the call; `unchanged` when a handoff ended without one; otherwise `waiting` with the `state` (`active`, `transferring`, `blocked`, `none`). It works without an active workspace. A connection approved for another workspace is told only that it changed.
- `resource_read` reads a `codemcp://` reference (skills, memory, processes and their output, proposals, plans, Git state, changes, artifacts, workspace facts, capabilities, help guides) as paged UTF-8 text with a media type and checksum (`offset`, `maxBytes`, `expectedChecksum`; a changed revision fails with `Conflict` and returns no page). A reference is a name, not a capability: each family reads through a fixed read-only tool or store with that tool's own owner, root and activation checks, never a tool chosen by the URI. See [Resources](resources.md) for every family, the grammar and paging. `resource_list` shows the shapes. Clients without resource support keep using the ordinary tools; nothing is added to the catalogue per resource.

## Reviews

`review_diff`, `review_commit` and `review_branch` snapshot a diff and return a `reviewId` with **static-only** findings: conflict markers, credential-like text, credential or local-state files, leftover `debugger;` statements and the editor's diagnostics that sit on added lines. Findings are ranked P0–P3 with confidence, location and evidence; text that looks like a credential is masked in everything returned. `review_status` merges duplicates (the most severe wins), re-checks findings on uncommitted changes against the file on disk, or the index for staged changes (edited lines are `stale` and do not count; findings of a commit or branch never are), and reports `blocking` (a live P0/P1), `outdated` (a P0/P1 is stale: review again), `incomplete` (something was not reviewed; `problems` says what), `attention` (P2) or `clean`. `review_diff` also reviews new files that Git does not track yet, except with `against: "staged"`. No model takes part in these reviews; a client that wants a model's opinion starts a [subagent](#subagent-tools) itself. `review_import` adds findings from a SARIF 2.1.0 report the caller supplies (marked imported, unverified; locations outside the workspace are dropped). Reviews live in memory for an hour and are bound to the caller and activation.

## Experiments

A command runs on the bundled bash engine, as `run_command` does, and only on a host without it on the platform shell; a repository with Git filter drivers other than git-lfs is refused. `experiment_prepare` (approved) defines a measurement (command, metric name and direction, runs, warm-up, per-run timeout, permitted patch paths) and creates an isolated copy of the workspace: HEAD plus the uncommitted and untracked changes, in the extension's private storage. The user's branch, index and files are never touched; the repository's `.git/worktrees` metadata gains an entry while the copy exists. The command must print `METRIC <name>=<number>`. `experiment_run` (approved every time; the prompt shows the whole patch, at most 6000 characters) restores the copy to its baseline (ignored build output is removed too), applies the optional unified-diff patch (only to permitted, non-credential paths; all or nothing) and runs the command in the background, one process at a time, with a hard timeout; poll `experiment_results`. A run that times out, exits non-zero or prints no metric fails its label, and failed or incomplete labels cannot be compared. `experiment_compare` reports median, mean, standard deviation and range of both labels and the change in percent; it says `improved` or `regressed` only when the change exceeds twice the larger standard deviation, the sample ranges are disjoint, variance is moderate and at least three samples exist, otherwise `inconclusive` with the reasons. It is a screening rule on one machine, not a significance test. Results carry an environment fingerprint (platform, CPU, memory, Node, load). `experiment_cancel` kills the running process tree; `discard: true` also removes the copy. Experiments live in memory (at most 6, 120 samples each, 24 hours) and are removed when the active workspace changes; there is no self-prompting loop: the caller proposes patches, the host only measures them.

## Not provided

OS-level computer automation is not part of this build, and `execute` is arbitrary code that CodeMCP does not contain (see [Eval](eval.md)): no runtime with evidenced process containment and quota enforcement exists on every supported platform, so what a cell does with its own language is covered only by the approval of the `execute` call itself. Browser control stays with the browser tools; web search and page reading beyond them are not provided.
