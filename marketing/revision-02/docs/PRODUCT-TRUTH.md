# Product truth for revision 02

What CodeMCP 0.6.0 really shows and does, read from source on 2026-12-29. UI and copy in the film are checked against this file.
Quoted text is verbatim. Paths are from the repository root, with these short names:

| Short | Path |
|---|---|
| `ext/` | `extensions/codemcp/src/` |
| `gw/` | `crates/gateway/src/` |
| `en` | `extensions/codemcp/l10n/en.json` |
| `rev01/` | `marketing/revision-01/src/scenes/` |

## 1. Approval page

### What `edit_file` shows

**It is not a diff.** The page shows the requested edits as pretty-printed JSON under "Exact edits as requested"
(`gw/governance.rs:559-564`, `ext/ui/approval-preview.ts:189-192`). Keys are sorted, so `newText` comes **before** `oldText`, and
`edits` before `path`. Line breaks inside the strings appear as a literal `\n`. The exact text for our demo is
`demo/captured/approval.json`.

The page opens by itself as an editor tab titled "CodeMCP approval" in the active group and takes the focus. No notification comes
first (`ext/ui/approval-vscode.ts:37-39,79`, `en:2723`, `docs/guides/editor-ui.md:210-212`).

Top to bottom, for one local folder (`ext/webview/approval/DecisionPage.tsx:71-135`, `ext/ui/approval-detail.ts:215-286`):

1. Header bar: CodeMCP mark, `CodeMCP · edit_file`; the workspace name at the right.
2. Title "Review file change"; at the right a clock icon and "Awaiting decision".
3. "A client wants to change files in the active workspace."
4. Code block. Bar: code icon, "Exact edits as requested", an icon button (tooltip "Wrap lines"), "Copy", "Open in Editor". Body: line
   numbers, wrapped lines, syntax colours.
5. Facts: "Requested by" = `<principal> via <transport>`; "Workspace" = `checkout — Local`.
6. Facts: "File" = `src/payments/charge.ts`; "Workspace root index" = `0`.
7. "1 edit(s)"
8. `- replace “<old text>” with “<new text>”`, with real line breaks (`gw/governance.rs:804-825`).
9. Closed disclosure "Gateway details · ID <12 hex digits>" (tool, request ID, all gateway lines).
10. "Decision scope": "Allow once applies only to this request. Denying it leaves the workspace unchanged." and "Closing this tab,
    pressing Escape or letting the request expire denies it."
11. Footer that never scrolls away. Left: lock icon "No changes applied"; clock icon "Expires in 9 min 42 s. After that this request is
    denied." Right, in this order: **Deny**, **Allow for this session**, **Allow once**. Under the buttons, right-aligned: "Allow changes
    to this path for the session".

Strings: `en:424,432,440,2612-2722,4203-4206,4223,4229`.

**Focus:** Deny has the focus when the page opens. Allow once is never the default (`DecisionPage.tsx:60-62,111-119`). Escape denies
(`ext/ui/decision-controller.ts:67`). Deny is outlined with red text; Allow once is the filled accent button; Allow for this session is
grey.

**Requested by** shows an internal id, not a product name: `openai-tunnel via openai-tunnel`, `oauth:<16 hex> via oauth`, or
`local-token via local-http` (`ext/ui/approval-detail.ts:125`, `gw/tunnel.rs:18,34-35`, `gw/oauth_origin.rs:387`,
`gw/oauth_manager.rs:1341`, `gw/http.rs:24,313`). A client's `intent` text is sent to the window but this page does not show it.

**No session button:** files whose location can run code later (`package.json`, `Makefile`, anything in `.github`, `.vscode`, `.git`, ...)
get only Deny and Allow once, plus a warning line (`gw/governance.rs:170-196,622,712-721`).

### After the decision

There is **no "Approved" or "Allowed" page and no before/after wording**. A click changes the status to a check mark and "Decision
sent" and disables every button; the host then closes the tab at once and returns the focus to the editor
(`DecisionPage.tsx:83-86`, `ext/ui/approval-detail.ts:430`, `ext/ui/approval-vscode.ts:49-55`). "No changes applied" is static text and does
not change. On expiry the countdown reads "0 s (expired)" (`en:4392`), the status is "Expired", and Allow is disabled.

