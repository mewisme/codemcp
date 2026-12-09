# Editor UI

CodeMCP is operated from the editor: three native sidebar views, the **Control Center** (one editor tab), Quick Picks,
Quick Pick confirmations, the status bar and Settings. There is no CLI, TUI or admin website. The decision and its threat model:
`docs/adr/ADR-0033-presentation-sidebar-and-control-center.md`, `docs/security.md`. Evidence of what was looked at in a real
editor: `docs/audit/ui-refactor.md`.

**What a person does, always.** CodeMCP never sends a message to ChatGPT Web or Claude Chat. For each chat task you open the
provider's chat, send the prompt yourself and paste the reply back; every surface that mentions chat tasks says so, and
nothing is labelled automatic.

## Sidebar (Activity Bar → CodeMCP): three views

| View | Rows | What you can do |
| --- | --- | --- |
| Workspace | the workspace and whether it is active here, in another window or not at all; the gateway (`Ready`, `Ready, limited`, `Starting…`, `Reconnecting…`, `Unavailable`, `Stopped`); **Permissions** (the current mode); **Operations** (what is running and how many approvals wait); **Open Control Center** | title bar: Activate Here / Deactivate, Reconcile (only when blocked), Control Center; menu: Choose Workspace, Copy Diagnostics, Settings; gateway row menu: Copy Local MCP Connection, Restart Gateway… |
| Chat Tasks | one row per chat task: its purpose (sanitized, truncated), what it waits for, provider; tasks that need you come first and show the next step as a verb row under them | Open chat, Paste reply, Log in (when sign-in is needed), Copy prompt, Cancel…, Start again…, Show reply |
| Providers | ChatGPT Web and Claude Chat with one short state; the browser row; a verb row (`Log in`, `Done signing in`, `Check sign-in`, `Log in again`) while a step is open | Log in, Done signing in, Check sign-in, Disconnect, Forget sign-in data…; browser row menu: Choose backend, Test, installed-browser commands, Close all sessions |

Clicking a status row **only opens the matching Control Center page**. No row restarts, cancels, disconnects, forgets,
signs in or deletes; those are verbs with their own confirmation.

Empty and failed states say why and what to do (`No chat tasks yet` with a link to how they work; `Chat tasks unavailable`
with the reason; `Gateway unavailable` instead of any provider state when the gateway is not attached).

## Control Center (`CodeMCP: Open Control Center`, or the status bar item)

One tab per window; opening it again reveals it; reloading restores the section only. The navigation has three groups:
**Core** (Overview, Operations, Permissions, Connections), **Integrations** (Chat Tasks, Providers, Browser) and **Advanced** (Tools & Data,
Diagnostics). Vocabulary: *CodeMCP* is the extension and its runtime, an *MCP client* is a caller, a *provider* is an external
chat service, a *chat task* is the workflow you carry out by hand, a *browser* is a runtime adapter.

| Destination | Shows | Actions |
| --- | --- | --- |
| Overview | the workspace, the gateway, the permission mode, running and blocking operations, approvals waiting, connection health, one next step, and links to every other page | Activate here / Deactivate, Choose workspace, Open chat tasks |
| Operations | a table of everything CodeMCP runs for this workspace (tool calls, processes, test runs, debug sessions, browser sessions, chat tasks): caller, how it arrived, state, duration, whether a stop was requested or confirmed; filters by kind and state; what blocks Deactivate; approvals waiting (metadata only) | Stop… (per row; a disabled Stop says why), Stop eligible & Deactivate…, Reconcile workspace… (unknown outcomes only) |
| Permissions | the five modes as a radio group, a matrix of what each mode does per category (words, not colour), what no mode changes, the current mode's meaning | choose a mode (Full Control asks you to confirm), Reset to Ask for Approval |
| Chat Tasks | the manual-workflow note first, filters (All, Needs you, In progress, Blocked or failed, Finished), the task list, and for the chosen task its status, provider, chat mode, attempt, parent, whether a reply is stored (never its text), and the four steps of a chat task | Open chat, Copy prompt, Paste reply, Log in, Cancel…, Start again…, Show reply (opens it as untrusted text in an editor) |
| Providers | each provider's state, when it was last verified, the privacy mode its chats use, and what Log in / Done signing in / Check sign-in / Disconnect / Forget mean | the same verbs as the sidebar |
| Browser | Integrated Browser as the default, the installed-browser opt-in, each adapter's real state, open sessions | Choose backend, Test, Choose installed browser, Rescan, Turn installed browsers off, Close all sessions |
| Connections | the four ways in, each with its own label and state (OAuth connection, OpenAI Secure Tunnel, Cloudflare ingress, chat providers under Providers); **MCP clients (OAuth)** with the authentication mode, the HTTPS URL, the MCP URL, the local address to route a tunnel to and the self-test; **Authorized clients**; Local MCP, OpenAI Secure Tunnel, Cloudflare Named, Cloudflare Quick (development only): absent, off, retrying and rejected are different states; how each is authenticated (folded) | Copy connection, Set/Update key or token, Turn on/off, Test, Reconnect, Start/Stop Quick; Enable/Disable OAuth, Set or Change HTTPS URL, Copy MCP URL, Test connection, Review pending connection, Revoke, Revoke all |
| Diagnostics | every check with its state, expected fallbacks, versions, protocol, bind address (loopback), tool count, recent requests | Copy diagnostics, Refresh, Settings, Restart gateway… |
| Tools & Data | Activity & Approvals (queue, decisions, filterable tool-call table), Reviews & Experiments, Skills, Memory | Manage memory…, Open the audit log |

