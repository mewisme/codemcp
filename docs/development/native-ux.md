# Native prompts

**Language:** English · [Tiếng Việt](../vi/development/native-ux.md).

Every call of `showWarningMessage`, `showInformationMessage`, `showErrorMessage`, `showQuickPick` and `showInputBox` in
`extensions/codemcp/src`, and what was decided for it. Rule: a question that changes something or exposes something is a
confirmation dialog (`confirmPick` in `src/ui/flow-vscode.ts`): the title is the question, the detail says what happens and
what does not, the buttons are Cancel and the one confirming button, Escape or dismissal does nothing. A question with
several answers is a choice (`choosePick`, lines in `src/ui/confirm-pick.ts`, no Cancel line, `ignoreFocusOut` on). On the page
a choice is a list of radio rows with Apply and Cancel: selecting a row applies nothing. A message
that only reports an outcome stays a non-modal notification. `{ modal: true }` appears only in `src/ui/flow-vscode.ts`
(`nativeDialogs`); `test/native-ux.test.ts` fails when it appears elsewhere.

Where a dialog is shown: a command or form save that the Control Center page started (`ControlCenter.act` / `submit`) runs inside
`runWithSurface` (`src/ui/page-dialogs.ts`), so its `confirmPick` and `askInput` calls are asked on the page, as a Radix
`AlertDialog` (confirmation) or `Dialog` (typed value) over it (`src/webview/control-center/page-dialog.tsx`). The host builds
the question and settles it; the page answers once with the dialog id (`dialog.confirm` / `dialog.input`, decoded in
`src/ui/dialog-types.ts`). A hidden, reloaded or closed page refuses every open dialog. The same command run from the Command
Palette, a status bar item or a hidden page uses the editor's own modal dialog and Input Box.

Short lists of one-of-N choices (workspace, browser backend, capture mode, retention, export, clear scope, task and provider
pickers) go through `pickItem` in `src/ui/flow-vscode.ts`: a Quick Pick, or the page's list dialog when the page started the
command. Long, searchable or browse-only lists stay Quick Picks: the memory, skills and chat-task managers (`manage.ts`) and the
help guides. Input Boxes of the Cloudflare and OpenAI tunnels and "start again" use `askInput` like the others.