### Expiry

| Caller | Time |
|---|---|
| Client that knows `wait` (normal case) | 10 minutes (`gw/config.rs:79`) |
| Client with an old tool list, or a subagent run | 120 seconds (`gw/config.rs:77`, setting `codemcp.timeouts.waitSeconds`) |
| Call made by code in an `execute` cell | never longer than the cell; its default is 120 seconds (`gw/backend.rs:283-287`) |

Format: "2 min 05 s" from one minute up, "40 s" below. The client itself is answered after about 20 seconds with `pending_approval` and
collects the result later (`gw/config.rs:78`, `docs/guides/permissions-and-operations.md:124-132`).

### Which approval does show a diff

| Tool | Page title | Main block | Buttons |
|---|---|---|---|
| `edit_file`, `edit_lines` | Review file change | "Exact edits as requested" (JSON) | Deny, Allow for this session, Allow once |
| `write_file` | Review file change | "Complete content of the new file ..." or "Complete new content (replaces ...)" | same |
| `edit_apply` | Review file change | **unified diff** | Deny, Allow once |
| `git_commit_apply` | Review file change | "Commit plan plan-..." as text, no file contents | Deny, Allow once |
| `run_command`, `test_run` | Review command | "Exact command" | Deny, Allow for this session, Allow once |
| `execute` (code) | Review command | "Exact code" | Deny, Allow for this session, Allow once |
| `subagent_start` | Review subagent start | the whole task | Deny, Allow once |

`edit_apply` applies a proposal made by `ast_rewrite`, `lsp_rename` or `git_resolve_preview`; `edit_file` never makes one. Its block names
the single file, shows `+1 −1`, old and new line numbers, a sign column and tinted lines, and has "Open native diff" and "View patch". At the
top right it says "1 file · TypeScript" (`ext/components/app/code-viewer.tsx:44-61,95-112`, `ext/ui/approval-detail.ts:140-148,233,241-247`).
Tints are the editor theme's own diff colours, else `rgb(0 160 0 / 0.15)` and `rgb(200 0 0 / 0.15)` (`ext/theme/globals.css:143-144`).

The commit page reads: "Branch main; commits in order:", "1. fix(payments): ...", the files, "Your own staged changes are not included.
Hooks run. Nothing is pushed." (`ext/workspace/gitops.ts:488-502`).

Command pages also state "The command runs with your permissions." (`en:2675`).

### Look

Tokens (`ext/theme/tokens.css:7-96`):

| Token | Light | Dark |
|---|---|---|
| `--ds-bg` page | `#fefdf8` | `#1d1d1b` |
| `--ds-surface-1` | `#f7f6f0` | `#252523` |
| `--ds-surface-2` secondary button | `#eae8e2` | `#2a2a28` |
| `--ds-elevated` | `#ffffff` | `#292927` |
| `--ds-text` / `-2` / `-3` | `#1f1e1b` / `#57554e` / `#6b685f` | `#ecebe6` / `#bbb8ae` / `#99968c` |
| `--ds-line` | `rgb(61 57 41 / 0.11)` | `rgb(236 234 225 / 0.1)` |
| `--ds-line-strong` | `rgb(61 57 41 / 0.2)` | `rgb(236 234 225 / 0.19)` |
| `--ds-accent` decoration | `#d97757` | `#d97757` |
| `--ds-accent-fill` filled button, focus ring | `#a94626` | `#e2997c` |
| `--ds-accent-contrast` text on it | `#ffffff` | `#1c1c1c` |
| `--ds-accent-text` links | `#9c4a2c` | `#e2997c` |
| `--ds-success` | `#2f7a46` | `#7bc08f` |
| `--ds-warning` "Awaiting decision" | `#855800` | `#e0b25a` |
| `--ds-danger` "Deny" | `#b3362b` | `#f08579` |
| `--ds-info` | `#2f66a8` | `#85b3e8` |