Opening the Control Center never starts a browser, a sign-in or a network request. A page fetches only the facts it shows.

## Honest states and wording

State words are written once (`src/ui/presentation/copy.ts`) and derived once (`selectors.ts`):

- A missing answer is *unknown*, never *connected*. When the gateway detaches, everything fetched from it disappears.
- A sign-in is `Connected` only while a check inside the person's own browser is within its lifetime; older is
  `Sign-in needs checking`; never checked is `Not connected` or `Not verified`.
- Provider rules: unattended use is blocked by the providers' terms (`docs/provider-terms.md`); the person logs in.
- Labels stay short; long text lives in tooltips and detail pages. External text (task prompts, provider messages,
  failure reasons) is flattened, bounded and stripped of paths, URL queries and token-like strings before it is shown.

## Refresh and cost

A fact (agents, providers and browser, gateway facts, audit, reviews, skills, memory) is fetched only while a view or page
that shows it is visible, at its own cadence (agents 3 s, the rest 5–15 s), and only the newest answer from the gateway
that is still attached is applied. A view redraws only when what it would show changed, so selection, expansion and focus
survive. Measured in a real window: `docs/audit/ui-refactor.md`.

## OAuth connections (MCP clients)

OAuth is one more way an MCP client reaches CodeMCP, on its own HTTPS origin. The editor is where you turn it on and where you
approve each client once; the server side is described in `docs/oauth.md`. Nothing here starts a tunnel: choosing OAuth only
configures CodeMCP, and the page shows the local address your own tunnel or proxy must route to.

**Control Center → Connections → MCP clients (OAuth).**

- *Status badge*: Ready, Not configured, Needs an HTTPS URL, Off, Starting…, Unreachable, awaiting approval, Error, or Unknown
  when the gateway has not said. **Ready** appears only when the gateway reports `ready` and the last self-test, if there was
  one, passed; otherwise the badge says the test failed.
- *Authentication mode* (radio group): **OAuth (recommended for remote clients)**, **Bearer token (local)**, **No authentication
  (local dev only — loopback only)**. No authentication asks for an explicit confirmation that states the risk, is refused by
  the gateway while a tunnel or OAuth origin is configured, lasts only until the gateway restarts, and shows a warning banner on
  the page and a **Connections** row in the sidebar while it is active. Switching back to a bearer token needs no confirmation.
- *Buttons*: **Enable** / **Disable**, **Set HTTPS URL…** / **Change HTTPS URL…** (an Input Box; an https origin only, checked
  like the gateway), **Copy MCP URL** (disabled, with the reason as text, until the state is Ready or awaiting approval; it
  copies the public MCP URL and nothing secret), **Test connection** (each check as Passed or Failed, never raw JSON), **Review
  pending connection…** when a request waits. Changing the HTTPS URL says first that every authorized client stops working.
- *Advanced*: local port, permissions offered, the development origin and a diagnostics line; *Troubleshooting*: the common
  causes in plain words (URL mismatch, metadata not reachable, unsupported registration, a failed PKCE step, refused
  authorization, an expired refresh token).
- *Authorized clients*: name and how sure the editor is who it is, permissions (**Execute** and **Control** marked high risk),
  connected / last used / expires, the workspace, status. A client approved for another workspace shows
  `Denied: approved for another workspace`. 20 per page with Previous and Next and the total; **Revoke…** per active row and
  **Revoke all…** ask first; a revoked or expired client reconnects by running its own connect flow, after which you approve it again.

**Approving a client.** When a client connects, the editor that holds the active workspace shows a notification, *"<client> wants
to connect to this workspace"*, with **Review** and **Deny**. **Review** opens a themed page (the same security properties as the
approval detail page: a strict CSP and nonce, text only, one decision, a message counts only from that page; closing it,
Escape, expiry and a changed workspace all deny). The page shows the client name with how it was identified (*Verified document
at <host>*, *Unverified (dynamic registration)*, *Known client*), the client ID, the **redirect address and host** (a loopback
redirect gets a warning that a local program can receive the response), the permissions asked for and allowed with a checkbox
each (**Control** starts unchecked, anything unchecked is removed from the grant, a permission that was not both requested and
allowed cannot be given), the workspace, a countdown, and the sentence *"This allows an MCP client to use CodeMCP tools in this
workspace. It does not sign you in to any website."* **Deny** is the focused default. If the page cannot open, the same facts
appear in a Quick Pick with a confirm step. If the active workspace changed before you pressed Approve, the answer is Deny and
you are told why. The decision token of a request stays in the extension host; it is not in the page, a message, a setting or a log.

