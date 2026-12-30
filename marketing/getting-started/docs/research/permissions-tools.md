# Permissions, tools and approvals: screenwriting facts

> Superseded on 2026-12-30 (commit 418d3ea8): a Quick Tunnel is no longer read-only. A Bearer token there gets the permissions it was granted, as on Named; the permission mode and approvals still apply, and the OAuth Quick session also accepts managed tokens allowed on Quick. Statements below that say otherwise describe the earlier product.

Source: CodeMCP 0.6.0 (`extensions/codemcp/package.json`), commit cf0866b7. Labels are verbatim English from `extensions/codemcp/l10n/en.json`.
Approval page contents in section 4 were produced by running the real page model (`approval-detail.ts`, `approval-preview.ts`) on sample requests, not by a live window. Tool categories were checked with `codemcp-gateway --print-tools` (148 tools, no difference from source).
Example file names, ids and test counts are placeholders: replace them with what the demo project really returns.

Short paths used below: `gw/` = `crates/gateway/src/`, `mcp/` = `crates/mcp/src/`, `ui/` = `extensions/codemcp/src/ui/`, `ws/` = `extensions/codemcp/src/workspace/`.

## 0. Findings that change the screenplay

1. **An `edit_file` approval shows no diff.** It shows a JSON block headed `Exact edits as requested`, then one plain sentence per edit: `- replace “old” with “new”`. A real diff appears only for `edit_apply`, which applies a stored proposal (4.3).
2. **In the default mode every write, command, network and control call asks.** Reads never ask.
3. **By default the client sees two tools: `search` and `execute`.** In the chat the tool is `execute`, with the real tool named inside. The approval page names the real tool (`CodeMCP · edit_file`).
4. **An approval can outlive the chat's tool call.** After about 20 s the client is told `pending_approval` and collects the result with `wait`. The page stays open 10 min.
5. **An edit is not saved unless the call has `save: true`.** Without it the change is an unsaved buffer, so a browser refresh or a test does not see it. The approval page does not show the `save` flag.
6. **One edit call takes at most 10 edits, each old or new text at most 400 characters.** Plan the filter as several small edits, or as one new file with `write_file`.
7. **Editing `package.json`, or anything under `.vscode/` or `.github/`, never offers a session grant** and adds a warning. Avoid it in the demo, or use it deliberately.
8. **`control` is not one uniform thing.** On the OAuth consent page, ticking Control grants every permission offered. In a Bearer token, `control` is only `control`.

## 1. The five categories and every tool

Definitions: `gw/tools.rs:97-739`, `gw/browser_tools.rs:183-749`, `gw/plan_tools.rs:88-221`. Total 148 native tools.

**read (77), never asks**
- Workspace and files: `workspace_info` `read_file` `list_files` `search_text` `project_context` `artifact_read` `changes_list` `resource_read` `resource_list` `wait`
- Code: `get_diagnostics` `problem_trace` `find_symbols` `go_to_definition` `find_references` `find_implementations` `document_symbols` `hover` `code_actions` `ast_search` `ast_grammars`
- Previews that change nothing: `lsp_rename` `ast_rewrite` `git_resolve_preview`
- Git: `git_status` `git_diff` `git_log` `git_hunks` `git_show` `git_conflicts` `git_draft` `git_commit_plan`
- Running work: `execute_sessions` `execute_status` `process_status` `process_output` `process_list` `test_discover` `test_status` `test_failures` `debug_sessions` `debug_inspect` `debug_breakpoints` `experiment_results` `experiment_compare`
- Skills, memory, reviews: `skill_list` `skill_read` `memory_search` `memory_list` `review_diff` `review_commit` `review_branch` `review_import` `review_status`
- Subagents: `subagent_get` `subagent_list` `subagent_wait` `subagent_capacity`
- Plans: `plan_list` `plan_read` `plan_history` `plan_status` `plan_lint` `plan_implement_prompt`
- Browser: `browser_snapshot` `browser_screenshot` `browser_list` `browser_list_tabs` `browser_ax` `browser_actionables` `browser_table_rows` `browser_extract` `browser_links` `browser_images` `browser_console` `browser_network` `browser_downloads`