- Radii 4, 6 and 8 px. Code block 6 px. Buttons `calc(0.5rem * 0.8)` (`ext/theme/globals.css:47,62`).
- Fonts are the editor's: `--vscode-font-family` at 13 px, and `--vscode-editor-font-family` for code. CodeMCP ships no font of its own.
- Title: base + 7 px, weight 650, letter spacing −0.015em (`ext/theme/console.css:73`). Content at most 920 px wide, padding 28 × 32 px,
  header 48 px high, footer padding 14 × 32 px (`console.css:573-585`).
- Motion is `120ms ease`. The page has no entrance animation. Only floating layers have a shadow.

### Since revision 01

`rev01/gate/ApprovalPage.tsx` was right about the JSON, the button order and the focus. Differences:

- It shows "ChatGPT via openai-tunnel" (`rev01/gate/data.ts:14`). The product shows `openai-tunnel via openai-tunnel`.
- It leaves out line 8 ("- replace ...") and the closed "Gateway details" row, and draws all facts in one card. The product has two plain
  groups without a card.
- It tints the old and new strings of the JSON red and green. The product does not.
- The "Allowed once" chips in `rev01/green/index.tsx` are film graphics, not VS Code UI. "✅ Allowed once" exists only in Telegram.

## 2. Permission modes

In the order offered (`gw/policy.rs:54-60,92-96`; matrix `:117-130`):

| Mode | Read | Write | Execute | Network | Control |
|---|---|---|---|---|---|
| Read Only | allow | deny | deny | deny | deny |
| **Ask for Approval** (default, `:72`) | allow | ask | ask | ask | ask |
| Auto Execute | allow | ask | auto | ask | ask |
| Trusted Workspace | allow | auto | auto | ask | ask |
| Full Control | allow | auto | auto | auto | auto |

Default mode, in the product's words: "Reads run. Every change, command, web action and control asks you first." (`en:1270`)

| Question | Answer in the default mode |
|---|---|
| Reads, search, references, diagnostics, `git_diff` | never ask |
| `git_commit_plan` | does not ask; it is a read and stages nothing (`gw/tools.rs:295-300`) |
| `git_commit_apply` | **asks every time**, no session grant (`gw/governance.rs:607`) |
| `test_run` | **asks**; it is an execute call. "Allow for this session" covers only the identical command and arguments (`:600-602,658-660`) |
| `execute` with code | **asks**, even when the code only reads |
| `execute` with `action: "call"` | asks only when the called tool asks |
| Plan tools | never ask, except `plan_delete` (`:59-61`) |
| Stopping one's own process, test, subagent or browser session | never asks, in any mode (`:65-77`) |

The mode is stored per workspace. Changing it ends session grants. Session grants also end after one hour or when the workspace is
handed over (`docs/reference/tools.md:162-164`).

## 3. Code mode

- Default mode. Clients see exactly **two** tools: `search` and `execute` (`docs/reference/mcp-modes.md:8-11`). Direct mode lists every
  native tool.
- **148 native tools** today, from `codemcp-gateway --print-tools`: 77 read, 23 write, 13 execute, 5 network, 30 control. 40 are
  `browser_*` and 19 `plan_*`. `execute` is one of the 148; `search` is not. Tools of upstream MCP servers and workflows come on top.
- `search {query, limit?, category?, detail?}` returns `{results: [{name, title, category, summary, signature}], total}`. Default limit 5
  (`mcp-modes.md:44-64`).
- `execute {action: "call", tool, args}` calls one native tool: `{"action":"call","tool":"read_file","args":{"path":"README.md"}}`.
- `execute {language: "py"|"js"|"ts", code, ...}` (`action: "run"`, the default) runs a cell. Inside, `await tool.search_text(query="...")`
  calls native tools. Approving the cell approves nothing it calls (`mcp-modes.md:66-138`).
- Code cells are not sandboxed; the approval page says so: "Arbitrary code, not a sandbox. ..." (`en:2622`).

Since revision 01: still true. Its Python cell needs its own approval before it runs, which that film does not show. `eval`, `approval_wait`
and `agent_*` no longer exist (`CHANGELOG.md:71-76`). `rev01/two-tools/tools.ts` was generated earlier; regenerate it.

