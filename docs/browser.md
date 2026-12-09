# Browser tools

CodeMCP gives MCP clients a small set of browser tools (`browser_open`, `browser_navigate`, `browser_snapshot`,
`browser_screenshot`, `browser_click`, `browser_type`, `browser_list`, `browser_close`) and uses the same browser for
the person's provider sign-in and chat tabs. There are exactly **two** backends and **no fallback between them**
(ADR-0030). If neither is usable the tools return a truthful `Unavailable` and nothing else is affected.

| Backend | What it is | When it is used |
| --- | --- | --- |
| **Integrated Browser** (default) | The editor's own browser tab, driven through the public `editor-browser` debug session and its loopback CDP proxy. Needs an editor that ships it. | Always, unless you chose the other backend. |
| **Installed browser** (explicit opt-in) | A Chromium-based browser already installed on this machine that **you** chose in Settings. | Only when `codemcp.browser.backend` is `external`, `codemcp.browser.external.enabled` is on and a browser was chosen. |

There is no embedded Webview renderer, no screencast, no downloaded browser and no silent fallback. An installed
browser is never started because the Integrated Browser failed; the tools say what is wrong instead.

## Where each backend works (measured)

Evidence: `docs/audit/evidence/integrated-browser-spike.txt`, `integrated-browser-storage.txt`, `topology-spike.md`.

| VS Code | Integrated Browser | Notes |
| --- | --- | --- |
| Stable 1.149.1, Insiders 1.150, 1.147.0 (Windows, local) | **works** with no proposed API: create target, evaluate, navigate, click, screenshot, close (the whole host suite runs it through real MCP calls) | Cookies persist across tab close and editor restart (shared editor storage, origin-separated). |
| 1.100.0 | **refused** ("Configured debug type 'editor-browser' is not supported") | Reported as Unavailable. |
| 1.101.0 to 1.146.0 | not supported: bisected with the host suite, which first passes on 1.147.0 (1.145.0 and 1.146.0 open a browser but a link click does not complete the navigation the adapter waits for; the others in between were not inspected one by one) | Hence `engines.vscode ^1.147.0`. |
| Remote-WSL (Stable 1.149.1, Insiders, 1.147.0) | the browser belongs to the local window, the extension to the WSL host; the remote suite checks activation and the gateway, not a browser session | Browser sessions through a remote host are **not tested**. |
| SSH, Dev Containers, macOS, arm64 | **not tested** | Not claimed. |

The built-in browser's debug route is `editor-browser` plus the debug adapter's `requestCDPProxy` request. The debug type is public; the request is an internal contract of VS Code's debug adapter, so every use is feature-detected, time-bounded and validated, and a failure is reported as Unavailable (never worked around). No proposed API (`vscode.window.openBrowserTab`) is used or required.

## Settings

`codemcp.browser.backend` (`integrated` default | `external`), `codemcp.browser.external.enabled` (default off),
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
  your own tabs are never attached to or adopted. One exception avoids an empty tab: when the editor's browser is not running yet and a person's sign-in tab is the first thing to open, the extension starts the editor's browser on the sign-in address and the session uses that one page (the editor's own start page) instead of leaving an empty `about:blank` tab beside it. An installed browser uses a throw-away profile (deleted on close),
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
- **Login.** The person signs in by hand. Choosing Done checks the open tab for a signed-in page (the message box, the account menu or the chat list, and no sign-in controls); if it does not see one the tab stays open and the message says what was seen. Typing into a password field is refused and password values are never read.
  No MFA, CAPTCHA, passkey or bot-check automation; no cookie import or export; no reading of cookies or storage.
- **Untrusted content.** Snapshots and screenshots are marked `[UNTRUSTED WEB CONTENT ...]`; structured results carry
  `untrusted: true`. Prompt injection from pages is mitigated by marking and by approvals, not prevented.
- **Telemetry.** URLs reported by the tools drop query and fragment; audit records hold argument fingerprints only;
  errors contain no page content, URLs or local paths.

## Providers

ChatGPT Web and Claude Chat are used only through the person: the provider tab is opened for them, and what is read
from a page is limited to a few yes/no facts (composer visible, login form visible, challenge visible, host) to show the
privacy mode and the sign-in status. See [agents.md](agents.md) and [provider-terms.md](provider-terms.md).

## Limits of the single gateway

The gateway, the Integrated Browser connection and the single active workspace are per host machine. A local window and
a Remote-WSL window each have their own gateway and their own browser sessions.

## Tested

Real Chrome against a local site through the Manager (navigate/read/click/type/screenshot, cleanup, two principals
sharing nothing, password refusal, URL policy, limits, generation fencing, crash handling); the real gateway (approvals,
NotActive, handoff closing sessions, Unavailable without a backend); discovery and probing of installed browsers with a
labelled fake browser; the Integrated Browser end to end through real MCP calls on VS Code 1.147.0, Stable 1.149.1 and Insiders, and the
Unavailable result on 1.100.0. **Not run:** browser sessions through a remote host, SSH/Dev Containers, macOS, a real provider site.
