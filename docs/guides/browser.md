# Browser tools

**Language:** English · [Tiếng Việt](../vi/guides/browser.md).

CodeMCP gives MCP clients a small set of browser tools (`browser_open`, `browser_navigate`, `browser_snapshot`,
`browser_screenshot`, `browser_click`, `browser_type`, `browser_list`, `browser_close`) and uses the same browser for
the person's provider sign-in and chat tabs. Camoufox is the default; the Integrated Browser and an installed browser remain only as deprecated choices for people who saved them, and there is **no fallback between any of them**
If neither is usable the tools return a truthful `Unavailable` and nothing else is affected.

| Backend | What it is | When it is used |
| --- | --- | --- |
| **Camoufox** (default) | CodeMCP's own Camoufox browser, installed in Runtimes & Assets. Each provider account keeps its own sign-in profile. | Always, unless you saved another choice. |
| **Integrated Browser** (deprecated) | The editor's own browser tab, driven through the public `editor-browser` debug session and its loopback CDP proxy. Needs an editor that ships it. | Only when you saved `codemcp.browser.backend` = `integrated` earlier; you are warned and nothing is migrated. |
| **Installed browser** (deprecated, explicit opt-in) | A Chromium-based browser already installed on this machine that **you** chose in Settings. | Only when `codemcp.browser.backend` is `external`, `codemcp.browser.external.enabled` is on and a browser was chosen. |

There is no embedded Webview renderer, no Chromium screencast (the only live view is the Camoufox viewer below), no downloaded browser and no silent fallback. An installed
browser is never started because the Integrated Browser failed; the tools say what is wrong instead.

## The Browser page and the live viewer

The **Browser** page of the Control Center (Integrations, Browser) is the hub of the Camoufox browser. It has four tabs:

- **Overview**: whether Camoufox can run now (installed with its version, being installed, failed, offline, or not available on this platform; it never says ready unless the Asset Manager did), a link to **Runtimes & Assets** for install, repair and rollback, and counts of profiles, sessions, tabs and live views. Signing in to a provider stays under **Agent backends**.
- **Profiles**: create, delete, change the mode of and share *tool* profiles. A browser tool can open a profile only after you give its caller access. Taking access away closes that caller's sessions on the profile, and deleting a profile deletes its cookies and sign-ins; each asks first. The profiles of agent backends are listed read-only: no browser tool can use them and nothing here changes them.
- **Sessions**: every open session with its owner, kind of profile, mode, tabs, live views and whether you control it. **Open the viewer**, close a session or one tab, or restart a session in the other mode. A running browser cannot change its mode, so a restart closes the profile's sessions: the pages, forms and unsaved state in them are lost and the agent has to open the browser again. A private session has no profile to restart on; close it instead.
- **Settings**: Camoufox as the engine of the browser tools (`codemcp.browser.backend` = `camoufox`), the mode private sessions start in (`codemcp.browser.privateMode`, headless by default) and the gateway's fixed limits.

**Open the viewer** opens a dedicated editor tab for that session (never a page of the Control Center). A session that has a window of its own shows a card with a **Focus window** action; nothing is streamed. A headless session is streamed as pictures of the tab: 8 a second at 960 x 600 by default, never more than 15 a second or 1280 x 800, one picture per acknowledgement and within a byte budget. Only the tab that opened the stream receives the pictures, a window has at most 2 views and the gateway 4, and no picture is ever logged, traced, audited or written to disk (the audit trail records only that a view was opened, controlled or closed). The stream ends when you close or hide the tab, when the session ends, when the window loses the gateway and when the window's workspace changes, and the tab says why.

**Take control** lets you click and type in the picture. While you hold control the agent's browser calls are refused (a person is controlling this browser), and you cannot take control while the agent is in the middle of an action. Pointer and keyboard are mapped from the picture to the page with the sizes last seen; this is not a pixel-perfect replay. When you release control the element references the agent held are retired, so it must look at the page again before its next action. **Shift+Escape** releases control from the keyboard.

The gateway and its browser run on the machine that hosts the extension. In a remote window that is the remote host: the viewer shows pictures from there, and a headed window opens on that host's display, which may not be the screen you are looking at.

## Where each backend works

| VS Code | Integrated Browser | Notes |
| --- | --- | --- |
| Stable 1.149.1, Insiders 1.150, 1.147.0 (Windows, local) | **works** with no proposed API: create target, evaluate, navigate, click, screenshot, close (the whole host suite runs it through real MCP calls) | Cookies persist across tab close and editor restart (shared editor storage, origin-separated). |
| 1.100.0 | **refused** ("Configured debug type 'editor-browser' is not supported") | Reported as Unavailable. |
| 1.101.0 to 1.146.0 | not supported: bisected with the host suite, which first passes on 1.147.0 (1.145.0 and 1.146.0 open a browser but a link click does not complete the navigation the adapter waits for; the others in between were not inspected one by one) | Hence `engines.vscode ^1.147.0`. |
| Remote-WSL (Stable 1.149.1, Insiders, 1.147.0) | the browser belongs to the local window, the extension to the WSL host; the remote suite checks activation and the gateway, not a browser session | Browser sessions through a remote host are **not tested**. |
| SSH, Dev Containers, macOS, arm64 | **not tested** | Not claimed. |