## 4. Plan mode

Tools: `plan_mode_enter`, `plan_create`, `plan_read`, `plan_list`, `plan_history`, `plan_status`, `plan_lint`, `plan_update`, `plan_patch`,
`plan_ledger_update`, `plan_comment`, `plan_submit`, `plan_withdraw`, `plan_progress`, `plan_complete`, `plan_implement_prompt`,
`plan_archive`, `plan_restore`, `plan_delete` (`gw/plan_tools.rs:86-219`).

Flow:

1. The agent calls `plan_mode_enter`. It limits that **one session**, not the workspace.
2. It reads code and writes a plan: a Markdown text and a ledger (decisions, open items, risks, sources, steps).
3. `plan_submit` marks it for review. It opens no page. The plan appears in Control Center → Work → **Plans** under "Awaiting review",
   with a badge.
4. The person presses **Review** and reads the whole plan.
5. After approval, "Copy Implement Prompt" hands the approved revision to an agent.

While planning, reads, plan editing and read-only subagents work. Refused: all other writes, commands, tests, network, and
`plan_progress` / `plan_complete` (`gw/plan_mode.rs:33-39,317-326`). Only the owner ends plan mode ("End Plan Mode"), or it expires when
idle (24 hours, or 1 hour for a session identified by `Mcp-Session-Id`). It is a cooperative guard, not a security boundary
(`docs/concepts/security.md:49-56`).

**Who approves:** only a person, only on the review page in VS Code. No tool, Telegram button, session grant or Full Control can do it
(`ext/ui/plans-review.ts:1-9`).

Review page, top to bottom (`plans-review.ts:137-190`, `en:3576-3637`; the same page shell as approvals):

1. Header "CodeMCP"; title "Review plan: <title>"; "Awaiting decision".
2. "Read all of it. Approving pins revision 1 and both hashes shown here."
3. "An agent wrote this plan. Treat every line as untrusted text until you have read it."
4. Facts: Plan, Workspace, Status (`in_review`), Revision, Ledger version, Body hash, Ledger hash, Size, Written by.
5. "The checks found nothing to report.", or "Checks" with the findings.
6. "Preview" (rendered Markdown), "Markdown source (exact)", "Ledger".
7. "Changes since the approved revision N" and "Ledger changes since the approved version N", or "No earlier revision was approved, so there
   is nothing to compare with."
8. "Decision scope": "Closing this tab, Escape, changing workspace or restarting the editor decide nothing. Approval is recorded only by
   the Approve button."
9. Footer: "Comment for the agent (optional)" with placeholder "What should change?". Buttons in this order: **Close without deciding**
   (has the focus), **Send back to draft**, **Approve and end that session's Plan Mode** (only while the submitting session still plans),
   **Approve**.

There is no countdown. Afterwards VS Code shows the message: Approved "<title>", revision N. Agents can now read it.

**Approving a plan allows nothing to run.** Edits, commands and commits still ask as the permission mode says.

Revision 01 did not show plan mode.

## 5. Subagent

`subagent_start` gives **one bounded task to a model API the owner configured** with their own key. It is off by default. A run is not a
conversation: no follow-ups, no child agents, one result (`docs/guides/subagent.md:5-11`, `CHANGELOG.md:71`).

- **Peer communication between agents does not exist.** A run sees nothing of the client's conversation, cannot message another run,
  and cannot start one (`gw/subagent/authority.rs:132`). Several runs can work at the same time; only the client reads their results.
- Starting one asks every time, except in Full Control. The page is "Review subagent start": "A client wants to start a subagent on your
  model API." and shows the whole task. Each change the run wants asks again, with "A subagent run asks for this: a model proposed it, not
  you and not a client directly." (`en:2615,2617`)
- Default scope `read`. Scopes can go up to `write`, `execute`, `network`; never `control`. The owner's ceiling starts at `read`.
- Limits: 4 runs at once, 16 more queued, 8 unfinished per client. Default budget 30 model requests, 100 tool calls, 1,000,000 tokens,
  1200 seconds. Task at most 4000 characters (`subagent.md:106-118`, `gw/subagent/service.rs:27-29`, `gw/subagent/config.rs:16`).