**write (23)**
- `edit_file` `edit_lines` `edit_apply` `write_file` `delete_path` `rename_path` `git_commit_apply` `learn` `memory_save` `memory_update` `memory_delete` `browser_export_har` `plan_delete`
- Never ask, because they only touch the private plan store: `plan_create` `plan_update` `plan_patch` `plan_ledger_update` `plan_comment` `plan_withdraw` `plan_progress` `plan_complete` `plan_archive` `plan_restore`

**execute (13)**
- `run_command` `process_start` `test_run` `execute` (code cells) `debug_launch` `debug_evaluate` `experiment_prepare` `experiment_run` `browser_evaluate` `browser_init_script` `browser_export_storage_state` `browser_import_local_storage` `browser_import_cookies`

**network (5)**
- `ast_grammar_install` `browser_open` `browser_navigate` `browser_new_tab` `browser_upload`

**control (30)**
- `debug_control` `debug_adopt` `debug_breakpoint_add` `debug_breakpoint_remove` `subagent_start` `browser_click` `browser_type` `browser_activate` `browser_scroll` `browser_mouse_wheel` `browser_drag` `browser_back` `browser_forward` `browser_refresh` `browser_press` `browser_select` `browser_viewport` `browser_wait` `browser_dialog` `browser_emulate`
- Never ask, because they only stop the caller's own work (`gw/governance.rs:65`): `process_cancel` `test_cancel` `execute_interrupt` `execute_reset` `experiment_cancel` `subagent_cancel` `browser_close` `browser_close_tab`
- Never ask, plan tools (`gw/governance.rs:59`): `plan_submit` `plan_mode_enter`

`debug_launch` is **execute**, not control. `lsp_rename` and `ast_rewrite` are **read**, because they only make a preview. A command that uses the internet (for example `npm install`) is **execute**, not network.

Words for each scope on the OAuth consent page (`ui.oauth.*`):

| Scope | Label | Help text |
| --- | --- | --- |
| read | `Read` | `Read and search files, Git state and diagnostics.` |
| write | `Write` | `Edit, create, rename or delete files; commit.` |
| execute | `Execute` | `Run commands, tests and debug sessions.` |
| network | `Network` | `Use the web and the browser.` |
| control | `Control` | `Change CodeMCP's own state, such as starting subagent runs.` |

## 2. One demo per scope

All calls are in the default code-mode form. In direct mode the same `args` object goes straight to the named tool. Every effectful tool also accepts optional `intent` and `idempotencyKey` (`gw/tools.rs:52-73`). With several folders open, effectful calls must also name the folder with `rootId`; use a single-folder demo.

### 2.1 read: `read_file` (alternative `get_diagnostics`)

```json
{ "action": "call", "tool": "read_file", "args": { "path": "src/board.js", "startLine": 1, "endLine": 20 } }
```

- Other arguments: `offset`, `maxBytes`, `anchors`, `outline`, `root`.
- Result text: the file text itself. `structuredContent`: `path`, `root`, `uri`, `source` (`editorBuffer` or `disk`), `dirty`, `version`, `revision` (`sha256:…`), `sizeBytes`, `lineCount`, `containment`, `startLine`, `endLine`, `returnedBytes`, `truncated` (`ws/files.ts:241`).
- `uri` holds a local path. Do not film the raw structured result.
- Credential files are refused.
- `get_diagnostics`: `path`, `severity` (`error|warning|information|hint`, default `warning`), `maxResults`. Returns `{count, truncated, diagnostics:[{root, path, line, column, endLine, endColumn, severity, message, source, code}]}`. It reports what the editor already knows; it is not a build.
- Approval: none, in any mode.

### 2.2 write: `edit_file`

```json
{ "action": "call", "tool": "edit_file", "args": {
  "path": "src/board.js",
  "edits": [{ "oldText": "const visible = tasks;",
              "newText": "const visible = onlyMine ? tasks.filter(isMine) : tasks;" }],
  "expectedRevision": "sha256:<64 hex digits from read_file>",
  "save": true } }
```

