# Presentation refactor: evidence and mapping

> Later change (ADR-0035): the Control Center navigation is now grouped (Core: Overview, Operations, Permissions, Connections;
> Integrations: Chat Tasks, Providers, Browser; Advanced: Tools & Data, Diagnostics), the Chat Agents view is called Chat Tasks,
> and routine confirmations are Quick Picks. The mapping and findings below describe the first redesign; for the current
> screens see [operations-evidence.md](operations-evidence.md) and `ui-evidence/operations/`.

Scope: the presentation layer of the single extension (ADR-0033). Backend, MCP contracts, native tools, browser runtime, tunnels and the
agent engine are unchanged (`git diff 58116a07..HEAD --stat -- crates` shows one test-only change: a race in `crates/agents/tests/engine.rs`). Editor scope: Microsoft Visual Studio Code
(ADR-0034). Screenshots are in `docs/audit/ui-evidence/`; the scripts that produce them and the in-editor checks are in
`integration-tests/visual/` (they drive a real VS Code window over the DevTools port; nothing is a mock page).

## Before and after

| | Before | After |
| --- | --- | --- |
| Activity Bar | ten trees (Active Workspace, MCP & Gateway, Tunnels, Browser & Providers, Agent Tasks, Reviews & Experiments, Activity & Approvals, Skills, Memory, Diagnostics); at 600 px height Agents and Providers are below the fold, each short view keeps a blank band | three views: Workspace, Chat Agents, Providers; all three visible at 600 px |
| Row text | `connected · v0.1.0 (started by this window)`, bind address, MCP version list, transports, tool count, metrics next to the sign-in step | a name and a few words (`Ready`, `Not connected`, `Waiting for your action`); facts on the Diagnostics page |
| Next step | inline icons that appear on hover; Command Palette | a visible verb row under the item (`Open chat`, `Paste reply`, `Log in`, `Done signing in`, `Check sign-in`) and a button on the page |
| Gateway row | click restarts the gateway | click opens Connections or Diagnostics; `Restart Gateway…` is a verb that asks first |
| Advanced data | ten panes | Control Center → Tools & Data (Activity & Approvals, Reviews & Experiments, Skills, Memory) |
| Editor tab | none | Control Center: Overview, Chat Agents, Providers, Browser, Connections, Diagnostics, Tools & Data |
| Chat honesty | the tree said "Agent Tasks" | every surface says CodeMCP never sends a message for the person |

Before screenshots (VS Code Stable 1.149.1, the baseline VSIX): `ui-evidence/before/sidebar-dark-300w-900h.png` (ten views, blank bands,
truncated text) and `sidebar-light-220w-600h.png` (only five of ten views fit; Agents and Providers below the fold).

## Views and commands: nothing lost

Old view → new home: Active Workspace → Workspace view and Overview; MCP & Gateway → gateway row, Connections (Local MCP) and
Diagnostics; Tunnels → Connections; Browser & Providers → Providers view, Providers page and Browser page; Agent Tasks → Chat Agents
view and page; Reviews & Experiments, Activity & Approvals, Skills, Memory → Tools & Data; Diagnostics → Diagnostics page.