- Runs live in memory only; a gateway restart forgets them.
- UI, Control Center → Work → **Subagent**: tabs "Runs", "Models & Providers", "Routing & Limits"; filters All, Running, Waiting,
  Completed, Not completed; badge "Ready"; "Result (reported by the model)"; "The model wrote this. CodeMCP has not verified it: check
  changes in the workspace itself." (`en:2183-2237`)
- Built-in providers: OpenRouter, OpenAI, Anthropic, DeepSeek, Google Gemini, Mistral, xAI, Groq, or a custom gateway.

Since revision 01: new in 0.6.0. The older ChatGPT Web and Gemini Web website agents were **removed** (`CHANGELOG.md:222`).

## 6. Clients, connections, places

**Clients.** The product says "ChatGPT, Claude or any other AI client" (`README.md:19`). There is a step-by-step guide only for ChatGPT
(`docs/connections/chatgpt-setup.md`). Gemini is named for its custom MCP connector (`docs/connections/oauth.md:61`). Codex CLI appears only
as a passed OAuth test; ChatGPT and Claude on the web are **not tested** as OAuth clients (`docs/development/compatibility.md:63`). No other
client has a guide.

**Connections** (`docs/connections/overview.md:8-13`). All are off until turned on.

| Name in the Control Center | What it is |
|---|---|
| Local MCP | HTTP on this machine only, with a bearer token |
| OpenAI | OpenAI Secure MCP Tunnel, outbound only |
| Cloudflare Named | tunnel on your own hostname, with Cloudflare Access or OAuth |
| Cloudflare Quick | temporary public address; read-only with a bearer token |

OAuth 2.1 sign-in for hosted clients is approved in VS Code. Each client is approved once, for one workspace, and can be revoked.

**Where a project can live:** local, WSL, SSH or a Dev Container; CodeMCP runs on the host where the project is. Only local and WSL are
tested. SSH and Dev Containers use the same mechanism but are not tested (`README.md:24,54`). Codespaces is not tested either.

**One active workspace:** one per machine, with an explicit **Activate here**. Another window takes over by activation; nothing activates on
focus or reload (`docs/concepts/coordination.md:5-6`). A local window and a WSL window count as two hosts, each with its own active
workspace. A window with several folders is one workspace. Calls meant for the old workspace fail; they are never sent to the new one.

## 7. One line each

- **Telegram approvals:** opt-in and off by default; an owner account you paired can answer Allow once, Allow for session or Deny in a
  private bot chat, the first answer there or in VS Code wins, and commit plans and stored edit proposals can only be denied there
  (`docs/integrations/telegram.md:88-98`). An `edit_file` request can be allowed there. Buttons: "✅ Allow once", "🔁 Allow for session",
  "🚫 Deny" (`crates/gateway/locales/en.toml:18,26,27`). Telegram cannot change the permission mode or run a tool, and its bot chats are not
  end-to-end encrypted.
- **Browser:** `browser_*` tools drive Camoufox, a Firefox-based browser that CodeMCP installs, never your own browser or tabs; opening,
  navigating, clicking and typing ask in the default mode, and private addresses such as `localhost` are refused unless you allow them
  (`docs/guides/browser.md:9-13,35-51`).
- **Memory:** a private SQLite store per workspace on the machine where the project lives, never in the project; saving asks, and a note
  from an AI client stays "unverified" until you verify it (`docs/guides/memory-and-skills.md:50-79`).
- **Call history:** every tool call that reaches CodeMCP is recorded locally with input, output and approval outcome, with credentials masked;
  no AI client can read it; kept 30 days by default (`docs/guides/activity-and-call-history.md:7-43`).
- **System notification:** optional, only while VS Code is in the background, and it says only that something is waiting (`extensions/codemcp/package.nls.json:126`).

Since revision 01: its browser card shows `localhost:3000/checkout` (`rev01/anywhere/moments.tsx:129`), which is refused by default.