- `oldText` must match exactly once unless the edit has `replaceAll`. Any failure applies nothing.
- Success text: `Edited src/board.js: 1 replacement(s); document version 4.` With `save` omitted: `… document version 4 (unsaved).`
- `structuredContent`: `path`, `root`, `applied`, `revisionAfter`, `version`, `dirty`, `verified`, `saved` (`ws/catalog.ts:346-365`).
- The edit goes through the editor and can be undone there.
- Approval: see 4.2.

### 2.3 execute: `test_run` (alternative `run_command`)

```json
{ "action": "call", "tool": "test_run", "args": { "command": "npm test" } }
```

- Other arguments: `cwd`, `timeoutMs`, `shell` (`auto|embedded|native`), `report` (`{format: junit|tap, path}`), `wait`, `rerunOf`, `outputMode`, `maxOutputTokens`.
- **Without `report`** the chat gets only the verdict from the exit status: `<runId>: passed` or `<runId>: failed`, `resultSource: "exit status"`. There are no pass counts and no test output in the result.
- **With a report the command really wrote in this run**: `<runId>: passed — 6 passed, 0 failed, 0 skipped`, plus `counts`, `resultSource: "report:junit"` (`ws/exec-tools.ts:177-206`).
- To show raw output in the chat, use `run_command` instead: the text is the output followed by `[exit code 0]`; `structuredContent` has `exitCode`, `timedOut`, `durationMs`, `truncated` and more.
- A terminal opens in VS Code: `CodeMCP test: npm test` for `test_run`, `CodeMCP: npm test` for `run_command`.
- Still running after 45 s: the client gets `status: running` and a `callId`, and follows with `wait`.
- Commands run in the bundled bash engine by default, also on Windows.

### 2.4 network: `ast_grammar_install`

```json
{ "action": "call", "tool": "ast_grammar_install", "args": { "language": "vue" } }
```

- `language` is the only argument (besides the optional metadata). Use the canonical name.
- **Do not choose a built-in language.** Built in (18): C, C++, CSS, Go, Python, Rust, Bash, Java, JavaScript, JSON, TSX, TypeScript, YAML, Markdown, TOML, Diff, Regex, HTML. Asking for one fails: `InvalidRequest: javascript is linked into CodeMCP and needs no installation`.
- Small downloadable examples (module size): `vue` 28 KB, `svelte` 44 KB, `dockerfile` 48 KB, `graphql` 57 KB. `sql` is 2.4 MB.
- Success: `Installed the vue grammar (28095 bytes, SHA-256 verified).` The number is the pinned module size (`crates/ast/src/language/wasm_grammars.rs`).
- Already present: `vue is already installed and verified.` Reset the isolated state before each take. The approval is still asked first in that case.
- Visible effect: `ast_grammars` lists the language as `installed` instead of `notInstalled`. It is stored in the extension's private storage, not in the project.
- Setting `codemcp.ast.downloadGrammars` (default on). Off: `UnsupportedCapability: grammar downloads are turned off (setting codemcp.ast.downloadGrammars)`.
- Honest purpose line: it lets structural code search understand another language. If the demo has no Vue file, say it is an example.
- The other network tools need Camoufox, a separate large download. Avoid them.

### 2.5 control: `debug_breakpoint_add` (recommended) or `debug_control` pause

```json
{ "action": "call", "tool": "debug_breakpoint_add", "args": { "path": "src/board.js", "line": 12 } }
```

- Result: `Breakpoint set at src/board.js:12.` with `{id, path, line}`. A breakpoint is added to VS Code, so the effect should be visible in the gutter. No program needs to run. (Gutter appearance not filmed yet: UNVERIFIED.)
- With `condition` or `logMessage` it asks every time and offers no session grant.

Pausing a debug session takes three steps and two categories:

```json
{ "action": "call", "tool": "debug_launch",  "args": { "configuration": "Task board" } }
{ "action": "call", "tool": "debug_control", "args": { "sessionId": "<id from debug_launch>", "action": "pause" } }
```