Legend: **Kept** = non-modal notification; **QP** = confirmation dialog (`confirmPick`, formerly a Quick Pick); **Input** = typed value (`askInput`: Input Box, or the page's dialog when the page asked); **Native** = a Quick Pick.

## `src/ui/activate.ts`

| Purpose | Kind | Destructive | User is told | Decision |
| --- | --- | --- | --- | --- |
| Browser settings: choose a browser/backend (`ui.pick`) | Quick Pick | no | the candidates with state | Native |
| Browser opt-in / consent / unsafe-location confirmations (`ui.confirm`) | was modal | starts a program | what will be started and where its profile lives | QP (`confirmPick`) |
| Browser settings `info` / `warn` | notification | no | outcome | Kept |
| Reconcile / waiting for the active window (`showInformationMessage`) | notification | no | why nothing happened yet | Kept |
| `run` / `attempt` failures (`showErrorMessage`) | notification | no | `could not <verb>: reason` | Kept |
| Choose workspace (`showQuickPick`) | Quick Pick | no (switch happens only after the flow's confirmation Quick Pick) | one line per window | Native |
| Only the active window can deactivate itself | notification | no | outcome | Kept |
| Status row detail (`showInformationMessage`) | notification | no | explains a state | Kept |
| Restart gateway | was modal | yes (interrupts requests, token changes) | tasks marked interrupted, token changes, workspace unchanged | QP: Cancel default, `Restart gateway` |
| Named Tunnel token (`showInputBox`, password) | Input Box | no | what is stored where | Input |
| Quick Tunnel start | was modal | exposes the endpoint publicly | public URL, token, who can read files, no uptime guarantee | QP: states the risk at action time |
| Missing `cloudflaredPath` (`showErrorMessage`) | notification | no | what to set | Kept |
| Quick Tunnel started, Copy Token (`showInformationMessage`) | notification | no | URL and how to use the token | Kept |
| OpenAI tunnel ID / API key (`showInputBox`) | Input Box | no | what is stored where, validated | Input |
| Copy local MCP connection | was modal | exposes a bearer token | who can use it, it changes on restart | QP |
| Enable Named Tunnel | was modal | exposes the endpoint publicly | Access policy requirement | QP |
| Generic outcome notification (`showInformationMessage`) | notification | no | outcome | Kept |
| A form editor tab restored after an extension restart cannot resume (`src/ui/editors/vscode.ts`) | notification | no (the dead tab is closed, nothing was applied) | that the form was lost and to open it again | Kept |

## `src/ui/panels.ts`

| Purpose | Kind | Destructive | User is told | Decision |
| --- | --- | --- | --- | --- |
| Command failure (`guard`) | notification | no | `could not <verb>: reason` | Kept |
| Provider flows `ui.confirm` (open sign-in tab, Disconnect, Forget, copy prompt, paste reply, start again, ordinary chat) | was modal | Disconnect/Forget delete data | each flow's reviewed text (Forget names what is deleted) | QP (`confirmPick`) |
| Provider flows `ui.choose` (Re-check / use ordinary chat) | was modal | no | what to do next | QP (`choosePick`, Cancel last) |
| Provider flows `ui.paste` (`showInputBox`) | Input Box | no | what to paste | Input |
| Provider flows `info` / `warn` | notification | no | outcome | Kept |
| Pick a task / provider (`showQuickPick`) | Quick Pick | no | list | Native |
| "no chat task needs that" / diagnostics copied / no stored reply / provider status / no stoppable operation | notification | no | outcome | Kept |
| Cancel a chat task | was modal | yes (stops the task) | tab closed, nothing was sent, nothing undone in the provider | QP |
| Start again message (`showInputBox`) | Input Box | no | a new chat is opened, old one cannot be resumed | Input |
| Close all browser sessions | was modal | pages discarded | open pages are discarded | QP |
| Open operation terminal, Clean up completed terminals | notification | no (a terminal only shows a run; cleanup closes finished, verified, unpinned terminals that are not in view and never stops a run) | how many were closed and kept, or that the terminal is gone | Kept |

## Execution logs (`src/ui/logs.ts`, rules in `src/ui/log-viewer.ts`)

Reached from the Operations page, the Command Palette and the `codemcp-log:` document it opens beside the editor. A log is only a masked copy of what a run printed, so neither command asks first.

| Purpose | Kind | Destructive | User is told | Decision |
| --- | --- | --- | --- | --- |
| Open execution log without an argument (`ops.ui.choose` Quick Pick) | Quick Pick | no | the newest logs with kind, state and age | Native |
| Open execution log: nothing stored, no logs yet, cleared or expired | notification | no | that the log is gone; the run is not affected | Kept |
| Clear execution logs of this workspace / of all workspaces (`codemcp.logs.clear` without an argument asks which, as a Quick Pick with counts) | notification | no (removes copies of output; a log of a run still going restarts empty; no run or terminal is touched) | how many logs were removed and how many were emptied | Kept |
| Command failure (`guard`) | notification | no | `could not <verb>: reason` | Kept |

## Call history (`src/ui/trace-vscode.ts`)

Reached from the Activity page ([guide](../guides/activity-and-call-history.md)) and the Command Palette. Stored content opens as a read-only `codemcp-trace:` document beside the editor; nothing here is reachable by an MCP caller.

| Purpose | Kind | Destructive | User is told | Decision |
| --- | --- | --- | --- | --- |
| Capture settings (mode, keep for, storage limit: three Quick Picks) | Quick Pick | no (applies to new calls; nothing stored changes) | what each mode stores and that credentials are never stored | Native |
| Export call history (what goes into the file, then a save dialog) | Quick Pick | no | what the file contains, that secrets are masked but not guaranteed to be gone, that nothing is uploaded | Native |
| Clear call history (scope Quick Pick, then `confirmPick`) | dialog | yes (deletes finished calls; running calls are kept and nothing is stopped) | what is deleted, what is kept, that exports are not touched; Cancel is the default | QP |
| Export, clear, settings, open content: result and failure | notification | no | how many calls, or `could not <verb>: reason` | Kept |

## Runtimes & Assets (`src/ui/runtimes-flow.ts`, commands in `src/ui/panels.ts`)

Reached from the Runtimes & Assets page and the Command Palette ([guide](../guides/runtimes-and-assets.md)); `runtimes-flow.ts` has no editor
calls of its own, it uses the same `confirmPick` and notification helpers.

| Purpose | Kind | Destructive | User is told | Decision |
| --- | --- | --- | --- | --- |
| Reinstall Bun, Roll back, Clean up (`confirmPick`) | dialog | replaces the active version, switches it, deletes older versions | what is downloaded and checked, what is kept; Cancel is the default | QP |
| Stop or Reset an eval kernel (`confirmPick`) | dialog | yes (running cell interrupted, variables lost, processes ended) | what is lost and that no file is undone | QP |
| Retry, Cancel download | none | no (starts or stops a download; what is installed is untouched) | outcome in a notification | Kept |
| Outcome and refusal (`info` / `warn`) | notification | no | what the host did or why it refused; a stop is called confirmed only when the host confirmed it | Kept |

## `src/ui/help-guides.ts`

| Purpose | Kind | Destructive | User is told | Decision |
| --- | --- | --- | --- | --- |
| Open a help guide (`codemcp.help.openGuide`, `showQuickPick`) | Quick Pick | no | title, id and summary of each guide; reading grants nothing and writes nothing (a read-only `codemcp-help:` document) | Native |
| Unknown guide id passed to the command | notification | no | that no guide has that id | Kept |

## `src/ui/manage.ts`

| Purpose | Kind | Destructive | User is told | Decision |
| --- | --- | --- | --- | --- |
| Command failure | notification | no | reason | Kept |
| Memory list / actions / skills list / task list | Quick Pick | delete is a chosen action | list | Native |
| Add / edit memory (`showInputBox`) | Input Box | no | credentials refused / edit verifies | Input |
| Import memories | was modal | adds entries | re-checked, unverified, nothing existing changes | QP |
| Adopt memories | was modal | adds entries | other database only read | QP |
| Import / adopt result | notification | no | counts | Kept |
| Cancel task from the task list | was modal | yes | stops waiting, nothing was sent | QP |

## `src/ui/capability-vscode.ts`

| Purpose | Kind | Destructive | User is told | Decision |
| --- | --- | --- | --- | --- |
| Review of a whole definition or bundle (`TextDocumentContentProvider` `codemcp-review:` + `showInformationMessage`) | editor + notification | writes or trusts only on the named button; dismissing does nothing | every file, server and value, unshortened, read-only | Notification, so the document stays readable while asked |
| Exclude `.cm` from Git (`showWarningMessage` / `showInformationMessage`) | notification | no | why it cannot, that it is already excluded, or that it was done | Kept |

## `src/ui/flow-vscode.ts` and `src/ui/approval-vscode.ts`

| Purpose | Kind | Destructive | User is told | Decision |
| --- | --- | --- | --- | --- |
| Operations flows (stop, stop eligible and deactivate, reconcile, Full Control: `confirm`) | dialog | stop/deactivate | what is stopped or changed; Cancel and one confirming button | QP |
| Operations flows (deactivate blockers, permission mode: `choose`) | Quick Pick | no (a choice; Escape does nothing) | per flow | Native |
| Flow `info` / `warn` | notification | no | outcome | Kept |
| Approval question (`createWebviewPanel`, only for `ui.approve`, i.e. policy `ask`) | themed page | allows an effect | the exact command, content or code, who asks, where, what runs it, a countdown; no notification or Quick Pick comes first | Page; Escape and closing deny; auto decisions never open it |
| Read-only previews (`TextDocumentContentProvider` `codemcp-approval:`, `showTextDocument` / `vscode.diff` beside the page) | editor | no | the same text, read-only; closing one never decides | Opened only by the page's Open in Editor / Open Diff buttons |
| Approval refusal notice (`showWarningMessage`) | notification | no | why a request was refused (it could not be shown completely, or its page could not be opened) | Kept |

## `src/ui/oauth-vscode.ts`

| Purpose | Kind | Destructive | User is told | Decision |
| --- | --- | --- | --- | --- |
| OAuth connection request (`createWebviewPanel`, opened at once; later requests queue behind the open one) | themed page | grants access | client identity, redirect, permissions, workspace, countdown; Deny is focused, Escape and closing deny; there is no notification gate and no Quick Pick fallback | Page |
| Why a connection was denied (workspace changed, expired, page could not open) | notification | no | the reason and to start again from the client | Kept |
| Public URL (`showInputBox`) | Input Box | no | an https origin only, nothing is published | Input |
| Turn OAuth off, change the public URL, No authentication, Revoke, Revoke all (`confirmPick`) | dialog | yes (clients lose access, or the endpoint loses its token) | what stops working and what does not; Cancel is the default | QP |
| Authorized clients list, pending connection list, authentication mode (`flow.choose`) | Quick Pick | revoke is a chosen action followed by a confirmation | one line per client with identity, scopes and times | Native |
| OAuth outcome and refusal messages (`flow.info` / `flow.warn`) | notification | no | outcome | Kept |
| New connector client (form editor tab; the one-time client ID and secret in its reveal dialog), Delete connector client (`confirmPick`) | editor tab / dialog | delete: yes (its connections stop working) | the client ID and secret are shown only once; delete names the client and what stops | Kept |

## `src/ui/telegram-vscode.ts`

Reuses the flow, confirmation dialog and themed-page helpers of the OAuth and approval pages.

| Purpose | Kind | Destructive | User is told | Decision |
| --- | --- | --- | --- | --- |
| Telegram pairing review (`createWebviewPanel`, opened at once; later requests queue behind the open one) | themed page | pairs an account | Telegram name, username, numeric user id, private chat id, language, request time, expiry and "Not available from Telegram" for the device; Deny is focused, Escape does nothing; closing, expiry or a lost gateway leaves the request pending (never approves, never denies) | Page |
| Bot token, quiet hours (`showInputBox`) | Input Box | no | what the value is for; the token field is a password box and the token is never shown again | Input |
| Remove token, revoke an account, regenerate a code with requests waiting, enable a sensitive or effectful feature (`confirmPick`) | dialog | yes (the account or capability stops working or starts working) | what changes; Cancel is the default | QP |
| Role and mode choices (`flow.choose`) | Quick Pick | no | one line per choice | Native |
| Outcome and refusal messages (`flow.info` / `flow.warn`, `showErrorMessage` when a command fails) | notification | no | outcome, never the token or a pairing code | Kept |

## `src/ui/telemetry-vscode.ts`

Reuses the confirmation dialog, input box and Quick Pick helpers of the approval pages; it has no webview of its own. Rules: `src/ui/telemetry.ts`.

| Purpose | Kind | Destructive | User is told | Decision |
| --- | --- | --- | --- | --- |
| Offer anonymous usage counts, once in a release build that has a service address (`confirmPick`; declining or closing changes nothing and is not asked again) | dialog | no (turns a setting on) | what is sent (codes only, never content, paths, arguments, URLs or names), that nothing is sent without agreement and where to change it; Cancel is the default | QP |
| What went wrong, for a support report (`askInput`) | Input Box | no | the text is shown in the report before anything is sent | Input |
| Send or save the support report, which is open in an editor in full (`choosePick`) | Quick Pick | send uploads the report the person just read | size, and that it holds counts, tool names, categories, outcomes and timings only; Cancel does neither | Native |
| Report sent, saved or failed (`showInformationMessage`, `showErrorMessage`) | notification | no | outcome and a short report id, never the report | Kept |

## `src/ui/plans-vscode.ts`

Reuses the confirmation dialog, input box, Quick Pick and themed-page helpers of the approval pages. Rules: `src/ui/plans-flow.ts`, `src/ui/plans-review.ts`, `src/ui/plan-documents.ts`.

| Purpose | Kind | Destructive | User is told | Decision |
| --- | --- | --- | --- | --- |
| Work plan review (`createWebviewPanel`, opened only by the Review button or `codemcp.plans.review`; the one place a plan is approved) | themed page | approves a plan | the whole Markdown (preview and exact source), the whole ledger, lint, changes since the approved revision, both hashes and the workspace; Close is focused, Escape and closing decide nothing; no gateway approval, Telegram button or session grant can reach it | Page |
| Lock a decision, delete a plan, end Plan Mode, enroll a session (`confirmPick`) | dialog | lock marks a decision as yours; delete is permanent; end and enroll change what a session may do | what changes and what does not; Cancel is the default | QP |
| Comment, send back to draft (`showInputBox`) | Input Box | no | the text goes to the agent with the plan | Input |
| Choose a plan for a Command Palette run, Compare / Reload after a refused save (`showQuickPick`) | Quick Pick | reload discards the edit (after a `confirmPick`) | one line per plan or choice | Native |
| Outcome, refusal and failure messages (`showInformationMessage`, `showWarningMessage`, `showErrorMessage`) | notification | no | outcome; a refused save says the edits are kept and offers Compare or reload | Kept |

## `src/ui/problems-vscode.ts`

Copies the prompt that hands a diagnostic or a stack trace to the agent. It opens no picker and no modal: a status bar message confirms the copy; a warning says when there is nothing to copy, or that the window is not active (with an **Activate** button); a failure is an error message.

## `src/ui/whats-new-vscode.ts`

One notification after an update, shown once per version with a single **See what is new** button that opens the Control Center page; ignoring or closing it changes nothing. A fresh install and a downgrade show nothing. Rules: `src/ui/whats-new.ts`.

## `src/ui/managed-vscode.ts`

Reuses the OAuth Input Box, Quick Pick and notification helpers and adds one progress notification; it has no webview of its own.

| Purpose | Kind | Destructive | User is told | Decision |
| --- | --- | --- | --- | --- |
| Turn on managed agents (`confirmPick`, the terms) | dialog | yes (automates chatgpt.com against OpenAI's terms) | the exact terms text; Cancel is the default; only "I understand, enable" sends the acknowledgement | QP |
| Turn off managed agents, Cancel a managed agent (`confirmPick`) | dialog | yes (running agents are not stopped by turning off; cancel closes the tab) | what stops and what does not; the outcome afterwards is the gateway's, never "stopped" unless confirmed | QP |
| Connector name (`showInputBox`) | Input Box | no | what the value is for | Input |
| Browser, agents at once, agent lists (`flow.choose`) | Quick Pick | no | one line per choice or agent with state and attempt | Native |
| Check readiness (`withProgress`) | notification with progress | no (opens a Temporary Chat, sends nothing) | that no message is sent and it takes about 30 seconds | Native |
| Managed agent outcome and refusal messages (`flow.info` / `flow.warn`) | notification | no | outcome | Kept |

## Control Center forms: what is on the page and what stays native

Routine configuration is now edited in Control Center forms (`docs/guides/editor-ui.md` → Forms); the native prompts that remain, and why:

| Native prompt | Why it stays |
| --- | --- |
| Confirmation Quick Picks (Named Tunnel on, allowed private-network browsing, secret removal, Full Control, Quick Tunnel, copy connection, revoke, restart, forget sign-in, managed agents on/off) | an action that exposes or removes something is confirmed in the editor's own UI with Cancel as the default, not by a control inside the page the page could script |
| Managed agents: Enable / Disable (terms), Check readiness | the terms are accepted natively; the readiness check runs for about 30 seconds behind a progress notification |
| Permission modes | each preset is a deliberate choice with its own confirmation where it widens access |
| Set HTTPS URL (OAuth) | OAuth backend semantics are unchanged; the existing validated Input Box is kept |
| Named token / OpenAI key / Telegram bot token | secrets are asked in a masked dialog (on the page, or an Input Box), never a form field |
| Old commands `managed.configureConnector`, `managed.chooseBrowser`, `managed.setProfile`, `managed.setMaxAgents` | removed; the same settings are per-backend actions on the cards of the Agent backends page |

Inline page forms: OpenAI tunnel ID and enabled; Local MCP; every browser and sign-in-check setting; the managed
agents connector name and agents at once; all other `codemcp.*` settings (Settings page). Objects edited as a whole, including
the Named Tunnel configuration, open [form editor tabs](webview-components.md#form-editors), whose confirmations and secret
prompts are dialogs on that tab.

## `src/ui/change-diff.ts`

| Purpose | Kind | Destructive | User is told | Decision |
| --- | --- | --- | --- | --- |
| Compare a recorded change with HEAD (`codemcp.changes.openDiff`, reached only from the Changes page) | editor tab | no (opens the built-in diff; nothing is staged, committed or edited) | the file name and the two sides | Native diff editor |
| The built-in Git extension is missing (`showInformationMessage`) | notification | no | the file is opened instead of a comparison | Kept |

## Browser hub (`src/ui/browser-hub-flow.ts`, commands in `src/ui/browser-hub-vscode.ts`)

Every button of the Browser page (Profiles, Sessions, Settings) is a command that asks first when it ends or deletes something: the question is asked on the page when the page started it (`runWithSurface`), otherwise by the editor's own dialogs. Nothing is sent to the gateway before the answer.

| Purpose | Kind | Destructive | User is told | Decision |
| --- | --- | --- | --- | --- |
| Create a profile (`input` for the name, `choose` for the mode) | Input Box, Quick Pick | no | nothing is created before both are answered | Native |
| Delete a profile (`confirm`) | dialog | yes (deletes cookies and sign-ins, closes the open sessions) | that it cannot be undone and how many sessions close | QP |
| Change the mode of a profile (`choose`, then `confirm` when sessions are open) | Quick Pick, dialog | yes only when the sessions are restarted | pages and unsaved state in them are lost | QP |
| Give a caller access to a profile (`choose` known callers or type an id) | Quick Pick, Input Box | no | who may open the profile with the browser tools | Native |
| Take a caller's access away (`confirm`) | dialog | yes (closes that caller's open sessions on the profile) | how many sessions close | QP |
| Close a session, close a tab, restart a session in the other mode (`confirm`) | dialog | yes (the page state is lost) | what is lost; a restart also says the agent must open the browser again | QP |
| Use Camoufox for the browser tools, set the mode of private sessions | Quick Pick, notification | no | what changes and that open sessions keep their mode | Native |
| Outcome and refusal messages (`ui.info` / `ui.warn`) | notification | no | outcome | Kept |

## `src/ui/browser-viewer-vscode.ts`

The viewer is a dedicated editor tab (`codemcp.browserViewer`), created only for a session the Browser page listed. It shows no prompt or notification of its own.
