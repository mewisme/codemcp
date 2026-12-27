# Editor UI

**Language:** English · [Tiếng Việt](../vi/guides/editor-ui.md).

CodeMCP is operated from the editor: one sidebar view, the **Control Center** (one editor tab), Quick Picks,
Quick Pick confirmations, the status bar and Settings. There is no CLI, TUI or admin website. The threat model of the Control Center page is in
[security](../concepts/security.md#control-center-forms).

**What a person does, always.** CodeMCP never sends a message to ChatGPT Web. For each chat task you open the
provider's chat, send the prompt yourself and paste the reply back; every surface that mentions chat tasks says so, and
nothing is labelled automatic.

The status bar item shows the CodeMCP glyph, followed by a spinner, warning or error sign while something needs
attention; pressing it opens the Control Center. In the sidebar, the Authentication row names the methods that are on
(such as "OAuth + Bearer") and any approvals waiting.

## Sidebar (Activity Bar → CodeMCP)

One view, drawn by CodeMCP, that follows the editor's theme. The header opens the Control Center; its menu has Refresh,
Show operations, Choose workspace, Set permission mode, Stop eligible & deactivate (when this window holds the workspace),
Copy diagnostics, Settings and About.

| Section | Shows | What you can do |
| --- | --- | --- |
| Workspace | the workspace and whether it is active here; the gateway, authentication and managed agents (once reported), the permission mode, and what is running or waiting for approval | **Activate here** or **Reconcile** as a button when that is the next step; Deactivate as an icon; the row menus: Choose workspace, Local MCP HTTP on/off, Copy connection, Restart gateway, OAuth review/clients/URL, Show managed agents, Change mode |
| Chat Tasks | tasks grouped into *Needs attention*, *Active* and *Recent*: purpose, state, provider and attempt. With no task, one short line and a help button | the next step beside the state (Open chat, Paste reply, Sign in, Start again, Show reply); the row menu adds Copy prompt and Cancel… |
| Accounts | the sign-in of ChatGPT Web and Gemini Web and the browser | Sign in, Done signing in or Check sign-in beside the state; the row menu: Sign in again, Disconnect, Forget sign-in data…, Test browser, Close all sessions |

Row menus appear on hover and keyboard focus (always where there is no hover) and also open on right-click. Clicking a
row **only opens the matching Control Center page**. No row restarts, cancels, disconnects, forgets, signs in or deletes;
those are separate actions with their own confirmation. Failed states say why (`Chat tasks unavailable` with the reason;
`Gateway unavailable` instead of any account state when the gateway is not attached).

## Control Center (`CodeMCP: Open Control Center`, or the status bar item)

One tab per window; opening it again reveals it. Reloading the window, or switching away from the tab, restores the section and any
**non-secret** edits that were not saved yet (a typed secret is never kept). One header holds the workspace (press it to pick a window), **Overview**, the menus **Work** (Operations, Agents, Plans, Tools & data), **Access** (Connections, Authentication, Permissions), **Integrations** (Agent backends, Browser, Telegram) and **System** (Runtimes & assets, Diagnostics, Settings, What's new, About), a search button and the gateway state. **Find a page** searches every page and section; arrow keys move, Enter opens, Escape closes. Pages are 640 to 1440 px wide and centred; a narrower editor scrolls the page sideways (dialogs, the sidebar, approval pages and the live viewer use their real width). When translated labels would not fit, the menus become a **Pages** button. Lists with details keep a resizable split while there is room; on pages narrower than 860 px the details open directly under the chosen row (one at a time, and it can be collapsed). Vocabulary: *CodeMCP* is the extension and its runtime, an *MCP client* is a caller, a *backend* is where a managed agent runs, an *account* is the sign-in of a web
backend (ChatGPT Web, Gemini Web), a *chat task* is the workflow you carry out by hand, a *browser* is a runtime adapter.

| Destination | Shows | Actions |
| --- | --- | --- |
| Overview | one next step, work in progress (operations and chat tasks), workspace access (permission mode, connections) and the environment (runtimes, browser) | Review tasks, All operations, Workspace actions (activate, deactivate, choose workspace) |
| Operations | a table of everything CodeMCP runs for this workspace (tool calls, processes, test runs, debug sessions, browser sessions, chat tasks, code kernels and cells, program downloads): caller, how it arrived, state, duration, whether a stop was requested or confirmed; filters by kind and state; what blocks Deactivate; approvals waiting (metadata only); the newest execution logs with kind, state, size and age ([guide](permissions-and-operations.md#execution-logs)) | Stop… (per row; a disabled Stop says why), Open log (per row that has a log), Stop eligible & Deactivate…, Clean up completed terminals, Clear logs of this workspace / of all workspaces, Reconcile workspace… (unknown outcomes only) |
| Permissions | the five modes as a radio group; the details of each say what it allows per category (words, not colour), and the mode in use is marked apart from the one you are only looking at; what no mode changes | **Switch to** a mode (Full Control asks you to confirm), Reset to Ask for Approval |
| Plans | the work plans of this workspace (status, revision, approval, progress, a badge for plans waiting for your review); for the chosen plan the Markdown source, the ledger (locked decisions, open items with the blocking ones marked, risks, sources, the step graph), lint errors and warnings, the history and the implement prompt; and the **Plan Mode sessions** table (which MCP sessions are in plan mode, when each expires) ([tools](../reference/tools.md#plan-mode)) | Review… (opens the review page: the full plan, ledger, lint, diff against the previous approval and both hashes; Approve, Approve and end that session's plan mode, Send back with a comment, Close), Edit in editor (`codemcp-plan:` document, saves are compare-and-swap), Lock decision, Comment, Archive, Delete…, Copy Implement Prompt, End a plan mode session, Enroll a session as a main agent. Approving is possible only here: no tool, Telegram answer or session grant can approve a plan |
| Chat Tasks | the manual-workflow note first, filters (All, Needs you, In progress, Blocked or failed, Finished), the task list, and for the chosen task its status, provider, chat mode, attempt, parent, whether a reply is stored (never its text), and the four steps of a chat task | Open chat, Copy prompt, Paste reply, Sign in, Cancel…, Start again…, Show reply (opens it as untrusted text in an editor) |
| Managed Agents | the tree of managed agents with a state word and meaning each, and for the chosen agent its backend and current route, failover history, usage, attempts, progress, journal, the canonical result and, separately and folded, the last visible reply of a chat page; a per-backend readiness table that links to the Agent backends page | Cancel agent, Copy result, Open in Operations, Open Agent backends |
| Agent backends | where managed agents may run, and nothing else: in the tabs **Backends**, **Routing**, **Model endpoints** and **Account settings**: one row per backend (ChatGPT Web, Gemini Web, Model API) that opens in place with its state, capacity and scope limit and, on a web backend, its **account** (sign-in state, when it was last verified, and for ChatGPT the privacy mode its chats use), the readiness checks, the failover order, how agents are placed (agents at once, helper agents, fallback for named backends, the guard for unclaimed sessions), paths agents may never touch, the model endpoints with their accounts and models, the default models by kind of work and the budget per agent ([guide](agent-backends.md)) | Enable, Disable, Check readiness, Sign in, Done signing in, Check sign-in, Disconnect, Forget sign-in data…, Set scope limit, Set budget, Move up / down, Set agents at once, Set helper agents, Deny a path, Add / Edit / Test / Remove an endpoint, Find models, Add a model, Add an account, Set key, Set models, Set default effort |
| Browser | the Camoufox hub in four tabs: **Overview** (the program's real state, counts), **Profiles** (tool profiles, who may use them, their mode; agent-backend profiles read-only), **Sessions** (owner, mode, tabs, live views) and **Settings** (engine, mode of private sessions, limits); see [Browser tools](browser.md) | Create / delete a profile, Give access / Take access away, Change the mode, Open the viewer, Close a session or tab, Restart in the other mode, Use Camoufox, Test |
| Connections | how a client or a hosted service reaches CodeMCP: one row per transport (Local MCP, OpenAI, Cloudflare Named, Cloudflare Quick) with its real state, the same as on Overview, the sidebar, Diagnostics and the activity panel; each opens its own screen (see Forms) | Copy URL, Test connection, Reconnect, Start/Stop tunnel, Set token / Update / Delete (Named), Copy connection (asks first) |
| Authentication | who may reach CodeMCP, separate from the transports, in tabs: **Sign-in**, **Bearer tokens**, **Requests**, **Authorized clients**, **Client IDs**, **Connection settings** and **Diagnostics** (see below; [bearer tokens](../connections/local-http.md#bearer-tokens)) | Switch authentication and its methods, Copy MCP URL, Run discovery check, Review pending connection…, Revoke…, Set HTTPS URL…, Create / edit / revoke / delete tokens |
| Runtimes & Assets | what `execute` runs on: Bun (channel, installed release, size, verification as recorded, download progress, offline and rate-limit warnings), Python (version and source, no path), grammar summary, active kernels without code or owners, running downloads, what is unavailable and why, the runtime settings and the trust notes ([guide](runtimes-and-assets.md)) | Retry, Reinstall…, Roll back…, Clean up…, Cancel download, Stop… and Reset… per kernel |
| Settings | every editable `codemcp.*` setting in one searchable page, grouped; each shows its default, where its value comes from and what saving does; the three deprecated keys are listed read-only | Save, Cancel, Reset to default per field |
| Diagnostics | every check with its state (tunnels counted by state, such as "2 active · 1 off"; optional services listed apart from the core ones), expected fallbacks, versions, protocol, bind address (loopback), tool count, recent requests | Copy diagnostics, Refresh, Settings, Restart gateway… |
| Tools & Data | Activity & Approvals (the live call history: search, filters, per-call input, output, changes and timeline, capture settings, export and clear; plus the approval queue and decisions, see [Activity and call history](activity-and-call-history.md)), Reviews & Experiments, **Changes** (recorded edits by caller with evidence, unsaved and untracked marks, and commit drafts with how many hunks are own, another caller's, to review or unattributed), **Runtime features** (a read-only inventory grouped as Connections, Authentication, Tools, Capabilities, Agents and Operations, each with its source and, when it is not fully available, why), Skills, Memory | Manage memory…, Open the live log, Diff (opens the editor's own HEAD ↔ working tree comparison of a listed file) |
| Capabilities | upstream MCP servers, their tools, prompts and resources, and the rules, prompts, agents, tools, workflows, profiles and bundles defined in files ([Capabilities](capabilities.md)) | Add, import, trust, connect, authorize or sign out, open source, select profile, apply a bundle |

**Activity.** The status chip in the header opens a small live panel over the current page: gateway, workspace, permission mode,
one row per connection (with **Manage**), sign-in methods, running operations and what is waiting for you (approvals,
connection requests, plans to review, Telegram pairings). Each row opens the matching page or tab; there are also links to
Permissions and Diagnostics and a button to activate the workspace when none is active. Failures come first, the chip names the worst one and keeps a warning while the permission mode is elevated, and a
source that did not answer is said to be unknown or incomplete, never "nothing". Escape or a click outside closes it.

Opening the Control Center never starts a browser, a sign-in or a network request. A page fetches only the facts it shows.

## Honest states and wording

State words are written once (`src/ui/presentation/copy.ts`) and derived once (`selectors.ts`):

- A missing answer is *unknown*, never *connected*. When the gateway detaches, everything fetched from it disappears.
- A sign-in is `Connected` only while a check inside the person's own browser is within its lifetime; older is
  `Sign-in needs checking`; never checked is `Not connected` or `Not verified`.
- Terms: unattended use of a consumer chat is blocked by the providers' terms (`docs/concepts/provider-terms.md`); the person signs in.
- Labels stay short; long text lives in tooltips and detail pages. External text (task prompts, provider messages,
  failure reasons) is flattened, bounded and stripped of paths, URL queries and token-like strings before it is shown.

## Refresh and cost

A fact (agents, accounts and browser, gateway facts, audit, reviews, skills, memory) is fetched only while a view or page
that shows it is visible, at its own cadence (agents 3 s, the rest 5–15 s), and only the newest answer from the gateway
that is still attached is applied. A view redraws only when what it would show changed, so selection, expansion and focus
survive.

## Forms

Routine configuration is edited on a page, not through a chain of Input Boxes. There are two places: **form editor tabs** for
objects you create or change as a whole, and **inline settings** on the Control Center pages for single values.

### Form editor tabs

These open in their own editor tab: **Bearer tokens** (create, edit), **endpoint profiles**, **custom gateways**, **model
details**, **model routing** (one tab per kind of work), the **Cloudflare Named Tunnel** (hostname and access policy), **OAuth
connector clients** (create) and **MCP servers** (add, edit). The same object opened from two places shows the same tab; for a
new object, CodeMCP first offers to continue an unfinished draft. A tab is a view over values held by the extension, not a
file: there is nothing on disk to open.

- **Manual apply.** Nothing is written until you press the main button in the footer or **Ctrl+S** (**Cmd+S** on macOS) while
  the tab is active. Auto Save, **Save**, **Save All**, switching tabs, hiding, closing and reloading apply nothing, and the tab
  never shows VS Code's dirty dot: it says **Not applied** beside the title instead.
- **Review and confirm.** A change that needs a decision (creating a token or an OAuth client, widening a token, moving the
  address of a profile or gateway, a risky Named Tunnel change, any MCP server write, which shows the file diff) first shows
  what is in use and what is proposed, with **Back** and a confirm button. Ctrl+S never presses the confirm button.
- **Drafts.** What you type is kept in the extension host's memory, never on disk. Closing a tab (Tab X, **Close All**) keeps an
  unapplied draft for **30 minutes**; **Close** in the tab or **Ctrl+W** (**Cmd+W**) asks whether to keep or discard it. The
  page the editor belongs to lists **Drafts in this window** below its tabs with **Continue editing** and **Discard draft**;
  **All drafts in this window** shows every one. Discarding asks first. Reloading the window loses every draft, removing a
  workspace folder drops the drafts that belonged to it, and a draft whose item was deleted or revoked is not offered again.
- **Changed elsewhere.** If the saved values changed since the tab started, nothing is written: the tab compares them and offers
  **Load current** (asks before it replaces your changes) or **Keep my changes**.
- **Review again.** If what you reviewed changes before you confirm (for example the permissions a token would really have),
  nothing is written and you check the effect and confirm again.
- **Loading failed.** If the current values cannot be read, the tab says so and offers **Retry**; your draft is kept.
- **Secrets** are never typed into a tab. A key or token is asked in a short masked dialog at the step that uses it, and a new
  token or client secret is shown once in a dialog with a copy button, even if the tab was closed meanwhile. A draft refuses
  values that look like a credential.
- **Partial writes** are reported: when only some fields were saved, the tab says which ones and keeps the rest in the draft.

### Inline settings

Everything else stays on its page: Connections → **OpenAI** (enable, tunnel ID) and **Local MCP**, **Browser**, account
sign-in checks in Agent backends, the connector name and agents at once, and **Settings** (every `codemcp.*` setting,
searchable). On the **Cloudflare Named** tab the on/off switch stays inline and **Edit** opens the form editor; Settings shows
the same switch and a summary, and a search for one of its fields leads there.

A form is described by the host (the registry in `src/ui/forms/registry.ts`); the page draws it from text nodes and can answer
only with field ids the host listed.

- **Draft rules**: nothing is saved while typing. A field edited and not saved is marked *(edited)*; a refresh from the editor, the
  gateway or `settings.json` updates untouched fields and never replaces what you are typing, the focus or the caret (it waits while an
  input method is composing). **Save** sends only the edited fields and shows *Saved* only after the host has written and read each
  value back; **Cancel** drops the edits; **Reset to default** is per field. Enter saves from a text field.
- **A change made elsewhere** while a form is open (for example in `settings.json` or another window) is flagged on the field with
  *Use the new value* / *Keep mine*, and Save refuses rather than overwriting; *Save only the fields that did not change elsewhere* saves the rest.
- **Secrets** (OpenAI API key, Named Tunnel token, Telegram bot token) are not fields: the page shows whether one is stored and
  asks for a new one in a masked dialog; removing one asks first. `CodeMCP: Cloudflare: Set Named Tunnel Token` and
  `CodeMCP: OpenAI Tunnel: Set ID and API Key` use the same dialogs (the OpenAI one asks for the tunnel ID too when none is set).
- **Asked first**: turning the Named Tunnel on, allowing private-network browsing, removing a secret. These use a confirmation with Cancel as the default.
- **Not atomic**: settings and secrets are separate stores, so a save applies `enabled` switches last, stops at the first failure and says which fields were applied and which were not.
- **Not forms** (kept, with their own confirmations): permission modes, turning managed agents on or off, Quick Tunnel, copying a connection or token, revoking grants, and the OS file pickers.

## OAuth connections (MCP clients)

OAuth is one more way an MCP client reaches CodeMCP, on its own HTTPS origin. The editor is where you turn it on and where you
approve each client once; the server side is described in `docs/connections/oauth.md`. Nothing here starts a tunnel: choosing OAuth only
configures CodeMCP, and the page shows the local address your own tunnel or proxy must route to.

**Control Center → Authentication.** *Sign-in* holds **Require authentication**, the **OAuth** and **Bearer token** switches and, per connection, what is accepted; *Requests* and *Authorized clients* the connections; *Connection settings* the HTTPS URL and tunnel; *Diagnostics* the discovery checks, advanced facts and troubleshooting. OAuth details and actions show only while OAuth is on. It keeps two facts apart: **discovery** (CodeMCP's own self-test of its metadata and endpoints) and **client authorization** (a real client that signed in and was approved). It reads *Discovery checks passed · Client authorization not verified* until a client has been approved, and a failure the gateway reports (for example `invalid_client`) stays visible as that failure.

- *Status badge*: Ready, Not configured, Needs an HTTPS URL, Off, Starting…, Unreachable, awaiting approval, Error, or Unknown
  when the gateway has not said. **Ready** appears only when the gateway reports `ready` and the last self-test, if there was
  one, passed; otherwise the badge says the test failed.
- *Authentication switches*: **OAuth** and **Bearer token** are independent; **Save changes** shows what will change,
  including the sessions that will end, and asks first ([details](../connections/oauth.md#authentication-methods)). Turning
  **Require authentication** off is refused while OAuth or a tunnel is configured, lasts only until the gateway restarts,
  and shows a warning banner on the page and an **Authentication** row in the sidebar.
- *Buttons* (when OAuth is on): **Copy MCP URL** (shown once the state is Ready or awaiting approval, otherwise the reason is
  given; it copies the public MCP URL and nothing secret), **Run discovery check** (each check as Passed or Failed, never raw
  JSON; it does not prove a client can sign in), **Review pending connection…** when a request waits. **Use my own HTTPS URL…**
  / **Change my own HTTPS URL…** is in *Connection settings* (an Input Box; an https origin only, checked like the gateway;
  empty hands the address back to CodeMCP, which uses the Named Tunnel in OAuth mode or a Quick Tunnel). Changing the HTTPS URL
  says first that every authorized client stops working.
- *Advanced*: local port, permissions offered, the development origin and a diagnostics line; *Troubleshooting*: the common
  causes in plain words (URL mismatch, metadata not reachable, unsupported registration, a failed PKCE step, refused
  authorization, an expired refresh token).
- *Authorized clients*: name and how sure the editor is who it is, permissions (**Execute** and **Control** marked high risk),
  connected / last used / expires, the workspace, status. A client approved for another workspace shows
  `Denied: approved for another workspace`. A DataTable shows 20 per server page, with Previous/Next and a total. **Revoke all** is above the table; **Revoke** is offered for active rows, **Delete** only for revoked rows, always after confirmation; a revoked or expired client reconnects by running its own connect flow, after which you approve it again.

**Approving a client.** When a client connects, the editor that holds the active workspace opens a themed page at once, titled
*"<client> wants to connect to this workspace"*; no notification comes first. The page has the same security properties as the
approval detail page: a strict CSP and nonce, text only, one decision, a message counts only from that page; closing it,
Escape, expiry and a changed workspace all deny). The page shows the client name with how it was identified (*Verified document
at <host>*, *Unverified (dynamic registration)*, *Known client*), the client ID, the **redirect address and host** (a loopback
redirect gets a warning that a local program can receive the response), the permissions asked for and allowed with a checkbox
each (**Control** starts unchecked, anything unchecked is removed from the grant, a permission that was not both requested and
allowed cannot be given), the workspace, a countdown, and the sentence *"This allows an MCP client to use CodeMCP tools in this
workspace. It does not sign you in to any website."* **Deny** is the focused default. If the page cannot open, the request is
denied and you are told (there is no Quick Pick fallback). Requests that arrive while a page is open wait their turn instead of
opening more tabs; *Review Pending OAuth Connection* brings the open page back. If the active workspace changed before you pressed
Approve, the answer is Deny and you are told why. The decision token of a request stays in the extension host; it is not in the page, a message, a setting or a log.

## Managed agents

A managed agent is a different thing from a chat task. It works on its own, with nobody at the keyboard, on a backend you turned on
on the **Agent backends** page ([guide](agent-backends.md)): a real chat in a managed browser tab (ChatGPT Web or Gemini
Web) typed into by script, whose model calls CodeMCP tools through your own connector, or a model API that CodeMCP calls itself (the
gateway side is in [chat tasks and managed agents](chat-tasks-and-managed-agents.md)). Every backend is off by default, every surface
labels the agent **managed (autonomous)**, and it is never merged with Chat Tasks: the page and the sidebar keep a separate pointer to
Chat Tasks ("you send and paste").

**Control Center → Managed Agents.**

- *Backends.* A table of every backend with its state and a link to **Agent backends**, where each web backend card holds its
  account (sign in, check), connector name and the other settings, and where a backend is turned on or off. The checklist, the
  terms question and the connector name are per backend there, not here; CodeMCP never signs in for you and never reads or shows a
  secret.
- *Agent backends.* Enabling a backend on the Agent backends page asks the same question (its terms risk, with **Cancel** the default
  and **I understand, enable**) for the three web backends; the `model-api` backend needs no acknowledgement.
- *Agents.* A tree (parent, then its subagents) with the state as a word and an icon, its one-line meaning, attempt and turn, the
  last completed response, the retry reason and how the child connected. States: Queued, Starting, Working, Finishing, Idle,
  **Recovering: stopping the old attempt**, **Recovering: waiting to retry**, Completed, Partly done, Blocked, Cancelled,
  Failed, Interrupted, **Outcome unknown**. "Needs your action" is never used: a managed agent never waits for you.
- *Details.* Backend and current route (for a model API agent: endpoint, account, model and effort), the failover history of the
  attempts, usage (requests, tokens, tool calls, time; no prices), progress lines the agent reported (bounded), checkpoint, journal and
  events; the **result**: its status and
  summary and the full text as plain text, worded "Reported by the child agent through agent_complete. CodeMCP has not verified
  it"; and, separately and collapsed by default, **Last visible ChatGPT reply (untrusted, not the result)**, text read from the page
  that is diagnostic only. The reply never appears in the result block and nothing in either is drawn as markup: control and
  bidirectional characters are shown as `⟦U+XXXX⟧` and the page renderer only ever sets text. Actions appear only when valid:
  **Cancel agent…** while the agent is not over, **Copy result** only when a result exists (it copies the result, never the reply),
  **Open in Operations** (managed agents are also listed there as *Managed agent*; stopping them from there is unchanged).
- *Cancel is honest.* After the confirmation the message is what the gateway reported: *Cancelled: CodeMCP confirmed the agent
  ended* only for a confirmed `cancelled`; `fencing` is *not confirmed yet: still closing its chat tab* and `unknown` is *the
  outcome is unknown*. Nothing is called stopped otherwise.

**Approvals.** Starting an unattended agent asks first like any `agent_spawn`, and the question says **AUTONOMOUS**, the backend, the
scopes, the agent's restrictions, the failover list and the whole task (a task over 4000 characters is refused); it is never covered by
a session grant. A request from a bound managed child arrives as an ordinary approval with `agentId` (`magent-…`) and `attempt`.
Like every approval it opens the approval page directly, which adds a **Managed agent** block: *"This was requested by
an autonomous managed child agent, not by you or a connected client directly."*, the agent id, the attempt, its task, how it
connected and its permissions, looked up from the gateway (and said to be unknown if the gateway cannot describe it). Everything in
the block is escaped like the rest of the page, and the decision rules are unchanged.

## Problem prompts

Copies a short prompt that hands a problem to the agent connected over MCP. Paste it into that agent's chat; it reads the context with [`problem_trace`](../reference/tools.md). Nothing is sent by the extension and no model is called.

| From | How |
| --- | --- |
| An error or warning in the editor | **Copy prompt for CodeMCP** in the hover (`codemcp.problems.hover`), or the Quick Fix |
| All problems of the open file (at most 20) | **CodeMCP: Copy Prompt for Problems in This File** |
| A stack trace in the terminal | select it, then **Copy Prompt from Terminal Selection** (context menu from VS Code 1.83, Command Palette on 1.82) |
| A stack trace in an editor or elsewhere | **Copy Prompt from Editor Selection** or **Copy Prompt from Clipboard Error** |

Captured problems are kept in memory only (at most 50) and are dropped when the workspace folders change or the window reloads; `path` and `line` still work then. Secrets are masked as in command logs, which is not complete: read a pasted trace before you hand it over. The window must be active for CodeMCP before the agent can read the problem.

## Settings (Settings → CodeMCP)

| Category | Settings |
| --- | --- |
| MCP & Security | `codemcp.approvals.timeoutSeconds` (applies when the gateway next starts), `codemcp.approvals.notifyWhenUnfocused` |
| Tunnels | `codemcp.openai.*`, `codemcp.cloudflare.*` (secrets are never settings; `cloudflaredPath`, `cloudflaredSha256` and `named.originPort` are deprecated and ignored; `named.authMode` is `access` or `oauth`) |
| Local MCP | `codemcp.localHttp.enabled` (machine scope, default off: no socket, token or `mcp-endpoint.json` while off) |
| Runtimes & downloads | `codemcp.eval.bun.enabled`, `.releaseChannel`, `.version`; `codemcp.eval.python.enabled`, `.interpreter`; `codemcp.assets.autoDownload`, `.updateCheckIntervalHours` ([Runtimes & Assets](runtimes-and-assets.md)) |
| Browser & accounts | `codemcp.browser.privateMode`, `codemcp.browser.agentMode`, `codemcp.browser.allowPrivateNetwork`, `codemcp.providers.verifyInContext` |

The Control Center → Settings page edits all 36 active settings at the user level (never at workspace level; a workspace value that would override one is reported, not ignored; the Named Tunnel fields are edited in their form tab) and lists the three deprecated keys read-only with their reason. It keeps no settings of its own; `CodeMCP: Open Settings` still opens the editor's Settings UI.

## Approvals

Approval prompts are themed pages (a tab with a strict CSP) that open directly in the active window's UI host (so for
Remote-SSH/WSL/Containers they open in the **local** editor) and are queued one at a time: a notification or Quick Pick never
comes first, and a new request never replaces the one on screen. Only the policy `ask` produces a
prompt: decisions made without asking (auto mode, deny) never open any UI. The Control Center can start a flow that asks, but it cannot approve
anything itself. Pending and recent decisions are listed under Work → Tools & data → Activity & Approvals. OAuth connection requests are a different
question (should this client connect at all) and use their own page (there is no notification or Quick Pick first), described under OAuth connections.

**What the page shows.** The exact thing that would run or be written, not a summary: the whole command with the shell the
workspace host really starts it with and its directory (`run_command`, `process_start`, `test_run`, `experiment_prepare`), a file's
whole new content (`write_file`), the requested edits (`edit_file`, `edit_lines`), a patch (`experiment_run`) and, for the code tool,
the code with its runtime (Python for `py`, Bun for `js`/`ts`). The gateway sends it with its SHA-256 and the extension checks
both. A subject larger than 256 KiB, or one that cannot be shown completely, is refused (Deny) rather than approved as a
summary; so is a stored proposal or plan that is out of date (Allow is not offered, only Deny). After a click on Allow the host
re-reads the stored subject and denies if it changed while the page was open.

**Open in Editor / Open Diff.** Buttons on the page open the same text read-only in the editor group beside the page, in the
right language (the code's own language, the host's shell, or the file's extension; plain text when unknown), and for an edit
proposal one diff per file of the exact before and after the proposal would produce. The documents live only in memory under
opaque `codemcp-approval:` addresses that carry no content; when the request is answered, expires or the extension deactivates they
are emptied and their tabs closed. Closing a preview never decides; closing the approval page denies.

Approval details for host-side objects: an approval for `edit_apply` or `git_commit_apply` names a stored proposal or plan the
gateway cannot see. The prompt asks the workspace host (user-only `inspect.subject` call) for the diffs or the plan's groups
in order, re-checked against the files and repository as they are now, and puts a `STALE` line first when they moved.

## Interaction conventions

- **Confirmations are modal dialogs.** Restart gateway, Disconnect, Forget sign-in data, Open sign-in tab, Cancel a chat task,
  Close browser sessions, Import/Adopt memories, Copy connection, and the Quick Tunnel and Named Tunnel warnings all use one
  shared adapter (`confirmPick`). The title is the question, the detail states what will happen and what will not (Quick Tunnel
  states its public exposure, Restart states that tasks are marked interrupted and the token changes, Forget states what is
  deleted), and the buttons are Cancel and the one confirming button. Escape and Cancel do nothing. When the Control Center
  page started the action, the dialog opens on the page (a Radix alert dialog over it, and a dialog with a field for typed
  values); from the Command Palette or a status bar item it is the editor's own modal dialog. Cancel has focus at first and a click outside
  never approves. A question with several answers, such as choosing the workspace, is a separate choice dialog on the page:
  full-width radio rows with a title and description, where selecting does nothing until **Apply**; from the Command Palette it
  is a Quick Pick (`choosePick`) with Cancel last.
- **Approvals** are a themed page with the exact subject, diffs, plan groups and a `STALE` line when things moved; the decision
  is made on that page, never in a Quick Pick or a notification.
- **Notifications report outcomes** (a copy happened, a count, a failure with its reason) and never ask anything.
- **Input Boxes** collect text only (a memory, a pasted reply, a token) and say where it goes.
- A test fails when `{ modal: true }` appears in the sources.

## Accessibility and theming

The sidebar and the pages share the CodeMCP colour tokens (light and dark; high contrast takes the editor theme's colours)
and Lucide icons, real buttons and links, one `h1` per page, landmarks (`header`, `nav`, `main`), `aria-current` on the current
page, `aria-pressed` on filters, a live region for notices, focus moved to the page heading after navigation, a visible focus
ring. State is always a word and an icon, never colour alone.
These are checked with real-window screenshots in dark, light and both high-contrast themes and a scripted keyboard and
landmark audit (`integration-tests/visual`). A screen reader itself was not run.

## Commands

Every command is listed in the [configuration reference](../reference/configuration.md#commands).

Commands about a task or account work from the Command Palette too: with no row selected they use the only task that fits,
or ask which one.