- `debug_launch` is execute and asks every time in modes that ask for execute. `debug_control` is control. Actions: `continue`, `pause`, `stepOver`, `stepIn`, `stepOut`, `terminate`.
- Result: `pause sent to thread 1.` This means the request was sent, not that the program stopped (`ws/debug.ts:276-287`).
- A session the user started must first be adopted with `debug_adopt` (asks every time). Otherwise: `InvalidRequest: this debug session was not started by CodeMCP; ask the user and adopt it with debug_adopt first`.
- That pause works on the demo's real debug adapter is UNVERIFIED. Test it before writing the shot.

## 3. Permission modes

Where: Control Center → Permissions, or the command `Set Permission Mode`. The mode is stored per workspace. **Default: `Ask for Approval`** (`gw/policy.rs:72`).

| Mode (exact name) | Read | Write | Execute | Network | Control |
| --- | --- | --- | --- | --- | --- |
| `Read Only` | allowed | refused | refused | refused | refused |
| `Ask for Approval` (default) | allowed | asks | asks | asks | asks |
| `Auto Execute` | allowed | asks | runs | asks | asks |
| `Trusted Workspace` | allowed | runs | runs | asks | asks |
| `Full Control` | allowed | runs | runs | runs | runs |

Source `gw/policy.rs:117-131`. The exceptions in section 1 (stopping own work, most plan tools) never ask in any mode. `Read Only` does not refuse them either.

### Permissions page wording

- Row labels: `Read and search`, `File changes`, `Commands and tests`, `Web actions`, `Control actions`.
- Cell labels: `Allow` (also for runs without asking), `Ask first`, `Denied`.
- Beside the title: `In use · Ask for Approval`. The active mode's row says `Current mode`.
- Short lines under the modes: `Search and inspect files` / `Ask before changes` / `Run commands and tests` / `Allow edits, commands and tests` / `No approval prompts`.
- Clicking a mode only previews it: `Preview. Nothing changes until you switch.` The change is the button `Switch to Auto Execute` (and so on).
- Reset button: `Reset to default (Ask for Approval)`.
- Only Full Control asks for confirmation: `Turn on Full Control?` with the button `Enable Full Control`.

### Rules

- Changing the mode ends every session grant. An open prompt is not approved by the change. If the new mode refuses the category, a later Allow still fails.
- A mode never adds a scope the connection lacks.

### VS Code Workspace Trust is separate from `Trusted Workspace`

- Workspace Trust is VS Code's own setting. `Trusted Workspace` is a CodeMCP mode. Neither turns the other on.
- In a workspace VS Code does not trust, every workspace-host tool except `workspace_info` fails, **reads included**: `UntrustedWorkspace: this workspace is not trusted; file, search, Git and command tools are disabled` (`ws/host.ts:547`).
- A call that would have asked shows no prompt and fails with: `UntrustedWorkspace: this workspace is not trusted; commands and edits are disabled` (`ui/approvals.ts:223`).

## 4. The approval page

It is a full editor tab titled `CodeMCP approval`, opened directly in the active window. No notification or Quick Pick comes first. Requests queue one at a time. The page takes focus and `Deny` has keyboard focus.

### 4.1 Layout, top to bottom (`src/webview/approval/DecisionPage.tsx`)

1. **Header bar:** CodeMCP mark, `CodeMCP · edit_file` (the real tool), workspace name at the right.
2. **Title row:** the title, for a proposal also `1 file · JavaScript`, and the state `Awaiting decision` (later `Decision sent` or `Expired`).
3. **Lead sentence.**
4. **What runs or changes** (code block with `Wrap lines`, `Copy` and `Open in Editor`), then the facts, warnings and a closed disclosure such as `Gateway details · ID 4f9c2e7ab01d`.
5. **`Decision scope`:** `Allow once applies only to this request. Denying it leaves the workspace unchanged.` then `Closing this tab, pressing Escape or letting the request expire denies it.`
6. **Fixed footer.** Left: lock icon with `No changes applied`, and the countdown `Expires in 10 min 00 s. After that this request is denied.` Right, in this order: **`Deny`** (outlined, red text), **`Allow for this session`** (secondary, only when offered), **`Allow once`** (primary). Under the buttons, one line says what the session choice covers.

