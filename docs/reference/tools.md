# Tools, approvals and security model

**Language:** English · [Tiếng Việt](../vi/reference/tools.md).

Names, schemas and categories are defined once, in `crates/gateway/src/tools.rs`. The workspace host
(`extensions/codemcp/src/workspace/catalog.ts`) implements exactly that list (a test fails on any drift). A tool that is not
listed does not exist; nothing reports success without doing the work.

## Catalogue

| Tool | Category | Approval | Notes |
| --- | --- | --- | --- |
| `workspace_info` | read | no | roots, trust, remote, generation; works in an untrusted workspace |
| `read_file` | read | no | unsaved editor text preferred; `version` for open documents; `revision`, `lineCount`, line ranges, paging cursors and optional `outline` |
| `list_files` | read | no | glob via the editor's `findFiles`; `node_modules` and VCS folders excluded |
| `search_text` | read | no | literal/regex; unsaved buffers searched; binaries and files over 1 MiB skipped |
| `get_diagnostics` | read | no | `languages.getDiagnostics`, roots only |
| `find_symbols`, `go_to_definition`, `find_references`, `find_implementations` | read | no | the editor's language providers; locations outside the roots are counted, never returned |
| `document_symbols`, `hover`, `code_actions` | read | no | provider output (hover text capped at 4000 characters); `document_symbols` and `read_file` outlines fall back to the bundled grammar (`ast:<language>`); code actions are listed, never applied |
| `ast_search` | read | no | structural search with `$A`/`$$A` metavariables over 57 languages (18 built in, 39 on demand); unsaved buffers searched; files whose grammar is missing are listed in `missingGrammars`, syntax-error files are counted |
| `ast_grammars` | read | no | grammar state of every language: linked, installed, notInstalled, invalid (fails its pinned checksum); downloads nothing |
| `ast_grammar_install` | network | yes | downloads one pinned WebAssembly grammar from stencil-hq/wasm-grammars into the extension's private storage on the parsing host, verifies size and SHA-256, installs atomically; needs setting `codemcp.ast.downloadGrammars`; no project data is sent |
| `git_status`, `git_diff`, `git_log` | read | no | fixed read-only `git` options, no pager/external diff/textconv, validated pathspecs after `--` |
| `git_hunks` | read | no | changed files and hunks with stable ids (against HEAD, the index or the staged set), untracked files, the paths the user staged and the repository snapshot; renames appear as delete plus add |
| `git_show` | read | no | one commit with a bounded patch; revision arguments that look like options are refused |
| `git_conflicts`, `git_resolve_preview` | read | no | unmerged files, which sides exist and every conflict region with its three texts; a resolution of one region becomes an edit proposal that `edit_apply` applies, so the other regions and files stay untouched |
| `git_draft` | read | no | a short-lived draft of the uncommitted changes CodeMCP verifiably made for this caller (and managed-agent attempt). Each hunk is `own`, `other` (another caller), `review` (mixed authors or another attempt) or `unattributed` (no verified record: user, command or earlier-session edits). Only `own` hunks of saved, unstaged, non-credential files are preselected; `select` can add `review` or `unattributed` hunks only with `acceptUnverified`, and never another caller's. Stale after any change of HEAD, branch, index or the selected files. Stages and commits nothing |
| `artifact_read` | read | no | a page (at most 64 KiB, `nextOffset` until `eof`) of the complete masked output of one of your long `run_command`, `process_start` or `test_run` runs, when the result said the output was truncated and named an `artifactId`. Output that fits inline (256 KiB) is never stored. Stored under the extension's private storage, capped at 8 MiB per output, 50 outputs and 64 MiB in total, kept for an hour and dropped when the workspace activation ends; unknown, foreign and expired ids answer identically |
| `changes_list` | read | no | the edits CodeMCP applied for this caller in this workspace activation: operation, tool, files with before and after revisions, added and removed line counts, unsaved state and evidence (`verified` = applied and read back from the editor, `observed` = not confirmed). No source text; other callers' edits are not visible |
| `git_commit_plan` | read | no | validates proposed commits against the repository: message form and fit to the changed files, no plan or progress wording, existing hunks, no file claimed twice, no credential, build-output or local-state file, nothing the user staged unless `includeStaged`, dependency order, no detached HEAD or merge in progress; stages nothing. With `draftId` and `message` it plans one commit from a `git_draft` selection instead of a group list |
| `git_commit_apply` | write | per permission mode (asked in Ask for Approval and Auto Execute, automatic in Trusted Workspace and Full Control, denied in Read Only) | builds each commit in an alternate index that starts at HEAD (the user's staged changes never join a commit and their index is unchanged), rechecks HEAD, branch and index before every commit, runs the user's hooks, verifies parent and changed paths, and reports the commits that exist if it stops; never pushes, amends, resets, retries or switches branches |
| `edit_file` | write | yes | exact-match edits as one `WorkspaceEdit`; `expectedVersion` refuses stale edits; `save` optional |
| `edit_lines` | write | yes | edits by `LINE#HASH` anchors from `read_file` with `anchors`; any stale anchor refuses the whole edit and returns current anchors; CRLF and final newline preserved; optional `expectedRevision`/`expectedVersion`; goes through the editor |
| `lsp_rename`, `ast_rewrite` | read | no | preview only: return an edit proposal (files, edit counts, unified diffs); nothing changes |
| `edit_apply` | write | yes, every time | applies a proposal as one all-or-nothing editor change; refused when any file or unsaved buffer changed since the preview, or when the proposal belongs to another caller or activation; proposals expire after 10 minutes |
| `write_file` | write | yes | create, or replace with `overwrite`; open documents honour `expectedVersion` |
| `delete_path` | write | yes | files go to the trash when the host has one; directories are deleted permanently (the prompt says so) and need `recursive` when non-empty |
| `rename_path` | write | yes | same root, destination must not exist |
| `process_start` | execute | yes | background command in a visible terminal; returns `processId` at once; same review and exact-command grant as `run_command`; at most 8 running |
| `process_status`, `process_output`, `process_list` | read | no | state (running, exited, timed_out, cancelled, unknown), exit code, output paged by absolute offset (last 512 KiB kept, secrets masked); only the starting caller in the same activation can see a process |
| `process_cancel` | control | no | stops the whole tree; `cancel` is requested, signal_sent, then confirmed once the process has exited, or unknown when termination cannot be confirmed |
| `test_discover` | read | no | detects npm, cargo, go and pytest entry points from project files; runs nothing |
| `test_run` | execute | yes | runs a test command; with `report` {junit or tap, path} results come from that file only if the command wrote it during this run (old, missing, unparseable and contradicting reports are named); otherwise the exit status; `wait:false`, `rerunOf` baseline |
| `test_status`, `test_failures` | read | no | run state with counts and result source; failed cases with messages, or the output tail when no report exists |
| `test_cancel` | control | no | same cancellation states as `process_cancel` |
| `debug_sessions`, `debug_breakpoints` | read | no | the editor's public Debug API: sessions with origin (codemcp or user), whether this client may drive them and the adapter capabilities reported at `initialize`; source breakpoints in the roots |
| `debug_launch` | execute | yes, every time | starts a session from a launch.json name or an inline configuration; the configuration is shown in full |
| `debug_adopt` | control | yes, every time | lets this client drive a session the user started; one caller, one activation; sessions of the user are otherwise refused |
| `debug_control`, `debug_inspect` | control, read | control: yes (grantable per session) | continue, pause, step, terminate; threads, stack, scopes, variables (masked and bounded); adapters that refuse a request are reported as unsupported |
| `debug_evaluate` | execute | yes, every time | evaluates inside the debuggee and can change its state |
| `debug_breakpoint_add`, `debug_breakpoint_remove` | control | yes | removal only touches breakpoints this client added; credential files cannot hold breakpoints |
| `skill_list`, `skill_read` | read | no | see [intelligence.md](../guides/memory-and-skills.md): precedence, progressive disclosure |
| `project_context` | read | no | attributed, budgeted, secret-masked sections from editor sources |
| `memory_search`, `memory_list` | read | no | private per-workspace memory with provenance |
| `memory_save`, `memory_update`, `memory_delete` | write | yes | MCP-written memory is an unverified assistant claim |
| `run_command` | execute | yes | visible `CodeMCP:` terminal; real exit code; timeout/cancel kill the process tree |
| `eval` | execute | yes | **arbitrary code, not a sandbox**: runs a Python (`py`) or Bun (`js`, `ts`) cell in a retained kernel started in a workspace root with an allow-list environment; the prompt shows the runtime and the complete code (a cell that cannot be shown completely is refused); globals persist per caller, root, runtime and `sessionId`; code in a cell can call other tools only through the capability bridge, where each call is a child of the `eval` operation that is approved separately (the `eval` approval never covers it) and `eval` itself cannot be called from a cell; see [Eval](eval.md#calling-codemcp-tools-from-a-cell) |
| `eval_sessions`, `eval_status` | read | no | the caller's own kernels (no code, no paths), the state, version and limits of each runtime, and with `jobId` one background job and its result |
| `eval_interrupt`, `eval_reset` | control | no | stop the running cell of (or, with `jobId`, a background job of), or discard the globals of, one of the caller's own sessions; stopping one's own work never asks, and reports `ended`, `killed`, `survivors` or `unknown` |

Deferred (not in the catalogue): task/agent tools, browser, network-category tools, skill installer.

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
  it; for `run_command` only the *identical* command), or **Deny/dismiss**. Grants also expire after one hour.
* Fail closed: no UI, an unreachable window, a prompt unanswered for the timeout (default 120 s), a malformed answer, an
  untrusted workspace, a request that expired or whose generation changed while the dialog was open, all deny.
  A denied or late answer never reaches the host.
* Simple prompts are a Quick Pick. A prompt with a diff, a plan or long arguments opens a detail panel (strict CSP, decided only
  by the extension host) that shows the complete reviewed text; if that detail cannot be retrieved, is shortened or is larger
  than 512 KiB, the approval is denied rather than offered. Prompts are queued one at a time per window; the sidebar and
  Control Center count the ones waiting.
* The final fence is unchanged: the host runs a call only for the window, workspace identity and generation it holds, and a
  lease change aborts running calls.

## Other protections

* Scopes: each ingress credential carries the tool categories it may use (Named Tunnel `scopes`, Quick = read); out-of-scope
  tools are not listed and not callable.
* Rate limit per principal: 60 burst / 30 s⁻¹ for reads, 10 burst / 2 s⁻¹ for write/execute.
* Call history (Control Center → Tools & Data → Activity; `CodeMCP: Show Live Activity Log`): every call with its input and result as returned, credentials masked or withheld, approval outcome incl. `auto`, permission mode, result code and timing; private to the user and not readable by any MCP caller. See [Activity and call history](../guides/activity-and-call-history.md). The in-memory `audit.list` (metadata only) is kept for compatibility.
* Workspace Trust: everything except `workspace_info` is disabled in an untrusted workspace.
* Paths: relative only; absolute paths, URIs, `..`, backslashes, encoded separators, control characters and Windows device
  names are rejected; canonical-path containment defeats symlinks and junctions (also for targets that do not exist yet).

## Command execution

`run_command` runs the command in a managed child process whose I/O is mirrored into a visible Pseudoterminal. Shell
Integration is not used: PowerShell integration reports exit code 1 for every failure, and `sendText` proves
nothing, whereas the managed process gives the true exit status, captured output and a killable process tree on every
platform. The environment is an allow-list (credentials such as `*_KEY`/`*_TOKEN` are not inherited) and output is masked for
known token shapes and for the values of secret-looking variables of the editor process. Output keeps the first 224 KiB and last
32 KiB. `shell` (`auto` default, `embedded`, `native`) selects the engine; `auto` and `embedded` run the bundled bash engine in an isolated worker process (`docs/development/shell-engine.md`); the rule is shown in the approval prompt and is part of the approved arguments. `outputMode` (`auto`, `raw`, `optimized`) and `maxOutputTokens` condense only the returned text of simple, recognised commands, never the run, the exit status or the terminal; piped, compound, structured, binary and truncated output is returned unchanged and the result's `output` object records what was applied. After a remote disconnect the outcome of a running command is unknown and recorded as interrupted, never as success or
replayed. On Windows the whole tree is killed with `taskkill /T /F` and then verified (the tree is listed before the kill and every member, matched by pid and creation time, must be gone; survivors are killed again, never anything that is not a descendant); on Unix the process group is sent `SIGKILL` and probed until it no longer exists. The result says `termination.outcome`: `gone`, `survivors` or `unknown`, and a cancellation is `confirmed` only for `gone`.

## Known limits

* Symlink check and use are separate steps; a link swapped in between is a residual race.
* No OS sandbox: an approved command has the user's privileges.
* `find_references` always includes the declaration (the provider command offers no switch).
* The approval prompt is verified by unit tests and the gateway policy tests with a window double, and in a real editor the
  Quick Pick and the detail tab are clicked by `integration-tests/visual/operations.mjs` (Deny, and a forged page message that
  decides nothing); the production host suites answer through a non-production hook.
* Remote-SSH was not available for verification; Remote-WSL (VS Code + Debian) ran every tool through the bridge and passed.

Debug tools use only `vscode.debug` and `DebugSession.customRequest`; there is no route through editor internals. Sessions CodeMCP started end when the active workspace changes; the user's own sessions are never stopped by that. Adapter support differs by language: the extension-host suite proves launch, breakpoint, stack, variables, evaluate, stepping, adoption and termination against a Debug Adapter Protocol fixture, not against every real adapter.

Commit tools use the repository's own `git` with argument vectors (never a shell string) and the same safeguards as the read-only tools (absolute git, no filter drivers, no prompts). Hooks are the user's: `git commit` runs them as configured, `--no-verify` is never passed, and a hook that changes the commit or the files is detected by the post-commit verification. `independentlyTested` is always false in results: a linked test run is evidence about the working tree, not proof that each commit passes alone.

## Chat tasks: typed results and revival

- `agent_spawn` creates a browser chat task for a provider (`chatgpt-web` or `claude-web`; the old id `claude-chat` is still accepted as a deprecated alias for one release). It accepts `outputSchema` (a JSON Schema; the person is shown that the reply must be only a JSON value, a wrong reply fails the task and keeps the raw text, a valid one is returned as `resultJson`). `automation: "unattended"` does not make a chat task autonomous: it starts a managed agent on a backend the owner enabled (below). Replies are untrusted text with no authority. See [agents.md](../guides/chat-tasks-and-managed-agents.md).
- `agent_revive` starts a failed, interrupted or uncertain task again as a NEW conversation in the current activation; the original prompt is never replayed, and a superseded attempt can no longer change the task's state.
- `review_assist` takes a `provider` and creates chat tasks whose prompt is the masked diff: the person sends it in a private chat and hands the findings back; nothing is sent by CodeMCP.

## Managed child tools and managed agent parent tools

A managed agent ([agents.md](../guides/chat-tasks-and-managed-agents.md), "Managed agents") is started with
`agent_spawn {automation: "unattended", prompt, ...}` (control, approval shows the whole task and "AUTONOMOUS", never grantable) and
needs a backend the owner turned on ([agent backends](../guides/agent-backends.md)); with none on, or with the requested one off or
not ready, the spawn is refused with the reason. Its arguments, beyond those of a chat task:

| Argument | Meaning |
| --- | --- |
| `provider` | the backend: `chatgpt-web`, `claude-web`, `gemini-web` or `model-api` (`claude-chat` is the deprecated alias of `claude-web`). Omitted: the first enabled backend of the owner's routing order whose scope ceiling covers `scopes`, with the other enabled backends as failover in that order, one attempt per backend. Named: that backend only, unless the owner turned on `routingSpillover` |
| `scopes` | a subset of your own `read`, `write`, `execute`, `network`; default `read`; `control` is never delegated |
| `policy` | restricts the agent beyond its scopes for its whole life, enforced on every call it makes: `tools.allow` / `tools.deny` (tool names) and `paths.read` / `paths.write` / `paths.deny` (gitignore-style globs relative to the workspace root; deny always wins). With `paths` set, tools that cannot be confined to paths (commands, processes, tests, debugging, the browser) are refused. A child's policy is its own narrowed by its parent's |
| `model`, `effort`, `workload`, `budget` | steer a `model-api` agent: `model` (an id, or `endpoint/model`), `effort`, `workload` (`light`, `coding`, `reasoning`, `multimodal`) and `budget` (`maxTurns`, `maxToolCalls`, `maxTokens`, `maxWallSeconds`, within the hard limits). Other backends ignore them |
| `timeoutMs`, `parentId`, `idempotencyKey`, `outputSchema` | as for a chat task |

These four tools run in the gateway (not on the workspace host) and are for the child session only:

| Tool | Category | Approval | Notes |
| --- | --- | --- | --- |
| `agent_claim` (`agentId`, `claimToken`) | read | no | binds THIS MCP session to the agent in one atomic compare-and-consume; needs an MCP session (stateless requests are refused); every failure is the same `claim rejected` |
| `agent_checkpoint` (`text` <= 8192 B, `ifRevision?`) | read | no | child only; replaces the recovery checkpoint (advisory hint for a replacement attempt) |
| `agent_reasoning` (`text` <= 512 B) | read | no | child only; one progress line, secrets redacted |
| `agent_complete` (`status` completed/partial/blocked/cancelled, `summary` <= 1024 B, `resultMarkdown` <= 64 KiB; `result_markdown` accepted as an alias) | read | no | child only; the ONE canonical, child-attested result of the turn; identical repeat idempotent, different one refused; a blank `summary`, or `completed` without a `resultMarkdown`, is refused and records nothing |

Parent tools route by id: `agent_get`, `agent_wait`, `agent_send`, `agent_cancel` with a `magent-` id go to the managed
manager (everything else to the chat-task engine); `agent_list` appends `managedAgents` (and, with `tree: true`,
`managedTree`); `agent_revive` is refused for a managed id. `agent_get` also returns `parent` and a `children` summary.
Results carry `status`, `summary`, `resultMarkdown`, `provenance: "child-attested"` and `resultHistory` (one entry per
earlier turn); `lastVisibleReply` is untrusted page text and never a result.

`agent_spawn` and `agent_send` replies carry an MCP Tasks handle for clients that declared the extension: the task id is
`<agentId>.<turn>`, `tasks/cancel` is the same fence-first cancel as `agent_cancel`, and a handle of an earlier turn can
only be read (see [agents.md](../guides/chat-tasks-and-managed-agents.md), "Fan-out advice, the parent-child graph and Tasks").

| Tool | Category | Approval | Notes |
| --- | --- | --- | --- |
| `agent_fanout` (`mode?` off/auto/conservative/aggressive/reset, `tasks?` up to 16 of `{id, title?, reads?[], writes?[], workload?}`) | read | no | parent only (a managed child is refused); advisory: returns the mode in force (`source` config or your transient override), the effective capacity and, for `tasks`, the advice (`batches`, `conflicts`, `reasons` and `routes`: for each task the backend an unattended spawn would run on and where a failed attempt would go next); never spawns, widens a scope or allows a grandchild. The override is per principal and workspace, never saved, gone after a restart; `off` silences guidance only and leaves every `agent_*` tool registered |

### What a bound child may call

Authoritative, checked on every call in the gateway (`crates/gateway/src/managed_authority.rs`: one table, a unit test
proves every registered tool is classified). A session that was ever bound and is no longer active can call nothing.

| Allowed when the tool's category is within the child's scopes | Never delegated |
| --- | --- |
| `workspace_info`, `read_file`, `list_files`, `search_text`, `get_diagnostics`, `find_symbols`, `go_to_definition`, `find_references`, `find_implementations`, `document_symbols`, `hover`, `code_actions`, `ast_search`, `ast_grammars`, `git_status`, `git_diff`, `git_log`, `git_hunks`, `git_show`, `git_conflicts`, `git_resolve_preview`, `changes_list`, `artifact_read`, `edit_file`, `edit_lines`, `edit_apply`, `lsp_rename`, `ast_rewrite`, `write_file`, `delete_path`, `rename_path`, `run_command`, `eval`, `eval_sessions`, `eval_status`, `process_start`, `process_status`, `process_output`, `process_list`, `test_discover`, `test_run`, `test_status`, `test_failures`, `skill_list`, `skill_read`, `project_context`, `memory_search`, `memory_list`, `resource_read` (not `codemcp://agents/...`), `resource_list`, `review_diff`, `review_commit`, `review_branch`, `review_status` | every other `agent_*`, `browser_*`, `review_assist`, `review_import`, `memory_save/update/delete`, `git_commit_plan/apply`, `debug_*`, `experiment_*`, `ast_grammar_install`, `process_cancel`, `test_cancel`, `eval_interrupt`, `eval_reset`, and anything in the `control` category |

Before dispatch the call is also refused when the lease's workspace or generation is not the agent's. The execution
envelope carries `agentId` and `attemptGeneration`; effectful calls ask the owner as usual and the prompt shows them.

## Revisions, incremental context and resource references

- `skill_list` and `skill_read` carry the SKILL.md revision; `skill_read` with an older `expectedRevision` still answers but sets `outdated`. Precedence is unchanged: project roots before personal, `.github` before `.claude` before `.agents`, the hidden copies listed in `shadows`.
- `memory_update` and `memory_delete` take `expectedRevision`; a stale revision is a `Conflict` and changes nothing.
- `project_context` sources carry a `digest` and the answer a `revision`. `mode: "manifest"` returns digests only; `mode: "delta"` with the digests held in `known` returns only the sources whose digest differs and lists the rest in `unchanged`. Editor and diagnostics sources are never cached, so unsaved buffers show up in the next delta.
- `resource_read` reads a `codemcp://` reference (skills, memory, agents, processes and their output, proposals, plans, Git state, changes, artifacts, workspace facts, capabilities, help guides) as paged UTF-8 text with a media type and checksum (`offset`, `maxBytes`, `expectedChecksum`; a changed revision fails with `Conflict` and returns no page). A reference is a name, not a capability: each family reads through a fixed read-only tool or store with that tool's own owner, root and activation checks, never a tool chosen by the URI. See [Resources](resources.md) for every family, the grammar and paging. `resource_list` shows the shapes. Clients without resource support keep using the ordinary tools; nothing is added to the catalogue per resource.

## Reviews

`review_diff`, `review_commit` and `review_branch` snapshot a diff and return a `reviewId` with **static-only** findings: conflict markers, credential-like text, credential or local-state files, leftover `debugger;` statements and the editor's diagnostics that sit on added lines. Findings are ranked P0–P3 with confidence, location and evidence; text that looks like a credential is masked in everything returned. `review_assist` (approved every time) starts read-only reviewer agents over the snapshot (the diff is secret-masked first, split over at most four agents); it fails when no agent backend is available and never invents a review. `review_status` collects finished reviewers, drops agent findings that do not point at an added line of the reviewed diff, merges duplicates (the most severe wins), re-checks every finding against the current file (edited lines are `stale` and do not count) and reports `pending`, `blocking` (a live P0/P1), `incomplete` (a reviewer failed), `attention` (P2) or `clean`, with the mode (`static-only` or `model-assisted`). A reviewer's suggested fix becomes an edit proposal only when its text occurs exactly once in the file; applying it is a separate `edit_apply`. `review_import` adds findings from a SARIF 2.1.0 report the caller supplies (marked imported, unverified; locations outside the workspace are dropped). Reviews live in memory for an hour and are bound to the caller and activation.

## Experiments

`experiment_prepare` (approved) defines a measurement (command, metric name and direction, runs, warm-up, per-run timeout, permitted patch paths) and creates an isolated copy of the workspace: HEAD plus the uncommitted and untracked changes, in the extension's private storage. The user's branch, index and files are never touched; the repository's `.git/worktrees` metadata gains an entry while the copy exists. The command must print `METRIC <name>=<number>`. `experiment_run` (approved every time; the prompt shows the whole patch, at most 6000 characters) restores the copy to its baseline, applies the optional unified-diff patch (only to permitted, non-credential paths; all or nothing) and runs the command in the background, one process at a time, with a hard timeout; poll `experiment_results`. A run that times out, exits non-zero or prints no metric fails its label, and failed or incomplete labels cannot be compared. `experiment_compare` reports median, mean, standard deviation and range of both labels and the change in percent; it says `improved` or `regressed` only when the change exceeds twice the larger standard deviation, the sample ranges are disjoint, variance is moderate and at least three samples exist, otherwise `inconclusive` with the reasons. It is a screening rule on one machine, not a significance test. Results carry an environment fingerprint (platform, CPU, memory, Node, load). `experiment_cancel` kills the running process tree; `discard: true` also removes the copy. Experiments live in memory (at most 6, 120 samples each, 24 hours) and are removed when the active workspace changes; there is no self-prompting loop: a configured agent or the caller proposes patches, the host only measures them.

## Not provided

OS-level computer automation is not part of this build, and `eval` is arbitrary code that CodeMCP does not contain (see [Eval](eval.md)): no runtime with evidenced process containment and quota enforcement exists on every supported platform, so what a cell does with its own language is covered only by the approval of the `eval` call itself. Browser control stays with the browser tools; web search and page reading beyond them are not provided.
