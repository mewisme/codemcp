# Browser tools

**Language:** English · [Tiếng Việt](../vi/guides/browser.md).

CodeMCP gives MCP clients `browser_*` tools: sessions and tabs, navigation and history, pointer and keyboard input,
uploads, reading the page (snapshot, screenshot, links, images, tables, accessibility tree, console, network), page
scripts, cookie and storage transfer through host folders, emulation and HAR export. The
[tool reference](../reference/tools.md#browser-tools) lists each one with its category and whether it asks. The only
browser engine is **Camoufox**, CodeMCP's own privacy-hardened Firefox, installed
from Runtimes & Assets and driven over its automation pipe. There is no Integrated Browser, no installed Chrome, Edge or Chromium, no CDP
driver and no setting, command or button that chooses a browser, a Chrome profile folder or a connector app id. If Camoufox is not installed
or cannot start, the tools return a truthful `Unavailable` and nothing else is affected. CodeMCP does not
sign in to any website for you or for a client.

Older settings that named a removed engine (`codemcp.browser.backend`, `codemcp.browser.external.*`, `codemcp.browser.headless`)
still load; those values are ignored. Nothing is migrated, copied or deleted, in particular not a Chrome profile folder you may have left on disk.

## The Browser page and the live viewer

The **Browser** page of the Control Center (Integrations, Browser) is the hub of the Camoufox browser. It has four tabs:

- **Overview**: whether Camoufox can run now (installed with its version, being installed, failed, offline, or not available on this platform; it never says ready unless the Asset Manager did), a link to **Runtimes & Assets** to install it, reinstall it or clean up old versions, and counts of profiles, sessions, tabs and live views.
- **Profiles**: create, delete, change the mode of and share *tool* profiles. A browser tool can open a profile only after you give its caller access. Taking access away closes that caller's sessions on the profile, and deleting a profile deletes its cookies and sign-ins; each asks first. A **Sign-in profile of an earlier version** is listed apart when one is left on this computer: it can only be deleted, which removes the ChatGPT and Gemini sign-ins saved in it from the disk. Tools can never open it.
- **Sessions**: every open session with its owner, kind of profile (private or saved), mode, tabs, live views and whether you control it. **Open the viewer**, close a session or one tab, or restart a session in the other mode. A running browser cannot change its mode, so a restart closes the profile's sessions: the pages, forms and unsaved state in them are lost and the agent has to open the browser again. A private session has no profile to restart on; close it instead.
- **Settings**: the mode private sessions start in (`codemcp.browser.privateMode`, headless by default) and the gateway's fixed limits.

**Open the viewer** opens a dedicated editor tab for that session (never a page of the Control Center). A session that has a window of its own shows a card with a **Focus window** action; nothing is streamed. A headless session is streamed as pictures of the tab: 8 a second at 960 x 600 by default, never more than 15 a second or 1280 x 800, one picture per acknowledgement and within a byte budget. Only the tab that opened the stream receives the pictures, a window has at most 2 views and the gateway 4, views of the same browser tab share one capture, and no picture is ever logged, traced, audited or written to disk (the audit trail records only that a view was opened, controlled or closed). The stream ends when you close or hide the tab, when the browser tab it shows closes or crashes, when the session ends, when the window loses the gateway and when the window's workspace changes, and the tab says why.

**Take control** lets you click and type in the picture. While you hold control the agent's browser calls are refused (a person is controlling this browser), and you cannot take control while the agent is in the middle of an action. Pointer and keyboard are mapped from the picture to the page with the sizes last seen; this is not a pixel-perfect replay. When control ends, keys and mouse buttons you still hold are released in the page, and the element references the agent held are retired, so it must look at the page again before its next action. **Shift+Escape** releases control from the keyboard.

The gateway and its browser run on the machine that hosts the extension. In a remote window that is the remote host: the viewer shows pictures from there, and a headed window opens on that host's display, which may not be the screen you are looking at.

## Settings

`codemcp.browser.privateMode` (`headless` default | `headed`) and `codemcp.browser.allowPrivateNetwork` (default off: private and loopback
destinations are refused, enforced by a filtering proxy). Commands: *CodeMCP: Test Browser*,
*Close All Browser Sessions* and the Browser hub commands (profiles, sessions, viewer). Nothing starts a browser by itself.

## What is implemented

- **Sessions.** At most 8 at once, 2 per caller. A session belongs to the principal that opened it; any other principal
  gets "no such browser session". It is bound to the workspace activation that created it and is closed when the lease
  changes or ends (every 0.5 s and on every call). A session is a browser CodeMCP started; your own browsers and tabs are never
  attached to or adopted. A private session uses a throw-away profile (deleted on close).
- **Where it runs.** The gateway drives Camoufox itself over its automation pipe (journal, fencing, approvals); there is no network
  debugging port. Private and loopback destinations are refused unless the owner allows them.
- **Approvals.** `browser_open`/`browser_navigate` (network) and `browser_click`/`browser_type` (control) follow the
  [permission mode](permissions-and-operations.md#permission-modes): the default asks, and the prompt names the URL or the target: the
  element ref, the whole selector or the coordinates, the tab, and the role and name a click expects. Page scripts
  (`browser_evaluate`, `browser_init_script`), loading cookies or localStorage into a session and exporting its storage
  state are `execute`, so Auto Execute and Trusted Workspace run them without asking; in a mode that asks, they ask on
  every call, with no grant for the session. Reading a snapshot or screenshot and closing a session never ask.
- **URL policy.** Only `http` and `https` URLs without embedded credentials. `file:`, `chrome:`, `devtools:`,
  `javascript:`, `data:` and `view-source:` are refused before any browser is touched.
- **Login.** A person signs in by hand. Typing into a password field is refused, also one inside a frame or shadow
  root, and no character is typed while focus is in a frame of another site; password values are never read. No MFA,
  CAPTCHA, passkey or bot-check automation.
- **Cookies and storage.** `browser_export_storage_state` saves them to a file in the host's browser exports folder;
  `browser_import_cookies` loads a file from the host's cookies folder and `browser_import_local_storage` writes the
  values the call names. Cookie and storage values from the browser are never returned to the client.
- **Untrusted content.** Snapshots and screenshots are marked `[UNTRUSTED WEB CONTENT ...]`; structured results carry
  `untrusted: true`. Prompt injection from pages is mitigated by marking and by approvals, not prevented.
- **Telemetry.** URLs reported by the tools drop query and fragment; audit records hold argument fingerprints only;
  errors contain no page content, URLs or local paths.

## Limits of the single gateway

The gateway, its browser sessions and the single active workspace are per host machine. A local window and
a Remote-WSL window each have their own gateway and their own browser sessions.

## Tested

Camoufox against a local site through the Manager and the real gateway (navigate/read/click/type/screenshot, cleanup, two principals
sharing nothing, password refusal, URL policy, the private-network proxy, limits, generation fencing, crash handling, profiles and the
viewer); the real gateway (approvals, NotActive, handoff closing sessions, `Unavailable` without Camoufox). **Not run:** browser sessions
through a remote host, SSH/Dev Containers.

Test harnesses that provision Camoufox keep the verified archive in `<repo>/.local/camoufox-cache` (`CODEMCP_ASSET_CACHE`), so a second
run does not download it again; the Asset Manager still hashes the cached archive against the digest GitHub published.