| Category | Title | Lead sentence |
| --- | --- | --- |
| write | `Review file change` | `A client wants to change files in the active workspace.` |
| execute | `Review command` | `A client wants to run a command in the active workspace.` |
| network | `Review network access` | `A client wants to use the network from the active workspace.` |
| control | `Review CodeMCP change` | `A client wants to change CodeMCP state.` |

`subagent_start` has its own title and lead. Every page has two facts:
- `Requested by`: principal and transport. Local token: `local-token via local-http`. OpenAI tunnel: `openai-tunnel via openai-tunnel`. OAuth: `oauth:<16 hex digits> via oauth`. Managed token: `token:<id> via <connection>`. **It does not say "ChatGPT" or "Claude".**
- `Workspace`: for example `task-board — local · root 0` (`· root 0` only on edits, writes, commands and code).

### 4.2 `edit_file`, exactly

- Block heading `Exact edits as requested`, containing JSON with keys in this order:

```json
{
  "edits": [
    {
      "newText": "const visible = onlyMine ? tasks.filter(isMine) : tasks;",
      "oldText": "const visible = tasks;"
    }
  ],
  "path": "src/board.js"
}
```

- Facts: `Requested by`, `Workspace`, then `File` = `src/board.js`, `Workspace root index` = `0`.
- Text: `1 edit(s)`, then `- replace “const visible = tasks;” with “const visible = onlyMine ? tasks.filter(isMine) : tasks;”`
- `Open in Editor` opens this JSON read-only beside the page. It is not the file and not a diff.
- Session line: `Allow changes to this path for the session`.
- `write_file` is easier to read: heading `Complete content of the new file src/filter.js` (or `Complete new content (replaces src/filter.js)`) with the whole file text.

### 4.3 The route with a real diff: proposal, then `edit_apply`

```json
{ "action": "call", "tool": "ast_rewrite", "args": { "path": "src/board.js", "pattern": "const visible = tasks", "replacement": "const visible = onlyMine ? tasks.filter(isMine) : tasks" } }
{ "action": "call", "tool": "edit_apply",  "args": { "proposalId": "prop-…", "save": true } }
```

- `ast_rewrite` is a read: no approval, nothing changes. Its answer starts `Edit proposal prop-…: 1 edit(s) in 1 file(s). Nothing has been changed; apply with edit_apply.` and includes the diff. The pattern above is illustrative; test it on the demo file.
- The `edit_apply` page shows `1 file · JavaScript`, a coloured diff with added and removed counts, and the buttons `Open native diff` (VS Code diff editor, before and after) and `View patch`.
- Note: `If a file changes after you review it, the proposal is refused.` / `Approving once applies only to this edit.`
- Disclosure: `Proposal details · prop-…`.
- **No session button.** It asks every time.
- `ast_rewrite` replaces one code shape. It cannot add arbitrary new files or blocks, so it fits one change of the feature, not the whole feature. `lsp_rename` and `git_resolve_preview` also produce proposals.

### 4.4 The other demo pages

- **`test_run` / `run_command`:** heading `Exact command` with `npm test`. Facts: `Shell` = `Embedded bash engine (bundled, not a sandbox). If the host has none: PowerShell 7, Windows PowerShell, cmd.exe (Windows) or /bin/sh`, `Directory` = `(workspace root)`, `Timeout` = `600 s` (or `120 s` for a client that cannot use `wait`, or the value it asked for). Note: `The command runs with your permissions.` Session line: `Allow this exact command for the session`.
- **`ast_grammar_install`:** no code block. Three lines: `Download the vue grammar (a WebAssembly module)` / `From the pinned stencil-hq/wasm-grammars release; the module is verified against its pinned SHA-256 before it is used.` / `No project data is sent.` Session line: `Allow for this session`.
- **`debug_breakpoint_add`:** `Set a breakpoint at src/board.js:12`, then `Workspace root index` = `0`. Session line: `Allow breakpoint changes for the session`.
- **`debug_control`:** `Debug session <id>: pause`. Session line: `Allow stepping and continuing this debug session`.
- **`debug_launch`:** `Start the debug configuration “Task board” from launch.json` / `A debug session runs the program with the debugger attached.` No session button.