## 8. Control Center and sidebar

**Control Center** is one editor tab. Header: workspace name (press to switch), Overview, four menus, search ("Find a page"), status chip
(`ext/ui/presentation/shell.ts:51-57`, `en:3236-3238`):

| Menu | Items |
|---|---|
| Overview | |
| Work | Operations, Subagent, Plans, Tools & Data |
| Access | Connections, Authentication, Permissions |
| Integrations | Capabilities, Browser, Telegram |
| System | Runtimes & Assets, Diagnostics, Settings, What's New, About |

It can start a review but never approves anything itself.

**Sidebar** (`ext/ui/presentation/sidebar.ts:69-137`): one section, "Workspace". Rows: the workspace name, Gateway, Authentication, Subagent,
Permissions, Operations, browser. Main button **Activate here**.

Status words:

| Where | Words |
|---|---|
| Workspace | "Active in this window", "Active in another window", "Not active", "Handing off…" |
| Gateway | "Ready", "Starting…", "Ready, limited" |
| Headline | "Ready: this workspace is active", "Ready, but no workspace is active" |
| Operations | "0 running", "1 running · 1 approval waiting" style counts |
| OpenAI tunnel | "Connected", "Connecting…", "Credentials rejected" |
| Local MCP | "On (this machine only)", "Off" |
| Cloudflare | "Ready (connector registered, routes received)", "Running (public URL)", "Not set up" |

There is no "ChatGPT connected" status: rows name the transport, not the AI product.

## 9. Unsaved edits and credential files

- `read_file` returns the **unsaved editor text** when a file is open with changes, else the text on disk (`ext/workspace/files.ts:108-139`).
  The result says `source: "editorBuffer"` and `dirty: true`. Safe line: "It reads what is in your editor, unsaved changes included."
- `search_text` also searches unsaved text. `git_diff` does not; tests and Git see only what is saved.
- `edit_file` goes through the editor and can be undone. **Without `save: true` the change stays unsaved**, so a test would still run the old
  code and `git_commit_plan` refuses the file (`ext/workspace/catalog.ts:362`, `ext/workspace/gitops.ts:614`). The demo call uses `save: true`.
- Credential files (`.env`, `.env.*` except examples and templates, `.npmrc`, `*.pem`, `*.key`, `id_rsa`, `.ssh/`, ...) are refused by the
  file, search and edit tools: "this file holds credentials; CodeMCP does not return it to MCP clients. Open it in the editor yourself."
  (`ext/workspace/fsguard.ts:13-26,43`). Every permission mode keeps this.
- It is a safety net, not a guarantee: an approved command or code cell can read anything the user can (`fsguard.ts:9-12`).

## 10. License and publishing

MIT (`LICENSE:1`). Extension `mewisme.codemcp`, on **VS Marketplace** and **Open VSX** (`README.md:9-12,59`). VS Code 1.82.0 or newer,
Stable only. Packages: Windows x64, Linux x64 and arm64, macOS Apple silicon and Intel. Packages are unsigned.

## 11. Tools in the film

`?` marks an optional argument. Every tool with a path also takes `root?`, `rootId?`, `rootTopology?`; every tool with effects takes
`idempotencyKey?` and `intent?`. Schemas: `gw/tools.rs:107-172,295-314,512-518`, `gw/plan_tools.rs:176-181`.