The built-in browser's debug route is `editor-browser` plus the debug adapter's `requestCDPProxy` request. The debug type is public; the request is an internal contract of VS Code's debug adapter, so every use is feature-detected, time-bounded and validated, and a failure is reported as Unavailable (never worked around). No proposed API (`vscode.window.openBrowserTab`) is used or required.

## Settings

`codemcp.browser.backend` (`camoufox` default | deprecated `integrated` | deprecated `external`), `codemcp.browser.external.enabled` (default off),
`codemcp.browser.external.executablePath`, `codemcp.browser.headless`, `codemcp.providers.verifyInContext`. Commands:
*CodeMCP: Choose Browser Backend*, *Choose Installed Browser*, *Rescan Installed Browsers*, *Test Browser*, *Turn
Installed Browsers Off*. Nothing starts a browser by itself: scanning reads the file system, and probing a
user-writable program needs your confirmation naming the file. Installed browsers found in system locations
(Program Files, `/usr/bin`, `/Applications`, Snap, Flatpak) are trusted vendors; anything else needs consent.
`CODEMCP_BROWSER_PATH` is an explicit test/CI opt-in that behaves like choosing that browser.

## What is implemented

- **Sessions.** At most 3 at once, 2 per caller. A session belongs to the principal that opened it; any other principal
  gets "no such browser session". It is bound to the workspace activation that created it and is closed when the lease
  changes or ends (every 0.5 s and on every call). An Integrated Browser session is a NEW tab that CodeMCP created;
  your own tabs are never attached to or adopted. VS Code opens one empty `about:blank` page when its browser debug session starts and keeps it for as long as the session lives; CodeMCP leaves it alone. Using that page as the sign-in page was tried and rejected: it is the page VS Code's debugger drives, and sites that check for a debugger (claude.ai's bot check never finished) refuse to load in it, while a tab CodeMCP creates loads normally. An installed browser uses a throw-away profile (deleted on close),
  except for provider sign-in, which uses a persistent profile under the gateway's state directory
  (`browser-profiles/auth/<provider>`, removed by Forget).