### 4.5 What a session grant covers

Always limited to the same client (principal), the same **tool**, the same workspace and activation. It ends after 1 hour, on a mode change, when the workspace is handed over, or when the client's access ends (`gw/governance.rs:13, 596-708, 1122`).

| Tool | Covers |
| --- | --- |
| `run_command`, `test_run`, `process_start`, `execute` | the identical call only (same command and same arguments) |
| `edit_file`, `edit_lines`, `write_file` | any later change to that one path **with the same tool**. A grant for `edit_file` does not cover `edit_lines` |
| `ast_grammar_install` | any grammar, not just this one |
| `debug_control` | every action on that session, including terminate, although the label says stepping and continuing |
| `debug_breakpoint_add` | further breakpoints by that tool without a condition or log message |
| Never offered | `edit_apply`, `git_commit_apply`, `debug_launch`, `debug_adopt`, `debug_evaluate`, `subagent_start`, `experiment_*`, `memory_delete`, `plan_delete`, and file changes in `package.json`, `.vscode/`, `.github/`, `.git/`, `Dockerfile`, `Makefile` and similar |

For those protected locations the page adds: `WARNING: this location can make code run later (git hooks, editor tasks, build scripts, CI).`

### 4.6 Timeouts

- Client that can use `wait` (it has fetched the current tool list and has the read scope): inline wait about 20 s, prompt open **10 minutes** (`gw/config.rs:78-79`).
- Any other client: it waits inside its request for `codemcp.timeouts.waitSeconds`, default **120 s**, range 10 to 600.
- No answer is a denial.

### 4.7 What the client receives

**Denied within about 20 s** (tool result, `isError: true`):

```json
{ "content": [{ "type": "text", "text": "ApprovalDenied: the user denied this action" }],
  "structuredContent": { "error": { "code": "ApprovalDenied", "message": "the user denied this action" } },
  "isError": true }
```

**No answer within about 20 s:** first this text, with `status: "pending_approval"`, `approvalId`, `tool`, `expiresAt` and `next`:

> Waiting for the owner to approve `edit_file`. The call is kept and runs by itself once approved. Next: call execute with {…}, and again while its status is "pending" or "running". Do not repeat the original call, and do not end your turn while it is pending.

The follow-up is `{"action":"call","tool":"wait","args":{"action":"approval","approvalId":"…"}}`. Its answer:
- denied: `` `edit_file` did not complete (denied): ApprovalDenied: the user denied this action `` (this `wait` result is not flagged `isError`)
- approved: `` `edit_file` ran. Its result: `` followed by the normal result

Closing the tab or pressing Escape gives the same text as Deny.

| Other outcome | Exact text |
| --- | --- |
| Prompt expired | `ApprovalDenied: the approval prompt timed out` |
| Mode refuses | `ApprovalDenied: denied by the permission mode (read_only)` |
| Mode changed to a refusing one while open | `ApprovalDenied: denied by the permission mode (read_only) that is now in force` |
| No window can show it | `ApprovalDenied: no approval UI is available in the active window` |
| Workspace switched while open | `WorkspaceChanged: the active workspace changed before this call was approved; nothing ran` |
| No active workspace | `NotActive: no workspace is active` |

After any of these the file is unchanged and no command has run. How ChatGPT or Claude words this for the user is the model's choice. Do not present invented chat wording as CodeMCP text.

Decisions are listed in Control Center under Work → Tools & data → Activity & Approvals: `Allowed once`, `Allowed for the session`, `Denied`, `Expired`.

### 4.8 Rechecked for the rewrite (2026-12-29)