## Settings (Settings → CodeMCP)

| Category | Settings |
| --- | --- |
| MCP & Security | `codemcp.approvals.timeoutSeconds` (applies when the gateway next starts) |
| Tunnels | `codemcp.openai.*`, `codemcp.cloudflare.*` (secrets are never settings) |
| Browser & providers | `codemcp.browser.backend`, `codemcp.browser.external.enabled`, `codemcp.browser.external.executablePath`, `codemcp.browser.headless`, `codemcp.providers.verifyInContext` |

The Control Center is a friendly way to reach them; it keeps no settings of its own.

## Approvals

Approval prompts are native Quick Picks (with a detail tab for the complete request) in the active window's UI host (so for
Remote-SSH/WSL/Containers they open in the **local** editor) and are queued one at a time. Only the policy `ask` produces a
prompt: decisions made without asking (auto mode, deny) never open any UI. The Control Center can start a flow that asks, but it cannot approve
anything itself. Pending and recent decisions are listed under Tools & Data → Activity & Approvals. OAuth connection requests are a different
question (should this client connect at all) and use their own notification and page, described under OAuth connections.

Approval details for host-side objects: an approval for `edit_apply` or `git_commit_apply` names a stored proposal or plan the
gateway cannot see. The prompt asks the workspace host (user-only `inspect.subject` call) for the diffs or the plan's groups
in order, re-checked against the files and repository as they are now, and puts a `STALE` line first when they moved.

## Interaction conventions

- **Questions are Quick Pick confirmations, never OS-style modal dialogs.** Restart gateway, Disconnect, Forget sign-in data,
  Open sign-in tab, Cancel a chat task, Close browser sessions, Import/Adopt memories, Copy connection, and the Quick Tunnel and
  Named Tunnel warnings all use one shared adapter (`confirmPick` / `choosePick`). The title is the question, information
  lines state what will happen and what will not (Quick Tunnel states its public exposure, Restart states that tasks are marked
  interrupted and the token changes, Forget states what is deleted), **Cancel is the first and default line**, and the
  confirming line is never preselected. Escape and Cancel do nothing; clicking elsewhere does not decide (`ignoreFocusOut`).
- **Complete approvals** use the approval Quick Pick for the decision and a detail tab for the full request (diffs, plan
  groups, a `STALE` line when things moved).
- **Notifications report outcomes** (a copy happened, a count, a failure with its reason) and never ask anything.
- **Input Boxes** collect text only (a memory, a pasted reply, a token) and say where it goes.
- Every call site is listed with its decision in `docs/audit/native-ux-inventory.md`; a test fails when `{ modal: true }` appears.

## Accessibility and theming

Sidebar rows carry accessibility labels, codicons and theme colour tokens only. The page uses the editor's theme variables
and codicons, real buttons and links, one `h1` per page, landmarks (`header`, `nav`, `main`), `aria-current` on the current
page, `aria-pressed` on filters, a live region for notices, focus moved to the page heading after navigation, a visible focus
ring and a narrow layout (navigation above the page below 720 px). State is always a word and an icon, never colour alone.
These were checked in a real editor (screenshots in dark, light and both high-contrast themes; a scripted keyboard and
landmark audit): `docs/audit/ui-refactor.md`. A screen reader itself was not run.

## Commands

All commands below remain; the view they used to live in is replaced by the Control Center page named in
`docs/audit/ui-refactor.md`.

`codemcp.controlCenter.open`, `activateHere`, `deactivate`, `pickWorkspace`, `reconcile`, `restartGateway` (asks first),
`showStatus`, `showAuditLog`, `mcp.copyConnection`, `views.refresh`, `diagnostics.copy`, `settings.open`,
`agent.{openChat,copyPrompt,pasteReply,viewResult,cancel,revive}`, `agents.monitor`, `provider.{login,done,verify,disconnect,forget}`,
`browser.{closeAll,chooseBackend,chooseInstalled,rescan,test,disableInstalled}`, `memory.manage`, `skills.list`, `context.debug`,
`openai.{setCredential,removeCredential,enable,disable,reconnect,test}`,
`cloudflare.{setNamedToken,removeNamedToken,named.enable,named.disable,named.reconnect,startQuick,stopQuick}`,
`oauth.{reviewPending,showClients,copyUrl,enable,disable,setPublicUrl,test,setMode,revoke,revokeAll}` (titles: *Review Pending OAuth
Connection…*, *Show Authorized MCP Clients…*, *Copy OAuth MCP URL*, *Enable OAuth…*, *Disable OAuth…*, *Set OAuth Public URL…*,
*Test OAuth Connection*, *Choose How MCP Clients Authenticate…*, *Revoke Authorized MCP Client…*, *Revoke All Authorized MCP Clients…*).

Commands about a task or provider work from the Command Palette too: with no row selected they use the only task that fits,
or ask which one.