| Command | Title | Now |
| --- | --- | --- |
| `codemcp.showStatus` | Show Status | Command Palette; the status bar item now opens the Control Center |
| `codemcp.pickWorkspace` | Choose Active Workspace… | Workspace view menu; Control Center Overview (Choose workspace…) |
| `codemcp.activateHere` | Activate Here | Workspace view title; Overview (Activate here) |
| `codemcp.deactivate` | Deactivate | Workspace view title; Overview (Deactivate) |
| `codemcp.reconcile` | Reconcile Blocked Workspace… | Workspace view title when blocked; Overview (Reconcile…) |
| `codemcp.restartGateway` | Restart Gateway | Gateway row menu (asks first); Diagnostics (Restart gateway…); Command Palette. No longer started by a row click |
| `codemcp.openai.setCredential` | OpenAI Tunnel: Set ID and API Key… | Connections (Set ID and API key…, Update API key…); Command Palette |
| `codemcp.openai.removeCredential` | OpenAI Tunnel: Remove API Key | Connections (Remove API key); Command Palette |
| `codemcp.openai.enable` | OpenAI Tunnel: Enable | Connections (Turn on); Command Palette |
| `codemcp.openai.disable` | OpenAI Tunnel: Disable | Connections (Turn off); Command Palette |
| `codemcp.openai.test` | OpenAI Tunnel: Test Connection | Connections (Test); Command Palette |
| `codemcp.cloudflare.setNamedToken` | Cloudflare: Set Named Tunnel Token… | Connections (Set tunnel token…); Command Palette |
| `codemcp.cloudflare.removeNamedToken` | Cloudflare: Remove Named Tunnel Token | Connections (Remove token); Command Palette |
| `codemcp.cloudflare.startQuick` | Cloudflare: Start Quick Tunnel (development only)… | Connections (Start…, with its public-URL warning); Command Palette |
| `codemcp.cloudflare.stopQuick` | Cloudflare: Stop Quick Tunnel | Connections (Stop); Command Palette |
| `codemcp.showAuditLog` | Show Audit Log | Tools & Data › Activity & Approvals (Open the audit log); Command Palette |
| `codemcp.memory.manage` | Manage Memory… | Tools & Data › Memory (Manage memory…); Command Palette |
| `codemcp.agents.monitor` | Show Chat Tasks… | Command Palette (list and cancel); Chat Agents page |
| `codemcp.skills.list` | List Skills | Command Palette; Tools & Data › Skills lists them |
| `codemcp.context.debug` | Show Context Preview | Command Palette; Control Center action id available |
| `codemcp.views.refresh` | Refresh Views | Agents and Providers view titles; Diagnostics (Refresh); Command Palette |
| `codemcp.activity.filter` | Filter Activity… | RETIRED: a text box on Tools & Data › Activity & Approvals filters the table |
| `codemcp.activity.clearFilter` | Clear Activity Filter | RETIRED: empty the text box |
| `codemcp.diagnostics.copy` | Copy Diagnostics | Workspace view menu; Diagnostics (Copy diagnostics); Command Palette |
| `codemcp.settings.open` | Open CodeMCP Settings | Workspace view menu; Connections, Diagnostics; Command Palette |
| `codemcp.agent.cancel` | Cancel Selected Chat Task | Chat Agents rows (inline) and page; Command Palette (uses the selected row, the only fitting task, or asks) |
| `codemcp.agent.cancelItem` | Cancel Chat Task | RETIRED: merged into codemcp.agent.cancel, which takes a row or an id |
| `codemcp.agent.revive` | Start Chat Task Again as a New Conversation | Chat Agents rows and page (Start again…); Command Palette |
| `codemcp.agent.openChat` | Open Private Chat and Copy Prompt | Chat Agents rows (visible verb row) and page; Command Palette |
| `codemcp.agent.copyPrompt` | Copy Prompt to Send | Chat Agents row menu and page; Command Palette |
| `codemcp.agent.pasteReply` | Paste Reply from Chat | Chat Agents rows and page; Command Palette |
| `codemcp.provider.login` | Log in to Provider | Providers rows (visible verb row) and page; Command Palette |
| `codemcp.provider.done` | Done Signing In | Providers rows and page; Command Palette |
| `codemcp.provider.verify` | Check Provider Sign-in | Providers rows and page; Command Palette |
| `codemcp.provider.disconnect` | Disconnect Provider | Providers row menu and page; Command Palette |
| `codemcp.provider.forget` | Forget Provider Sign-in Data | Providers row menu and page; Command Palette |
| `codemcp.browser.closeAll` | Close All Browser Sessions | Browser row menu; Browser page; Command Palette |
| `codemcp.openai.reconnect` | Reconnect OpenAI Tunnel | Connections (Reconnect); Command Palette |
| `codemcp.cloudflare.named.enable` | Enable Cloudflare Named Tunnel | Connections (Turn on…); Command Palette |
| `codemcp.cloudflare.named.disable` | Disable Cloudflare Named Tunnel | Connections (Turn off); Command Palette |
| `codemcp.cloudflare.named.reconnect` | Reconnect Cloudflare Named Tunnel | Connections (Reconnect); Command Palette |
| `codemcp.mcp.copyConnection` | Copy Local MCP Connection | Gateway row menu; Connections (Copy connection…, asks first); Command Palette |
| `codemcp.browser.chooseBackend` | Browser: Choose Backend… | Browser row menu; Browser page; Command Palette |
| `codemcp.browser.chooseInstalled` | Browser: Choose Installed Browser… | Browser row menu; Browser page; Command Palette |
| `codemcp.browser.rescan` | Browser: Rescan Installed Browsers | Browser row menu; Browser page; Command Palette |
| `codemcp.browser.test` | Browser: Test the Chosen Backend | Browser row menu; Browser page; Command Palette |
| `codemcp.browser.disableInstalled` | Browser: Turn Installed Browsers Off | Browser row menu; Browser page; Command Palette |
| `codemcp.controlCenter.open` | Open Control Center | NEW |
| `codemcp.agent.viewResult` | Show Chat Task Reply | NEW |