- Categories in `gw/tools.rs`: `read_file` read (107-124), `edit_file` write (309-313), `run_command` and `test_run` execute (365-369, 512-516),
  `ast_grammar_install` network (190-194), `debug_breakpoint_add` control (456-460).
- A session grant is keyed by client, tool, workspace, **activation**, the arguments named in 4.5 and the folder (`gw/governance.rs:1121-1143`). Activating
  another window and coming back is a new activation, so earlier session grants are gone. The limit is one hour (`gw/governance.rs:12-13`).
- Short wording that is true: "Allow for this session: matching requests, one hour at most."
- Bearer on Quick stays read only in every permission mode (`gw/tokens.rs:34-35,69-74`).

## 5. Scopes, grants and the order of checks

### What granting `control` implies

- **OAuth consent page:** ticking `Control` selects and locks every other box and grants everything the server offers (`ui/oauth-consent.ts:157`). It is marked `Full access`. It is never preselected, even when the client asked for it; the other requested scopes are preselected. Hint on the page: `Tick what this client may do. Control selects every permission and locks the other boxes; clearing it restores your own selection.`
- **Bearer token:** each scope stands alone. `control` does not include write or execute (`gw/tokens.rs:229`).
- **Quick Tunnel with a Bearer token:** read only, whatever the token says (`gw/tokens.rs:35`).
- In every case the permission mode still applies. With Control granted, the default mode still asks for each write, command, network and control call.

### Missing scope: the exact answer

- **OAuth connection:** HTTP 403 with JSON-RPC error `-32600`, `insufficient scope`, and a `WWW-Authenticate` challenge naming the missing scope (`gw/oauth_origin.rs:340-383`). What each hosted chat shows then is UNVERIFIED.
- **Bearer and tunnel connections:** a tool result with `isError: true`: `Forbidden: this credential may not use write tools` (the category name varies) (`mcp/server.rs:1200`).
- **A token reduced or revoked while the call is in progress:** `ApprovalDenied: the token of this session no longer permits this action`.
- **No approval page opens in any of these cases.** The user cannot grant a missing scope there. The connection or token has to be changed.
- In code mode the client still lists `search` and `execute`. `search` finds only tools within the granted scopes.

### Order of checks for one call

1. Sign-in (the credential is valid).
2. Code mode unpacks `execute` into the real tool.
3. Scope, for the real tool's category.
4. Argument validation.
5. Credential checked again, then the rate limit: reads 60 at once then 30 per second, everything else 10 at once then 2 per second. Over it: `RateLimited: too many requests; slow down`. (A call refused for scope on a Bearer or tunnel connection also uses up a rate-limit turn.)
6. Binding to the active workspace. An OAuth connection approved for another workspace stops here.
7. Plan mode, if that session is in it.
8. Review: can the request be shown completely? If not it is refused, in every mode.
9. Permission mode: refuse, run or ask.
10. When it asks: an existing session grant, otherwise the approval page. Workspace Trust is checked before the page opens.
11. Credential, connection and workspace folders checked again.
12. The workspace host checks the workspace and Workspace Trust, then runs the tool.

Sources: `mcp/server.rs:1142-1240`, `gw/backend.rs:803-1106`, `ws/host.ts:534-547`.

Simplified line that is true: "Scope first, then the permission mode, then your decision."

## 6. Code mode and direct mode

Setting `codemcp.mcp.mode`: `code` (default) or `direct`. Clients must reconnect or refresh their tool list after a change.

**Code mode.** The client lists exactly `search` and `execute`. A typical sequence:

```json
search  { "query": "edit a file", "limit": 3 }
execute { "action": "call", "tool": "edit_file", "args": { … } }
```

- A `search` result line has the form `edit_file({path, edits, …}) [write] <summary>`, ending with `Invoke with execute {action:"call", tool, args}.`
- `search` runs nothing and never asks. An exact tool name as `query` returns that tool's schema.
- `execute` with `action: "call"` runs one tool; it does not start a code runtime. Without `action` it runs a code cell, which is a different thing with its own approval (`Exact code`).
- Approving a code cell does not approve the tool calls that code makes. Each asks on its own.

