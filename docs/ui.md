# Editor UI

CodeMCP is operated entirely from the editor: native views, Quick Picks, modal prompts, the status bar and Settings.
There is no CLI, TUI, admin website or Webview (so there is no Webview CSP surface).

## Views (Activity Bar → CodeMCP)

| View | Shows | Actions |
| --- | --- | --- |
| Active Workspace | which window is active (radio-style ●/○), local/remote identity of every window, host connection, blocked-handoff reason | Activate Here, Deactivate, Pick Workspace, Reconcile (only when blocked) |
| MCP & Gateway | gateway health, native module, bind address (loopback only), MCP versions, transports, effective tool count, request/error counts and uptime, browser backend and sessions | Copy Local MCP Connection (URL + bearer token, after a warning), Restart Gateway, Close All Browser Sessions |
| Tunnels | OpenAI Secure Tunnel, Cloudflare Named, Cloudflare Quick (separate), each with credential status (never the secret), health, origin-authentication posture, safe URLs | enable/disable, set/remove secret (native input + SecretStorage), reconnect, test, start/stop Quick (modal warning first) |
| Browser & Providers | the browser backend (Integrated Browser by default, an installed browser only if you chose one) with each backend's real state, and each provider (ChatGPT Web, Claude Chat) with its verified status and the time it was last verified | Choose backend, Choose/Rescan/Test installed browser (Settings commands), Log in, Done signing in, Check, Disconnect, Forget (each asks first and says what happens) |
| Agent Tasks | parent/child tree of all chat tasks (any controller): provider, state (who must act), attempt, privacy mode, elapsed time | Open private chat, Copy prompt, Paste reply (the guided flow: you send and paste), Cancel (confirmation), Start again as a new conversation |
| Reviews & Experiments | review snapshots with P0–P3 counts and honest mode (static-only or model-assisted); experiments with label states, measured count, median and variation | read-only overview; the findings and comparisons come from `review_status` and `experiment_compare` |
| Activity & Approvals | approval queue (waiting), recent approvals in this window, tool-call feed (caller, tool, outcome, duration, cause) | Filter by caller/tool/category/approval/outcome, Show Audit Log |
| Skills | inventory with scope, shadowing, load problems | List/inspect |
| Memory | memories with verified/unverified provenance | Manage (add, edit, verify, delete, export/import) |
| Diagnostics | the former `doctor`: editor and host location, workspace host, native module, gateway IPC, MCP endpoint, active workspace, trust, tunnels, browser, editor API feature detection, expected fallbacks | Copy Diagnostics |

Inactive windows run only the lightweight status bar and views; nothing activates automatically on focus, reload or
restore. Data for a view is fetched only while it is visible (3 s refresh) except Skills and Memory (on show and on
Refresh).

## Honest states

Every component is exactly one of `connected`, `degraded`, `blocked`, `inactive`, `unsupported`, `not configured`
(`src/models.ts`, unit-tested). The word is always in the text, never colour alone. Examples: a missing native module is
*degraded* (and says what still works); no installed browser is *unsupported*; a tunnel with no key is *not
configured*; a rejected key or blocked lease is *blocked*; another window being active is *inactive*.

## Approvals

Approval prompts are native modal dialogs in the active window's UI host (so for Remote-SSH/WSL/Containers they open in
the **local** editor) and are queued one at a time. Pending and recent decisions are listed under Activity & Approvals.
Decisions are in-memory metadata only.

## Settings (Settings → CodeMCP)

| Category | Settings |
| --- | --- |
| MCP & Security | `codemcp.approvals.timeoutSeconds` (applies when the gateway next starts) |
| Tunnels | `codemcp.openai.*`, `codemcp.cloudflare.*` (secrets are never settings) |
| Browser & providers | `codemcp.browser.backend`, `codemcp.browser.external.enabled`, `codemcp.browser.external.executablePath`, `codemcp.browser.headless`, `codemcp.providers.verifyInContext` |

Skills, memory, performance and privacy have no options today (memory is private to the workspace and never stored in
the project; audit records are metadata only), so no placeholder settings were added.

## Accessibility and theming

Tree items carry accessibility labels, use codicons and **theme colour tokens only** (`testing.iconPassed`,
`list.warningForeground`, `list.errorForeground`), so light, dark and high-contrast themes apply. Everything is reachable
from the keyboard (tree navigation, Command Palette, view title and inline actions); narrow panels truncate descriptions
and keep full text in tooltips. These properties are enforced by unit tests on the view models (labels, icons, token-only
colours, unique ids, state words); contrast and screen-reader behaviour in a running editor were **not** measured.

## Commands

`codemcp.activateHere`, `deactivate`, `pickWorkspace`, `reconcile`, `restartGateway`, `showStatus`, `showAuditLog`,
`mcp.copyConnection`, `views.refresh`, `activity.filter`, `activity.clearFilter`, `diagnostics.copy`, `settings.open`, `agent.cancel`,
`agent.cancelItem`, `agents.monitor`, `browser.closeAll`, `memory.manage`, `skills.list`, `context.debug`,
`openai.{setCredential,removeCredential,enable,disable,reconnect,test}`,
`cloudflare.{setNamedToken,removeNamedToken,named.enable,named.disable,named.reconnect,startQuick,stopQuick}`.

## Not covered

No screenshots were captured, and the real approval-modal click, Cursor/Windsurf visual checks, slow-SSH latency and
panel rendering at narrow widths are not automated; the view models and the real data paths are tested (unit tests and
the VS Code 1.93/stable host suites), including multi-window selection in the coordination suites.

## Approval details for host-side objects

An approval for `edit_apply` or `git_commit_apply` names a stored proposal or plan the gateway cannot see. The prompt therefore asks the workspace host (user-only `inspect.subject` call) for the proposal's diffs or the plan's groups in order, re-checked against the files and repository as they are now, and puts a `STALE` line first when they moved. A host that cannot answer, or an object that expired, is said so in the prompt; the user can still decide.