- **Where it runs.** The gateway drives the browser (CDP, auth, journal, fencing); for the Integrated Browser the
  extension acquires the loopback proxy URL through the public debug API and hands it over. The CDP client is
  loopback-only, 24 MiB per message, at most 64 pending requests, and uses no events (the editor's proxy forwards none),
  so page loads are detected by polling `document.readyState`.
- **Approvals.** `browser_open`/`browser_navigate` (network) and `browser_click`/`browser_type` (control) need user
  approval and name the URL/element; reading a snapshot or screenshot and closing a session do not.
- **URL policy.** Only `http` and `https` URLs without embedded credentials. `file:`, `chrome:`, `devtools:`,
  `javascript:`, `data:` and `view-source:` are refused before any browser is touched. Provider tabs also stay within
  the provider's origin.
- **Login.** The person signs in by hand. Typing into a password field is refused and password values are never read.
  No MFA, CAPTCHA, passkey or bot-check automation; no cookie import or export; no reading of cookies or storage.
- **Untrusted content.** Snapshots and screenshots are marked `[UNTRUSTED WEB CONTENT ...]`; structured results carry
  `untrusted: true`. Prompt injection from pages is mitigated by marking and by approvals, not prevented.
- **Telemetry.** URLs reported by the tools drop query and fragment; audit records hold argument fingerprints only;
  errors contain no page content, URLs or local paths.

## Account tabs

The sign-in tab of an account (ChatGPT Web, Claude Web; Gemini Web is managed only) is used only through the person: the tab is opened for them, and what is read
from a page is limited to a few yes/no facts (composer visible, login form visible, challenge visible, host) to show the
privacy mode and the sign-in status. See [agents.md](chat-tasks-and-managed-agents.md) and [provider-terms.md](../concepts/provider-terms.md).

## ChatGPT Web managed driver

(Claude Web and Gemini Web managed backends use the same driver with their own site adapters; see [agent backends](agent-backends.md).)

A managed subagent can be a real ChatGPT Web **Temporary Chat** in a managed browser tab (`codemcp-web-agent`, ChatGPT adapter `web_agent::sites::chatgpt`).
The owner's opt-in is handled elsewhere; this section describes what the driver does once it is asked to.

- **Flow.** Open `https://chatgpt.com/?temporary-chat=true`, dismiss the Temporary Chat onboarding dialog, and wait for a
  *fresh* surface: the server confirms a signed-in session (`/api/auth/session`), exactly one visible composer, the exact
  Temporary Chat address and zero existing turns. Then, per turn: optional model/effort selection (verified), clear the composer, type
  `@<Connector>` with real input events, wait for the floating menu and press Enter (script-synthesised insertion does not
  create the chip on the live site; Enter is only pressed when the connector's menu entry was seen, because Enter without
  a menu would send the text), verify that exactly one structured mention chip exists and that it is the configured
  connector (display name, and the app id when configured), type the prompt after it and verify the remaining text equals
  the prompt, click Send once, prove that ChatGPT accepted it, and wait for a stable final
  answer (the answer stays unchanged for 1.5 s and a completion action is visible). Follow-ups reuse the same chat.
  Every wait is configurable; cancelling stops generation and closes the tab.
- **Readiness preflight.** `preflight` opens Temporary Chat, reads sign-in and the account name/email (for the immediate
  answer only; never stored), types only `@<Connector>` and chooses the menu entry, reports whether the connector mention appeared
  (`Verified`, `NotFound`, `Ambiguous`, `Unknown`) with the attribute *names* of the matched elements, then clears the
  composer. It never presses Send, so it backs a "Check connector" action safely.
- **Fails closed** on: a challenge or CAPTCHA page, a login page or expired session, a redirect off `chatgpt.com`, a rate
  limit, an unexpected number of composers, existing turns in a "fresh" chat, a connector mention that is missing,
  duplicated or dropped (nothing is sent), a prompt that changed in the composer, and a Send whose activation or
  acceptance cannot be proven (`SubmissionAmbiguous`: the prompt is never resent). A tab closed by the user is an
  upstream failure.
- **Never done:** solving or bypassing challenges, entering credentials, MFA or passkeys, reading cookies, tokens or
  storage, or copying browser state. Prompts and answers are not logged. The answer text read from the page is advisory
  diagnostics; the authoritative result of a managed agent is its own completion call.
- **Selectors may break.** All selectors and page scripts live in `crates/web-agent/src/sites/chatgpt/{selectors.rs,scripts.rs,js/}`
  and were tuned against the live site; a ChatGPT interface change can break the composer, Send/Stop, turn, completion
  action or connector-mention matching. A broken contract surfaces as `ui_contract`, `connector_mismatch` or
  `completion_ambiguous`, never as a guessed success.
- **Tests.** The driver runs against a labelled local fixture site (`crates/web-agent/tests/fixtures/chatgpt_mock.html`) in the machine's
  own headless Chrome/Edge; the origin override exists for tests only. **Not run:** the real chatgpt.com.

## Limits of the single gateway

The gateway, the Integrated Browser connection and the single active workspace are per host machine. A local window and
a Remote-WSL window each have their own gateway and their own browser sessions.

## Tested

Real Chrome against a local site through the Manager (navigate/read/click/type/screenshot, cleanup, two principals
sharing nothing, password refusal, URL policy, limits, generation fencing, crash handling); the real gateway (approvals,
NotActive, handoff closing sessions, Unavailable without a backend); discovery and probing of installed browsers with a
labelled fake browser; the Integrated Browser end to end through real MCP calls on VS Code 1.147.0, Stable 1.149.1 and Insiders, and the
Unavailable result on 1.100.0. **Not run:** browser sessions through a remote host, SSH/Dev Containers, macOS, a real provider site.

## Managed agent tabs

Managed web agents ([agents.md](chat-tasks-and-managed-agents.md), "Managed agents") open one isolated tab per attempt under
the system owner `managed-agents`, bound to the workspace generation, on the backend the owner configured: the Integrated
Browser (default) or an installed Chrome. For the installed backend the owner may set an absolute `userDataDir` (never the
personal Chrome profile, no `..`) and a `chromePath`. With a profile directory all attempts are tabs of the ONE Chrome that
owns it: an instance that already runs with CodeMCP's debugging port is attached to through the endpoint recorded outside
the profile (or the `DevToolsActivePort` file it published); otherwise Chrome is started visibly on a reserved loopback port
(`--remote-debugging-port=<n>`, never `0`, which marks the page as automated and triggers Cloudflare challenges; no
`--headless`, no `--enable-automation`). A Chrome that holds the profile without a reachable endpoint (opened for sign-in with
no debugging flag, `node scripts/dev-chrome.mjs login`) is `profile_in_use`: it is left untouched and no second owner is
launched. Closing a managed tab closes that tab only; the profile directory is never deleted or recreated, and a browser
this gateway started is stopped only when the gateway shuts down. The same explicit-port launch is used for every installed
browser session.

**Camoufox backend.** With `adapter: "camoufox"` a managed backend runs on CodeMCP's Camoufox browser, in the provider's own durable
`managed-agent` profile (one per account, kept under the gateway's browser-profile folder, never reachable from the `browser_*` tools). The
attempts of one account are windows of the ONE Camoufox browser that owns that profile, which closes with its last attempt and frees the
profile. **Sign in** opens that profile in a visible window whatever the profile's window preference says; after that, managed attempts follow
the preference (a background window or a visible one). A running profile keeps the window mode it started with: a visible sign-in is refused while
attempts run in the background, and the reverse, instead of changing what you see. Nothing else is started when Camoufox is missing or
the profile is in use. The Integrated Browser and installed Chrome stay as explicit choices until they are removed.