**Direct mode.** The client lists every native tool its scopes allow, and calls `edit_file` directly. Approvals and scopes are identical.

In a reconstructed chat, label the tool card `execute` and show `edit_file` inside its arguments. The exact look of the tool card in ChatGPT or Claude, and any confirmation those products add themselves, is UNVERIFIED here. If one appears it belongs to the provider, not to CodeMCP.

## 7. Deny, then a revised edit

1. The first `edit_file` opens `Review file change`. The user presses **`Deny`**. The page closes and the client gets `ApprovalDenied: the user denied this action`. The file is untouched.
2. The denial is not remembered as a rule, and there is no field to type a reason. The user says what to change **in the chat**.
3. The revised `edit_file` has different arguments, so it is a new request with a new ID and a full new countdown. The page has the same title and layout, with the new edits. **It does not mention the earlier denial and does not compare the two versions.**
4. The user presses **`Allow once`**. The edit is applied.
5. If the next step is another `edit_file` on the same path, it asks again. With `Allow for this session` instead, later `edit_file` calls on that path run without a prompt.
6. If the revision goes through `edit_apply`, the page is the diff version from 4.3.

If the client repeats the **same** call after the denial was delivered, the user is asked again.

### Final edit and test sequence that matches the build

| Step | Call | On screen |
| --- | --- | --- |
| 1 | `read_file` `src/board.js` | no prompt |
| 2 | `edit_file` (`save: true`), repeated for each small change, or `write_file` for a new file | `Review file change` each time, unless a session grant covers that tool and path |
| 3 | `test_run` `npm test` | `Review command`, then a `CodeMCP test: npm test` terminal |
| 4 | result | `<runId>: passed`, with counts only when `report` was used |
| 5 | browser refresh | works only because the edits were saved |

Smallest scopes for the feature: **Read, Write, Execute**. Network and Control are not needed. Adding tests to a new file is a write; changing `package.json` triggers the warning and has no session option.

## 8. Do not say

- "You see a diff before every edit." Only `edit_apply` shows one.
- "CodeMCP shows ChatGPT is asking" on the approval page. It shows a principal and a transport.
- "The AI explains why on the approval page." The optional `intent` is not shown there (`ui/approvals.ts:116` drops it), although the tool schema says it is.
- "Allow for session approves all edits / all commands." It covers one path with one tool, or one identical command.
- "Allow for session lasts until you close VS Code." At most one hour.
- "Approving can add a missing permission."
- "Control always includes everything." True only for the choice on the OAuth consent page.
- "Control is needed to run or debug." Commands, tests and `debug_launch` are Execute.
- "Network permission blocks all internet access." An approved command can use the network under Execute.
- "Trusted Workspace mode is the same as VS Code Workspace Trust", or "Trusted Workspace never asks." Network and control still ask.
- "Auto Execute is only for shell commands." It also runs code cells, tests, debugger launches and page scripts.
- "Read Only blocks everything but reading." Stopping own work and plan notes still work.
- "An untrusted workspace can still be read." Only `workspace_info` works.
- "Approvals are a sandbox." An approved command has the user's full permissions.
- "The approval disappears after 20 seconds" or "after 2 minutes" for a current client. It stays 10 minutes.
- "Denying rolls the change back." Nothing was changed yet.
- "The edit is on disk" without `save: true`.
- "`pause` sent" as proof that the program stopped.
- "The client sees 148 tools" in the default setup. It sees two.
- Button labels from older docs, such as "Allow for session". The real label is `Allow for this session`.

## 9. Open checks before filming (UNVERIFIED)

1. Capture all five approval pages in a real window. The contents above come from the page model; spacing, colours and JSON highlighting do not.
2. `debug_control` pause with the demo's real debug adapter, if that shot is wanted.
3. That the grammar download host (GitHub releases) is reachable while recording.
4. How ChatGPT and Claude display `execute`, `pending_approval`, `ApprovalDenied` and the 403 scope challenge.
5. Whether the chosen client has fetched the current tool list, which decides between the 10 minute and the 120 second countdown.
