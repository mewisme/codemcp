# Browser tools

CodeMCP gives MCP clients a small set of browser tools backed by **managed, isolated browser sessions**. They never
touch the user's own browser, profile or cookies, and nothing signs in on the user's behalf.

## Capability matrix (VS Code Integrated Browser and alternatives)

Provenance: Phase 0 API audit (commit-anchored, `docs/phase-0/api-compatibility-matrix.md`) re-checked by the host suite
on VS Code 1.93.0 and 1.149.0 and on Cursor 1.147.0.

| Capability | VS Code 1.93 | VS Code 1.149 (stable) | Cursor 1.147 | Status | Used? |
| --- | --- | --- | --- | --- | --- |
| Integrated Browser, open/navigate/DOM/click/screenshot for a third-party extension | no API | `vscode.window.openBrowserTab` exists but every call fails with `Extension ... CANNOT use API proposal: browser` | no public API | **unsupported** (proposed API only; not available to published extensions) | no |
| Browser tools via `vscode.lm.invokeTool` | no | experimental, owned by the editor's own agent harness, awaits UI confirmation | no | **experimental / editor-specific** | no |
| Cursor browser automation | n/a | n/a | private `cursor.*` commands | **editor-specific, private** | no |
| Playwright/CDP into the Integrated Browser, `webContents`, debug-port or profile/cookie extraction | no | no | no | **forbidden**: not used anywhere | no |
| **Managed Chromium/CDP sessions** (this feature) | yes | yes | yes | **supported** on Windows (tested with Edge), Linux/macOS code paths present | yes |

The Integrated Browser is therefore **not** used. `openBrowserTab` is probed by the host suite only to record that it
is still refused; a future stable API can be adopted behind the same tools without changing them.

## What is implemented

Tools: `browser_open`, `browser_navigate`, `browser_snapshot`, `browser_screenshot`, `browser_click`, `browser_type`,
`browser_list`, `browser_close` (`crates/browser`, wired into the gateway).

- **Isolation.** Each session is its own Chrome/Edge/Chromium process with its own throw-away profile directory
  (deleted on close): no shared cookies, storage or tabs between sessions, callers or workspaces. Sessions belong to the
  principal that opened them; any other principal gets the same "no such browser session" as for a missing id.
- **Lifecycle.** At most 3 sessions at once (2 per caller). A session is bound to the workspace activation that created
  it: when the lease changes or ends (checked every 0.5 s and on every call) it is closed and its process tree killed.
  Closing, gateway shutdown and a crashed browser all clean up processes and profiles. On Windows browser processes also
  join a kill-on-close job object, so they die if the gateway is killed.
- **Where it runs.** In the gateway, i.e. on the user's **local desktop**, whatever the workspace location. A remote
  (SSH/WSL/container) workspace never spawns a browser remotely; its window only supplies the approval prompt.
- **Approvals.** `browser_open`/`browser_navigate` (network) and `browser_click`/`browser_type` (control) need user
  approval and name the URL/element; reading a snapshot or screenshot and closing a session do not.
- **URL policy.** Only `http` and `https` URLs without embedded credentials; `file:`, `chrome:`, `devtools:`,
  `javascript:`, `data:` and `view-source:` are refused before any browser starts. Links the page itself follows are the
  browser's normal behaviour.
- **Login.** Sessions are headful by default so the user can sign in interactively in the visible window. Typing into a
  password field is refused and password values are never read. There is no MFA, CAPTCHA, passkey or bot-check
  automation and no cookie import or export. Profiles are ephemeral, so logins do not persist between sessions.
- **Untrusted content.** Snapshots and screenshots are marked `[UNTRUSTED WEB CONTENT ...]`; structured results carry
  `untrusted: true`. Prompt injection from pages is mitigated by marking and by approvals on every action, not
  prevented.
- **Telemetry.** URLs reported by the tools drop query and fragment; audit records hold only argument fingerprints;
  errors contain no page content, URLs or local paths.
- **DevTools endpoint.** Chrome's own `--remote-debugging-port=0` bound to 127.0.0.1 of that private process, discovered
  through its profile's `DevToolsActivePort`; it is never attached to a browser the user already runs.

## Availability and fallback

If no browser is installed (or `CODEMCP_BROWSER_PATH` / `codemcp.browser.executablePath` points nowhere), browser tools
return `UnsupportedCapability` stating why and listing alternatives; every other tool and every tunnel is unaffected.
Settings: `codemcp.browser.executablePath`, `codemcp.browser.headless` (machine scope; applied when the gateway next
starts). Gateway environment: `CODEMCP_BROWSER_PATH`, `CODEMCP_BROWSER_HEADLESS=1`.

## Browser-backed agents

A ChatGPT-Web-style agent backend (driving a logged-in chat page) is **not implemented**: it would be a fragile
integration over a third party's DOM and needs an interactive login and an account that were not available. The
`AgentBackend` trait remains the single place a browser-backed backend would plug in, using these sessions.

## Tested

Real headless Edge against a local site: navigate/read/click/type/screenshot, cleanup of process and profile, two
sessions and two principals sharing nothing (cookie probe), password refusal, URL policy, limits, generation fencing,
crash handling; the same through the real gateway (approvals, NotActive, handoff closing sessions, no-browser fallback)
and through the real extension on VS Code 1.93.0 and stable. On Debian the no-browser fallback was verified; a real
Linux/macOS browser run, Cursor browser runs and a visible-window sign-in were **not** run.