| Tool | Arguments | Result (main fields) |
|---|---|---|
| `search_text` | `query`, `regex?`, `caseSensitive?`, `glob?`, `maxResults?` (100) | `{root, matches: [{path, line, column, text}], scannedFiles, skippedFiles, truncated, filesTruncated}`; the first match of each line, any letter case by default |
| `read_file` | `path`, `offset?`, `maxBytes?`, `startLine?`, `endLine?`, `anchors?`, `outline?` | the text, with `{path, source, dirty, version, revision, lineCount, startLine, endLine, truncated}` |
| `find_references` | `path`, `line`, `column` (1-based), `includeDeclaration?`, `maxResults?` | `{count, truncated, outsideWorkspace, locations: [{root, path, line, column}]}`, without the declaration |
| `get_diagnostics` | `path?`, `severity?` (warning), `maxResults?` | `{count, truncated, diagnostics: [{path, line, column, endLine, endColumn, severity, message, source, code}]}` |
| `test_run` | `command`, `cwd?`, `timeoutMs?`, `shell?`, `report?` (`{format: junit or tap, path}`), `wait?`, `rerunOf?` | `{runId, state, exitCode, durationMs, reportStatus, counts?, resultSource}`; text "<runId>: failed" |
| `edit_file` | `path`, `edits: [{oldText, newText, replaceAll?}]`, `expectedRevision?`, `expectedVersion?`, `save?` | `{path, applied, revisionAfter, version, dirty, verified, saved}`; text "Edited src/payments/charge.ts: 1 replacement(s); document version 2." |
| `git_commit_plan` | `groups: [{message, files: [{path, hunks?}], dependsOn?, evidence?}]`, or `draftId` + `message`; `includeStaged?` | `{valid, planId, planDigest, order, groups, base, expiresInMs}`; "Nothing was staged or committed; apply it with git_commit_apply." |
| `git_commit_apply` | `planId`, `planDigest?` | `{applied, commits: [{commit, subject, paths, verified}], head, branch, userStagedPreserved}`; "Created 1 commit(s) on main: 1e0590f823. Nothing was pushed." |
| `plan_submit` | `planId`, `expectedRevision`, `expectedLedgerVersion` | "Submitted revision 1 for review. ..." |

- `test_run` does not return the test output or name the failed test. Without a `report` it knows only the exit status; `test_failures`
  then returns the last output (`ext/workspace/exec-tools.ts:184-206,250-271`).
- `find_references` and `get_diagnostics` answer what the editor's language server knows; neither is proof of completeness.
- `git_commit_plan` accepts only Conventional Commits messages.
- Results: `search_text` `ext/workspace/catalog.ts:154-223`, `find_references` `:272-280`, `get_diagnostics` `:227-251`, `edit_file` `:346-365`,
  `plan_submit` `:805`; commits `ext/workspace/gitops.ts:682,1024-1037`.

The demo project (`marketing/revision-02/demo/`) has no type error, so `get_diagnostics` returns `count: 0` there.

## Claims the film must not make

1. "`edit_file` shows a diff to approve." It shows JSON. A diff needs `edit_apply`, or the editor's own Git diff after the change.
2. "Nothing ever runs without asking" or "you approve every step". Reads never ask, and three modes run some work without a prompt. Safe: "By
   default, every change asks first."
3. "Approve once and it runs the tests and commits." Edit, test and commit are three decisions.
4. "Approving a plan lets the agent build it."
5. "Sandboxed", "isolated" or "cannot harm your machine". An approved command has the user's full rights.
6. "Your code never leaves your machine." Results go to the AI client, and a subagent's task and reads go to the model provider.
7. "Your secrets are safe" or "it can never read `.env`". Safe: "Its file tools refuse credential files."
8. "Agents talk to each other", swarms, teams, or child agents.
9. Subagents that work out of the box, are free, or are powered by CodeMCP. They need the owner's API key and start switched off.
10. "Works with Codex, Cursor, ..." as supported products, or logos that suggest a partnership. Safe: "ChatGPT, Claude or any other AI client".
11. "Tested on SSH and Dev Containers." Safe: "local, WSL, SSH or a Dev Container".
12. Several workspaces active at the same time on one machine.
13. Telegram as a remote control for everything, on by default, able to allow commits, or end-to-end encrypted.
14. That it uses your own browser, your open tabs or your sign-ins, or that it opens `localhost` by default.
15. Automatic push, pull request, merge or deployment. Commits are local; nothing is pushed.
16. That CodeMCP finds or fixes the bug. The AI client does; CodeMCP gives it the tools and asks the person.
17. An "Approved ✓" state on the VS Code approval page, or "ChatGPT" as the requester on it.
18. "150 tools" or "150+". It is 148; "more than 140" is safe.
19. Any editor other than Microsoft VS Code Stable.
20. Speed, token savings, user counts or security certification.