The manifest test (`extensions/codemcp/test/manifest.test.ts`) fails if a menu, a sidebar row or a Control Center button names a command
that is not contributed, if a view other than the three exists, or if `Restart Gateway` gets an inline or title placement.

## Flows

| Flow | Result | Evidence |
| --- | --- | --- |
| WF-01 first run: workspace, gateway and providers visible at once; `Activate here` obvious; gateway failure leads to diagnostics | passed | `01-first-run`, `02-workspace-active`, `20-gateway-down-*` (the gateway-failure state is a fixture) |
| WF-02 provider login: Log in → Done signing in → Check sign-in; unverified is never green; Disconnect and Forget explained | passed for states, wording and routing; the live provider sign-in was **not** run (human-only, and it would open the real site) | `provider*` tests in `presentation.test.ts`, `task-flow.test.ts`; `05-sidebar-fx-mixed`, `10-cc-providers-fx-dark` (verified, stale and expired states are fixtures) |
| WF-03 browser selection: Integrated default, installed browser only after opt-in and probe, no fallback | passed for display and routing; the opt-in QuickPicks and consent are the existing commands (`browser-settings.test.ts`); a live click through them was not run | `10-cc-browser`, `23-browser-unsupported` (fixture) |
| WF-04 chat task: `Open chat` → sign-in needed (real) → `Paste reply`; the manual workflow is stated first | passed: a real task was started through the real MCP endpoint, `Open chat` from the sidebar row marked it as needing sign-in; no message was sent anywhere | `03-real-task-waiting`, `verify-report.json` |
| WF-05 tunnels: absent, off, retrying, rejected are different states; Quick Tunnel risk at action time | passed (states and wording); Quick Tunnel's warning is the command's own modal | `connection*` tests; `24-connections-authfailed-quick` (fixture) |
| WF-06 advanced data from the Control Center | passed | `10-cc-tools.*` (data is a fixture; the pages also render real data in the host suite) |
| WF-07 diagnostics: versions, bind address (never the token), copy sanitized | passed | `10-cc-diagnostics`, `diagnostics` tests, host suite |
| WF-08 workspace selection and handoff across two windows | passed in two real windows sharing one gateway: neither is active by itself, an explicit `Activate here` hands over and the other window says so | `multiwindow.mjs`, `mw-*.png` |

## Checks run in a real window (VS Code Stable 1.149.1; the same script on Insiders and 1.147.0)

`integration-tests/visual/verify.mjs`: a click on the gateway row only navigates (no dialog, same endpoint token); clicking the workspace,
provider, browser and task rows never opens a confirmation; a real task goes through the sidebar to "sign in first"; the page has one h1,
header, nav and main landmarks, every control named and exactly one current page; Tab reaches the navigation and the page content in
order, Enter on a navigation button opens the page and focus lands on its heading, and the focused control shows a ring; the page's CSP
is `default-src 'none'` with a nonce script and local resources only, `eval`, an inline script and a network fetch are all blocked and
no remote resource is referenced; hostile task text (`<img onerror>`, `<script>`, a `command:` link) is shown as plain text and runs
nothing; a task's Cancel button goes webview → allowlist → command → the native confirmation → the real host (task cancelled); with the
sidebar showing another view and the Control Center closed there is no watcher and no fetch; 60 idle seconds with the sidebar visible
cause 0 redraws and 0 change notifications (about 32 fetches: agents every 3 s, providers every 5 s) and start no browser session;
`Restart Gateway` asks first (Cancel keeps the gateway; Restart replaces it).

## Host matrix for the presentation

| Environment | Result |
| --- | --- |
| VS Code Stable 1.149.1, Windows | screenshots, all in-editor checks, two-window run |
| VS Code Insiders 1.150.0, Windows | in-editor checks, host suite, smoke, Remote-WSL |
| VS Code 1.147.0 (oldest supported), Windows | in-editor checks, host suite, smoke, Remote-WSL |
| Installed VSIX (win32-x64) on Stable | in-editor checks of the page and confirmations (the checks that need the development build are skipped) |
| Remote - WSL | the installed Linux VSIX activates in the WSL host, one extension, gateway and native module answer, the Control Center opens as one tab; its rendering in a remote window was **not** captured |
| Remote - SSH, Dev Containers, macOS | **UNVERIFIED** (no host) |
| Other editors | out of scope (ADR-0034) |

## Accessibility and theming outcomes

Four themes were captured (Dark Modern, Light Modern, High Contrast, High Contrast Light), sidebar widths 220/280/340/480 px at heights 600 and
900 px, and editor widths 712, 1072, 1432 and 402 px (narrow layout: navigation wraps above the page). Text carries state with an icon
and a word; filled chips become outlined in high contrast. Limits: at 220 px the sidebar truncates the state words of long rows (the
tooltip and the page carry them); the contrast ratios were judged by eye, not measured; no screen reader was run.

## Acceptance traceability

| ID | Result | Evidence |
| --- | --- | --- |
| PR-01 one extension, one VSIX per platform | passed | `verify-vsix`, `exclusions.test.ts`, `smoke.mjs` (exactly `["mewisme.codemcp"]`) |
| PR-02 three compact native views | passed | `manifest.test.ts`; `05-sidebar-fx-mixed` |
| PR-03 no blank region hiding agents or providers at 600 px | passed | `07-sidebar-fx-height600-dark` |
| PR-04 readable within seconds | passed | `02-workspace-active`, `10-cc-overview` |
| PR-05 Control Center with six destinations | passed | host suite (one tab, messages), `verify.mjs`, `10-cc-*` |
| PR-06 advanced data reachable | passed | command map above, `10-cc-tools.*` |
| PR-07 login, done, check workflow | **partial**: states, wording, routing and the real "sign in first" path; the live provider sign-in is human-only and was not run | see the result column |
| PR-08 honest verified/unknown/stale | passed | `presentation.test.ts` (TTL expiry, detach, no gateway, no answer yet) |
| PR-09 integrated default, external opt-in and probe | passed (display and routing; the opt-in flow is the existing tested command) | `browser-settings.test.ts`, `10-cc-browser` |
| PR-10 manual chat workflow stated accurately | passed | wording tests, `10-cc-agents`, `03-real-task-waiting` |
| PR-11 status rows cannot act | passed | row-click regression test, `verify.mjs` (real clicks), manifest test |
| PR-12 one factual status source | passed | shared selectors; `presentation.test.ts` "sidebar and Control Center read the same summaries" |
| PR-13 approvals native and authoritative | passed | a real approval modal answered during the capture; the Cancel confirmation; approvals tests unchanged |
| PR-14 CSP, allowlist, sanitized content | passed | `presentation-store.test.ts` (decoder), `verify.mjs` (CSP probes, hostile text), host suite (non-allowlisted messages dropped) |
| PR-15 no secrets or private paths in the page or diagnostics | passed | `presentation.test.ts` (tokens, paths, queries, reply text), diagnostics tests |
| PR-16 keyboard and focus | passed for the page (scripted in a real window); the native trees use the editor's own keyboard model and were not scripted | see the result column |
| PR-17 dark, light, high contrast | passed | `30-*`, `31-*` |
| PR-18 widths | passed | `06-*`, `40-*`, `41-*` |
| PR-19 no unconditional 3 s rebuild | passed | `presentation-store.test.ts`, idle measurement above |
| PR-20 remote authority and host preserved | **partial**: Remote-WSL smoke passes with the Control Center opening; SSH and Dev Containers not available | see the result column |
| PR-21 no new backend requirement or browser automation | passed | no product change under `crates/` (one test race fixed) |
| PR-22 version `0.1.0` | passed | `pnpm run versions:check` |
| PR-23 no release, push, tag, publication | passed | git history; nothing was pushed |
| PR-24 real visual evidence on supported hosts | **partial**: Stable has the full set; Insiders and 1.147.0 have the scripted checks, not screenshots | see the result column |
| PR-25 existing commands and security prompts reachable | passed | manifest test, command map |
| PR-26 diagnostics not on the default screen | passed | `01-first-run`, `10-cc-overview` |
| PR-27 works when host or gateway data is unavailable | passed | unit tests for every page with no data, `20-*`, `21-*` (fixtures) |
| PR-28 obsolete views, commands and tests removed | passed | seven views, three commands and the node builders removed; `manifest.test.ts` |

## Fixtures

Screenshots whose names contain `fx` replace parts of the shown state (a verified or expired sign-in, a failed gateway, a rejected key) through
`CODEMCP_VISUAL_FIXTURE`, a development-build-only switch (`src/ui/presentation/fixture.ts`); the rendering is the real extension in a real
editor, but those states were not produced by a real provider or a failing machine. Everything else (activation, the task, the dialogs,
the gateway restart) is real.
