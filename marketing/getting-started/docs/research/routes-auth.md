# Routes and authentication: what the screen really shows

> Superseded on 2026-12-30 (commit 418d3ea8): a Quick Tunnel is no longer read-only. A Bearer token there gets the permissions it was granted, as on Named; the permission mode and approvals still apply, and the OAuth Quick session also accepts managed tokens allowed on Quick. Statements below that say otherwise describe the earlier product.

Source state: CodeMCP 0.6.0 (`extensions/codemcp/package.json`), commit `dcb1f7b0`, read 2026-12-29. Method: source and repo docs only. No live tunnel, client or account was used. Text in "double quotes" is verbatim UI text; `{x}` is a placeholder filled at run time.

Path prefixes used below:
`UI/` = `extensions/codemcp/src/ui/` · `P/` = `extensions/codemcp/src/ui/presentation/` · `W/` = `extensions/codemcp/src/webview/` · `G/` = `crates/gateway/src/` · `O/` = `crates/oauth/src/`

## 0. Decisions for the screenplay

| Question | Answer |
| --- | --- |
| Best single write-capable route, ChatGPT | **OpenAI Secure MCP Tunnel.** Built for OpenAI clients, no domain, no public URL, no OAuth page, all five categories. The permission mode is the only gate on the CodeMCP side. |
| Best single write-capable route, Claude | **Cloudflare Named Tunnel with "Who may call" = "OAuth".** Stable `https://<hostname>/mcp`, consent in VS Code, scopes chosen per client. Needs a domain on Cloudflare. |
| One route that serves both | Named Tunnel + OAuth. The docs call it "recommended for a stable ChatGPT MCP URL" (`docs/connections/chatgpt-setup.md:54`). |
| Write-capable without a domain | OAuth Quick session. It is **not** read-only, but the address dies with the tunnel and every client must then be added again. |
| Never use for the edit demo | Cloudflare Quick (Bearer). Hard-limited to `read`. |

The ChatGPT pick is my reading of the product (`docs/connections/overview.md:11`: "OpenAI clients"); the docs rank neither option as best for a demo. Plan eligibility is in the provider report. No route has a recorded live run in the docs: real OpenAI service "has not been performed" (`openai-tunnel.md:50`), real Named edge not covered (`cloudflare.md:131`), real ChatGPT and Claude connectors "Not verified" (`oauth.md:184`).

## 1. Compatibility table

Categories = the most the route lets through. The workspace permission mode and approvals still apply afterwards.

| Client | Transport | Credential the owner supplies | How the caller is authenticated | Allowed categories | Endpoint lifetime | Limits |
| --- | --- | --- | --- | --- | --- | --- |
| ChatGPT / OpenAI clients | OpenAI Secure MCP Tunnel | Tunnel ID + OpenAI API key | By OpenAI; CodeMCP sees one caller, `openai-tunnel` | all five, no per-client scopes | Tunnel ID is stable; no URL | No scope picker, no consent page, no per-client revoke. Up to 8 calls at once. |
| ChatGPT, Claude, other hosted OAuth clients | Cloudflare Named, "OAuth" | Tunnel run token + hostname | OAuth, approved once in VS Code | what you ticked, up to all five | Stable hostname | Needs a Cloudflare domain and a dashboard route. No Access application in front. |
| Client with a custom `Authorization` header | Cloudflare Named, "OAuth" | same, plus a CodeMCP token granted "Cloudflare Named Tunnel" | Bearer | token's permissions, up to all five | Stable hostname | System token never works here. |
| Caller that carries a Cloudflare Access assertion | Cloudflare Named, "Cloudflare Access" | run token + hostname + team domain + AUD + callers | Access JWT + allow-list | "Tool categories exposed" (default `read`) | Stable hostname | OAuth clients (ChatGPT, Claude) cannot use it. |
| Client with a custom `Authorization` header | Cloudflare Quick | none from Cloudflare; CodeMCP token | Bearer: system token or token allowed on "Quick Tunnel" | **`read` only** | New `*.trycloudflare.com` name on every start | No uptime guarantee, no streaming, no OAuth. |
| Hosted OAuth client, short test | OAuth Quick session | none | OAuth, approved in VS Code | what you ticked, up to all five | New name on every start; old grants are lost | Started by turning OAuth on, not by the Quick tab. |
| MCP client on the same machine | Local MCP HTTP | none | Bearer: system token (all five) or token allowed on "Local" | all five | Port and system token change on every turn-on and gateway restart | `127.0.0.1` only. Hosted chats cannot reach it. |

Whether ChatGPT or Claude on the web offers a Bearer/header field is a provider fact: UNVERIFIED here.

### Where the categories are enforced

- Quick Bearer: `REMOTE_SCOPES = [Category::Read]` (`G/tokens.rs:34-35`); returned as the limit of the `Remote` connection (`G/tokens.rs:69-74`); put on the Quick router (`G/cloudflare.rs:552`); managed tokens are cut to it (`G/origin.rs:145-152`); the system token gets the router's scopes too (`G/origin.rs:155-158,194`); checked again before each call (`G/tokens.rs:474-512`). Full Control does not widen it (test `full_control_never_widens_what_a_tunnel_may_call`, `crates/gateway/tests/ingress/cloudflare.rs:798`).
- OpenAI tunnel: `scopes: None`, meaning all (`G/tunnel.rs:33-44`; `crates/mcp/src/server.rs:62-66`).
- OAuth: grant scopes on every call; the missing one is refused before dispatch (`G/oauth_origin.rs:339-382`).
- Named + Bearer: `ALL_SCOPES` cut to the token (`G/cloudflare.rs:442-453`). Named + Access: configured scopes, default read (`G/cloudflare.rs:116-119,402-418`).
- Local: system token has no scope limit (`G/http.rs:67-71`).

## 2. Activation

### Shots in order

1. **Install.** Extensions view, "CodeMCP". VS Code 1.82.0 or newer. One extension, nothing else to install.
2. **Open a folder and trust it.** Untrusted: status only; file, search, edit and execution tools stay disabled (`package.nls.json`, `capabilities.untrusted`).
3. **Activity Bar → CodeMCP.** One view, title "CodeMCP".
4. **Sidebar before activation** (`P/sidebar.ts:47-136`), heading "Workspace", rows top to bottom:
   - `<folder name>` / "Not active", with a full-width button **"Activate here"**
   - "Gateway" / "Ready"
   - "Authentication" / "Bearer" on a fresh install (OAuth is off by default)
   - "Subagent"
   - "Permissions" / "Ask for Approval"
   - "Operations" / "0 running"
   - "Camoufox" (browser state; reads "Browser" while the gateway is not attached)
5. **Click "Activate here".** Row status becomes "Active in this window". The block button is replaced by a quiet "Deactivate" icon.
6. **Status bar**: brand glyph + "CodeMCP: active here". Before: "CodeMCP: no active workspace". Clicking it opens the Control Center (`UI/view.ts:17-23`, `UI/status.ts:91-98`).
7. **Open Control Center** from the icon in the sidebar header.

Spelling: the button reads **"Activate here"**; the Command Palette entry is **"CodeMCP: Activate Here"**.

### Control Center frame

Header, left to right (`W/control-center/header.tsx:69-98`, `P/shell.ts:51-69`):

- workspace button: brand mark + folder name + chevron
- **"Overview"**
- **"Work"** ▾: Operations, Subagent, Plans, Tools & Data
- **"Access"** ▾: Connections, Authentication, Permissions
- **"Integrations"** ▾: Capabilities, Browser, Telegram
- **"System"** ▾: Runtimes & Assets, Diagnostics, Settings, What's New, About
- search icon ("Find a page")
- status chip: **"Ready"** with a pass icon

In a narrow tab the menus collapse to a "Pages" button. Film wide enough to avoid that.

**Where gateway "Ready" is visible:** the header chip, its "Activity" panel (first row "Gateway" / "Ready") and the sidebar row. The Overview body has no gateway row while it is healthy. If any row of the panel has failed, the chip names that failure instead.

### Overview page (`P/overview-page.ts:27-92`)

- Not active: a card with the folder name, "No workspace is active, so MCP clients cannot use tools yet.", button "Activate here".
- Active and healthy: no card. Sections: "In progress" (link "All operations"), "Workspace access", "Environment"; "Workspace folders" with several roots; "Other windows" when another window is open.
- "Workspace access" first row: "Ask for Approval" / "Reads run. Every change, command, web action and control asks you first." Then "Local MCP", then only those remote channels that are in use or failing.

Default mode is Ask for Approval for every workspace (`G/policy.rs:70-72`). Modes in order: Read Only, Ask for Approval, Auto Execute, Trusted Workspace, Full Control.

### Another window activates

One workspace is active per machine. Nothing activates on focus or reload.

1. The second window's sidebar row says "Active in {window}" and offers "Activate here".
2. Dialog (`UI/switch-confirm.ts:51-72`): title "Switch to {destination}?". Body lines: "Active now: {source}", "About to activate: {destination}", "Nothing running there will be stopped." (or a list), "CodeMCP waits for running tool calls to finish before switching. If the wait runs out, the switch is blocked and the calls keep running." Buttons: Cancel, and "Activate here" (or "Stop {what} and switch" / "Wait for calls and switch"). From the sidebar or palette it is VS Code's own modal.
3. The first window's status bar changes to "CodeMCP: inactive".
4. Effect on clients:
   - OpenAI tunnel and Bearer clients follow the new workspace. Reads carry a notice; the first changing call is returned once, not run: "The owner switched CodeMCP to another workspace, "{name}": paths, file contents and ids you got before belong to the previous one. This call did not run. …" (`G/switch.rs:122-133`).
   - OAuth grants stay bound to the old workspace. The call fails with `WorkspaceChanged` and VS Code opens "{name} asks to continue in this workspace" with Deny / Approve (`G/oauth_hub.rs:221-236`, `UI/oauth-rebind.ts:38`).

**Filming hazard:** the gateway is a child of the window that started it. Closing or reloading that window ends the gateway; another window starts a new one (`docs/concepts/coordination.md:49`). That counts as a restart for every "what changes on restart" row below.

## 3. Transports

Entry point for all: Control Center → **Access → Connections**.

### Connections, first screen (fresh install)

Sentence: "Local access is off. No remote connection is ready." Heading "Connection channels", rows in this order (`P/channels.ts:35`, `P/connections-page.ts:94-104`):

| Row | Status | Text | Button |
| --- | --- | --- | --- |
| "Local MCP" | "Off" | "No listening socket and no token. Turn it on for local MCP clients; the tunnels and OAuth do not need it." | "Turn on" |
| "OpenAI" | "Not set up" | "no tunnel ID or API key" | none |
| "Cloudflare Named" | "Not set up" | "no tunnel token" | "Copy URL", disabled |
| "Cloudflare Quick" | "Off" | "not running" | "Start" |

While OAuth runs on a Quick Tunnel, a fifth separate row appears: "OAuth Quick session". Below: heading "Access" with "Authentication methods" ("Manage") and "Connection status" ("Diagnostics"), then "Tool exposure" ("Code mode").

Clicking a row opens its screen. Those screens have a tab bar in a **different order**: Overview, OpenAI, Cloudflare Named, Cloudflare Quick, Local MCP. The Overview screen has no tab bar.

"Copy URL" always copies the address **with** `/mcp`. Toast: "Copied the {channel} MCP URL."

### 3A. OpenAI Secure MCP Tunnel

**Prerequisites (outside CodeMCP, `chatgpt-setup.md:34-38`):** a tunnel created in OpenAI Platform and associated with the ChatGPT workspace; a restricted runtime API key with Tunnels Read + Use. CodeMCP creates neither.

**Screen "OpenAI", top to bottom** (`P/connections-page.ts:206-230`):

1. Banner "OpenAI: Not set up", "no tunnel ID or API key".
2. Facts: "Tunnel ID" "Not set"; "API key" "Not stored"; "Connection" "Off".
3. Form "OpenAI Secure MCP Tunnel": "An outbound connection from this machine's gateway to your tunnel. Nothing listens for inbound connections. OAuth is not needed." Fields: switch "Connect the OpenAI Secure MCP Tunnel"; text "Tunnel ID" (placeholder "tunnel id"). "Cancel" / "Save changes" appear only after an edit.
4. Row "API key": "Asked in a masked dialog and kept in the editor's secret storage." Button **"Set up tunnel"** (no ID yet), "Set key" (ID saved), or "Update" and "Delete" (key stored).
5. Buttons "Test connection", "Reconnect". Disabled until on: "Turn the tunnel on and save first."
6. "The connection is outbound only. OpenAI authenticates with your API key; OAuth is not needed for it."

**Shortest path to film: "Set up tunnel".** It asks two dialogs in a row, saves both and turns the tunnel on at first setup (`UI/tunnel.ts:53-68`):

1. "CodeMCP: OpenAI tunnel ID" / "The tunnel ID from your OpenAI Secure MCP Tunnel setup" → OK
2. "CodeMCP: OpenAI tunnel API key" (masked) / "Stored in the editor's secret storage. It is never written to settings, files or logs." → OK

Trap: saving the form with the switch on but no key is refused with "Store the API key before connecting."

**Success:** banner "OpenAI: Connected", detail "0 running, 0 answered"; fact "Connection" "Connected". "Test connection" shows the notification "CodeMCP: connected to the OpenAI tunnel".
**Failure:** "Credentials rejected", "credentials rejected (HTTP {http}): update the key".

**Endpoint form:** none. There is no URL, and the row has no Copy URL button.
**Restart:** the ID and key are kept; the window hands the key to the new gateway and it reconnects. Nothing to change in ChatGPT.
**In ChatGPT (doc, provider UI may differ):** Plugins → + → Add custom MCP server → Connection: Tunnel → select the tunnel or enter the ID → review the warning → create.

### 3B. Cloudflare Quick (Bearer)

**Prerequisites:** none. No Cloudflare account, domain or `cloudflared`. Outbound UDP must be allowed (QUIC only).

**Screen "Cloudflare Quick"** (`P/connections-page.ts:328-356`):

1. Card "Cloudflare Quick" / "Off", button **"Start"**.
2. "Share MCP through a temporary public address without owning a domain. The address can change each time a tunnel is created, and clients then need the new URL."
3. Warning "Anyone with the address can reach it": "The address is public. Every request needs a Bearer token that is allowed on Quick with read permission (or the system token while it is still accepted). With one, a caller can read files of the active workspace. OAuth is not offered and there is no uptime guarantee."
4. Heading "Access" ("Current session" while running): "Authentication" / "Only Bearer tokens allowed on Quick are accepted." / "Manage tokens"; **"Access limit" / "The Quick Bearer route is limited to read access." / "Read only"**.
5. "When should you use Named?" / "Quick promises no uptime. For a fixed address or a long-running service, use a Named Tunnel." / "Set up Named Tunnel".

**Start dialog** (`UI/activate.ts:694-705`): "Start a public Quick Tunnel?" / "A Quick Tunnel publishes CodeMCP on a temporary public trycloudflare.com URL. CodeMCP connects to Cloudflare itself; nothing is installed. Anyone who has both the URL and the access token can read files of the active workspace. It has no uptime guarantee, no streaming support, and stops when you stop it or close the last editor window." Buttons Cancel, **"Start Quick Tunnel"**.

**Then a VS Code notification:** "CodeMCP Quick Tunnel is starting at {url}. Send the token as "Authorization: Bearer <token>". It is shown only now." Button **"Copy Token"**. The URL there has no `/mcp`; use "Copy URL" on the page.

**Success:** card status "Running (public URL)"; row "Temporary address" with "Stop tunnel".
**Endpoint form:** `https://<random-name>.trycloudflare.com/mcp`.
**What a write attempt returns:** a tool error, "this credential may not use write tools" (`G/backend.rs:1914-1929`). In the default Code mode the client still lists `search` and `execute`; the refusal comes when a write tool is called through them (`crates/mcp/src/server.rs:992-1001,1194-1207`).
**Restart:** a Quick Tunnel that was on is started again with a **new address and a new system token**, announced by the same notification. A managed token that allows "Quick Tunnel" stays valid; only the URL changes in the client.

### 3C. OAuth Quick session (separate)

- **Started by turning OAuth on** while no Named Tunnel in OAuth mode exists (section 5). Not started or stopped from the Quick tab.
- Own address and own row "OAuth Quick session". Note on the Quick tab: "This separate session publishes OAuth sign-in and has its own address. It is managed under Authentication."
- Serves OAuth only. A CodeMCP Bearer token is not accepted here, and an OAuth token is not accepted on Bearer Quick.
- Write-capable: scopes come from the grant, not from `REMOTE_SCOPES` (`G/cloudflare.rs:638-675`, `G/oauth_origin.rs:374-392`).
- A new address can take about half a minute to answer from outside.
- **Restart or tunnel death:** new address, so new OAuth issuer; earlier grants end. Banner under Authentication: **"The public URL changed"** / "Clients approved for the earlier URL stop working until they connect again."

### 3D. Cloudflare Named

**Needs `cloudflared`? No.** The connector is embedded in the gateway (`G/cloudflare.rs:1-7`). In the Cloudflare dashboard you may still pick "Cloudflared" as connector type to obtain the token.

**Prerequisites:** Cloudflare account, a domain in it, a **remotely managed** tunnel, its run token.

**Screen "Cloudflare Named"** (`P/connections-page.ts:263-326`):

1. Card "Cloudflare Named" / "Not set up", "Copy URL" (disabled: "Turn the Named Tunnel on and save first.").
2. "Tunnel": row "Tunnel token" / "Used to connect to Cloudflare. It is not an MCP client token." / **"Set token"** (later "Update", "Delete"). Facts "Connector", "Route configuration from Cloudflare" ("Not received yet" → "Received"), "Reached from outside" ("Not verified: nothing has been tried end to end").
3. "Configuration": switch **"Connect the Cloudflare Named Tunnel"**; row "Hostname and access policy" / "Not set · Cloudflare Access" / **"Edit"**.
4. "Access policy": "MCP authentication" / "Cloudflare Access checks every caller." (Access) or "OAuth, or a Bearer token granted to Named." / "Only OAuth is accepted." (OAuth).
5. "Technical details" (opens by itself once a hostname is saved and no route has arrived): "Service URL for the Cloudflare Dashboard route" with Copy, dashboard steps, "Public hostname" with Copy, "Reconnect".

**"Edit" opens a form tab "Cloudflare Named"**, crumb "Connections / Configuration" (`W/editor/kinds/named.tsx:67-121`):

| Order | Field | OAuth mode | Access mode |
| --- | --- | --- | --- |
| top | "Tunnel token" + "Set token" / "Update" | shown | shown |
| Tunnel 1 | "Public hostname" (placeholder `mcp.example.com`) | shown | shown |
| Tunnel 2 | "Who may call": "Cloudflare Access" (default) / "OAuth" | shown | shown |
| Tunnel 3-4 | "Access team domain", "Access audience (AUD)" | hidden | shown |
| Policy 1 | "Allowed callers" (one per line) | hidden | shown |
| Policy 2 | "Allowed browser origins" | shown, leave empty | shown |
| Policy 3 | "Tool categories exposed" (default Read) | hidden | shown |

Changing "Who may call" turns the footer button from "Save" into **"Review changes"**; the review says "This changes how callers are verified." with "Back" / **"Apply changes"**. Footnote while off: "The tunnel is off. Saving does not turn it on."

**Order to film:**

1. "Set token" → dialog "CodeMCP: Cloudflare Named Tunnel token" (masked) → OK.
2. "Edit" → hostname → "Who may call" = "OAuth" → "Review changes" → "Apply changes".
3. Switch on "Connect the Cloudflare Named Tunnel" → dialog "Enable the Cloudflare Named Tunnel?" → "Enable Named Tunnel".
4. Status "Waiting for route" until the dashboard route exists.
5. Dashboard (doc labels): Public Hostname route, hostname exactly as saved, path blank, type HTTP, URL = the copied Service URL. That address is never contacted.
6. Status "Ready"; "Route configuration from Cloudflare" "Received".
7. Only now turn OAuth on, so no Quick Tunnel is started first.

**Do not show the dialog text of step 3 in close-up.** It says "Only requests carrying a valid Cloudflare Access token for your team and audience are served" even when "Who may call" is OAuth (`UI/forms/registry.ts:145`; the text takes no mode). That is wrong for the OAuth route.

**"Ready" is not proof:** "It does not prove that your public hostname answers end to end; try it from a client."

**Endpoint form:** `https://<your-hostname>/mcp`.
**Access vs OAuth:** Access = Cloudflare signs an assertion, CodeMCP checks it plus an allow-list; an empty list admits nobody. OAuth = CodeMCP's own sign-in and consent; no Access application may sit in front.
**Restart:** same hostname, same grants. Clients need no change. If the Named Tunnel is down while clients are authorized, OAuth waits instead of moving: "OAuth waits for its address" / "Use another address…".

### 3E. Local MCP HTTP

**Screen "Local MCP":** card "Local MCP" / "Off" / "Turn on", "Copy connection"; form switch "Local MCP over HTTP".
**Success:** card "Ready", URL `http://127.0.0.1:<port>/mcp`, "Copy URL", "Copy connection".
**"Copy connection" dialog:** "Copy the local MCP connection?" → "Copy connection". It copies JSON: `{"type":"http","url":"…","headers":{"Authorization":"Bearer …"}}`. **That contains a live token: use a fake one on screen.**
**Restart or off/on:** new system token and, by default, a new port. Managed tokens survive.
Good for: the clearest Bearer demonstration, on one machine.

## 4. Bearer tokens

Control Center → **Access → Authentication → "Bearer tokens"**. Tabs on that page: "Sign-in", "Bearer tokens", "Requests", "Authorized clients", "Client IDs".

**List screen** (`P/tokens-page.ts:91-113`): heading "Tokens by application"; "Each token has its own permissions and expiry. The full value is shown only once, when it is created."; filter "Status" ("All statuses"); primary button **"Create token"**. Empty: "No tokens yet" / "Create one per application so each can be limited and revoked on its own." Below: "Compatibility with older clients" with "System token" / "Managed by the gateway · rotates on restart" / "Accepted".

**Create form**, tab title "Create Bearer token", crumb "Authentication / Bearer tokens" (`W/editor/kinds/bearer.tsx:57-124`, defaults `UI/editors/kinds/bearer.ts:227`):

1. "Details": **"Application name"** (1-64 characters); **"Expires after"**: "24 hours" (default), "7 days", "30 days", "Custom date and time" (at most 366 days). Hint "Expires {date} (local time)".
2. **"Connection"** (checkboxes): "Local" (ticked), "Quick Tunnel", "Cloudflare Named Tunnel". Hint "Named Tunnel access is its own grant. Quick Tunnel tokens never get it."
3. **"Requested permissions"**: Read (ticked), Write, Execute "High risk", Network, Control "High risk"; plus "asks for approval" or "blocked by policy" from the active workspace.
4. **"Effective permissions"**, one line per connection. With Quick Tunnel ticked and Write requested, the Quick line still says only "Read". Good shot for the read-only limit.
5. Footer: "No token has been created yet." and **"Review permissions"**.

**Review:** "Create this token?" / "The secret is shown only once, right after the token is created." Table "Property / In use / Proposed". "Back" / **"Create token"**.
**One-time reveal:** "Token “{name}” created" / "Copy it now. It will not be shown again." Field "Bearer token" with "Copy" → "Copied"; "Close". Value starts with `cmcp_`. Only a hash is stored.
**List row:** name, "Active", "{permissions} · {connections} · {time left}", "…{last 4 of id}", "Expires {date}", "Never used" → "Last used {date}". Visible button "Edit"; **"Revoke" is in the row's menu**.
**Revoke:** "Revoke {name}?" / "The token stops working at once and its open sessions end. This cannot be undone. Audit history is kept." / "Revoke token". Status becomes "Revoked"; the row then offers "Delete".
**Edit:** reducing applies at once; adding asks "Widen the access of {name}?" / "Widen access".

Three secrets that must not be mixed on screen: OpenAI API key (CodeMCP → OpenAI), Cloudflare run token (CodeMCP → Cloudflare), CodeMCP Bearer token (client → CodeMCP).

## 5. OAuth

### Turn it on

Authentication → **"Sign-in"** (`P/oauth-page.ts:313-358`, `W/control-center/auth-policy-editor.tsx`):

1. Heading "Sign-in methods". Switch "Require authentication" / "Off is allowed only on loopback with no remote access."
2. "Accepted methods": **"OAuth"** / "A client that needs to sign in starts the approval flow."; **"Bearer token"** / "Accepts CodeMCP tokens granted for that connection."
3. "Cancel", **"Save changes"** → dialog "Apply the authentication change?" → "Apply". It lists the sessions that end and, with no Named Tunnel in OAuth mode, "Turning OAuth on starts a temporary Quick Tunnel with a public address."
4. New section "OAuth: Ready": "Public HTTPS address" (no `/mcp`), **"MCP URL (give this to the client)"** (with `/mcp`), "Permissions offered" "Read, Write, Execute (high risk), Network, Control (high risk)".
5. Line "Discovery checks not run yet · Client authorization not verified (no client has signed in and been approved)".
6. Buttons **"Copy MCP URL"**, "Run discovery check". A passed check proves CodeMCP's own metadata, not a client sign-in.

### Client connects

1. The client's browser opens CodeMCP's page (`G/oauth_origin.rs:485-499`): **"Waiting for approval in VS Code"** / "Approve this connection in your VS Code window, and only if it shows the same code. This page continues automatically." / code in large monospace, form `XXXX-XXXX` (no I, L, O, U, 0, 1). It refreshes every 2 seconds.
2. The window that holds the active workspace opens the consent page at once, without a notification.

### Consent page, exact order (`UI/oauth-consent.ts:58-120`, `W/approval/DecisionPage.tsx:71-136`)

1. Top bar: brand mark, "CodeMCP", workspace name at the right.
2. Title **"{client} wants to connect to this workspace"**, state "Awaiting decision".
3. "This allows an MCP client to use CodeMCP tools in this workspace. It does not sign you in to any website."
4. Box **"Compare the code in your browser"** / "Approve only if you just started this connection and the two codes match. Otherwise deny." / large code.
5. Facts: "Client"; "Who it says it is" ("Verified document at {host}", "Unverified (dynamic registration)" or "Known client"; the unverified one adds "Anyone can register under any name: check the redirect address below."); "Request came from"; "Started at"; **"Redirect address"**; **"Redirect host"**; "Workspace"; "MCP resource".
6. Only for a loopback redirect: a warning that a program on this machine can receive the response.
7. **"Permissions to grant"**, checkboxes:
   - "Read" — "Read and search files, Git state and diagnostics."
   - "Write" — "Edit, create, rename or delete files; commit."
   - "Execute" "High risk" — "Run commands, tests and debug sessions."
   - "Network" — "Use the web and the browser."
   - "Control" "High risk" — "Change CodeMCP's own state, such as starting subagent runs." · "Full access"

   Each is marked "Asked for by the client" or "Additional". Hint: "Tick what this client may do. Control selects every permission and locks the other boxes; clearing it restores your own selection."
8. Closed details "Registration details and client ID".
9. "Decision scope": "Closing this tab, pressing Escape or letting the request expire denies it."
10. Fixed footer, left: "Will grant: Read", "Nothing granted yet", "Expires in {time}. After that this request is denied." Right: **"Deny"** (has the focus), **"Approve"**.

Rules: what the client asked for is preselected, except Control, which never is. If the client names no scope, only Read is preselected (`O/server.rs:551-554`). You may grant fewer or more than asked. Control grants every offered permission. The request expires after 2 minutes (`O/config.rs:59`). Which scopes ChatGPT and Claude request: UNVERIFIED.

After "Approve" the state reads "Decision sent" and the browser returns to the client. After "Deny" the client gets `access_denied`.

### Grants

**"Authorized clients"** (`P/oauth-page.ts:104-158`): row = client name, status "Active" / "Revoked" / "Expired" / "Denied: approved for another workspace"; text "{identity} · {permissions} · Connected: … · Last used: … · Expires: … · Workspace: Active workspace"; button **"Revoke"**. Below the list, red "Revoke all".

**Revoke dialog:** "Revoke {client}?" / "{client} stops working immediately and its tokens are refused. To use it again the client must run its connect flow and you approve it once more." / **"Revoke client"**. Notification "CodeMCP: Revoked {client}." The row then offers "Delete".

There is no edit button on a grant: to change scopes, the client connects again. Access tokens last 1 hour; the grant expires 30 days after its last renewal (`O/config.rs:56-59`). Grants survive a gateway restart if the address stays the same.

## 6. Troubleshooting states with exact text

| State | Where | Text | Recovery |
| --- | --- | --- | --- |
| **No active workspace** | Status bar | "CodeMCP: no active workspace" | "Activate here" |
| | Overview card | "No workspace is active, so MCP clients cannot use tools yet." | same |
| | Client's tool result | code `NotActive`, "no workspace is active" (`G/backend.rs:182-187`) | activate, ask again |
| | OAuth sign-in | denied at once; no consent page opens | activate, connect again |
| Workspace blocked | Client | `NotActive`, "the active workspace is blocked and needs reconciliation" | "Reconcile" |
| **Changed Quick URL (OAuth)** | Authentication | "The public URL changed" / "Clients approved for the earlier URL stop working until they connect again." | "Copy MCP URL", re-add the client, approve again |
| Changed Quick URL (Bearer) | Notification only | "CodeMCP Quick Tunnel is starting at {url}. …" No page says the address changed. | "Copy URL", update the client |
| Quick stopped | disabled Copy URL | "The Quick Tunnel is not running" | "Start" |
| **Missing scope, OAuth** | HTTP | 403 "insufficient scope", `WWW-Authenticate: Bearer error="insufficient_scope", scope="write", …` | client connects again, tick the permission |
| **Missing scope, Bearer / Quick / Access** | Client's tool result | "this credential may not use write tools" | Bearer: "Edit" the token. Quick: cannot be raised; change route |
| Refused token | HTTP | 401 "authentication required", `error="invalid_token"` | new token or new sign-in |
| No token for a route | Sign-in tab, route row | "No active token is granted this connection. Create or edit a token to grant it." | "Manage tokens" |
| OpenAI key refused | OpenAI tab | "Credentials rejected" | "Update" |
| Named without route | Named tab | "Waiting for route" | add the dashboard route |
| Named token refused | Named tab | "Token refused" | "Update" |
| UDP blocked | Named / Quick tab | "Reconnecting…" (Quick card: "Starting…") | allow outbound UDP 7844 |
| Wrong hostname | HTTP | 403 "forbidden host" | make hostnames identical |
| Workspace changed, OAuth | Client | "this connection was approved for another workspace; approve moving it to this workspace in VS Code, then retry" | Approve the page in VS Code |

How ChatGPT or Claude words these errors in chat: UNVERIFIED. Show CodeMCP's side.

**Best one to film: no active workspace.** One click fixes it, it needs no account, and it occurs on every route.

**Where to look:** header chip → "Activity" panel; Access → Connections; System → Diagnostics.
**How to disconnect:** OpenAI: switch off and "Save changes", or "Delete" the key. Quick: "Stop tunnel". Named: switch off. OAuth client: "Revoke". Bearer: row menu → "Revoke".

## 6a. Rechecked for the rewrite (2026-12-29, commit cf0866b7)

**VS Code's own trust dialog** (opening a folder; VS Code source `src/vs/workbench/contrib/workspace/browser/workspace.contribution.ts`, strings also
found in the installed 1.151.1):

- "Do you trust the authors of the files in this folder?"
- "{product} provides features that may automatically execute files in this folder." / "If you don't trust the authors of these files, we
  recommend to continue in restricted mode as the files may be malicious. See our docs to learn more." / the folder path
- Checkbox "Trust the authors of all files in the parent folder '{name}'"
- "Yes, I trust the authors" ("Trust folder and enable all features"), "No, I don't trust the authors" ("Open folder in restricted mode")
- "Trust Folder & Continue" belongs to a different dialog, shown when a feature asks for trust later.

**One active workspace per machine.** The gateway runs on the host of the workspace. Windows on one host share it; a local window, a WSL
window and each SSH host have their own (`README.md:36,114`, `docs/concepts/architecture.md:93-94`). Remote - WSL is tested; SSH and Dev Containers are not
(`docs/development/compatibility.md:20-22`).

**Claude's grant and the practice folder.**

| Step | Effect on Claude's grant |
| --- | --- |
| Practice folder opened in the same window | The gateway ends with the window's reload; a temporary address and its grants are lost |
| Practice folder opened in a second window and activated there | The grant stays bound to `task-board` and rests |
| Claude calls a tool meanwhile | `WorkspaceChanged`; VS Code asks "{name} asks to continue in this workspace". Deny leaves the grant where it was, Approve moves it |
| "Activate here" again in `task-board` | The grant works again, unchanged (`crates/gateway/tests/ingress/oauth_http.rs:1588-1627`) |

**A Named Tunnel in OAuth mode takes over from the temporary address.** Setting it up moves OAuth at once, stops the temporary tunnel and revokes its
grants, without a question from the gateway (`G/hub.rs:833-840`, `G/oauth_manager.rs:98-104,760-769,1063-1083`). Each client must be added at the new address.

**Who loses access.**

| Action | Stops | Keeps |
| --- | --- | --- |
| Revoke an OAuth client | that client, at once | all others, and the address |
| Turn OAuth off | every OAuth client, and the temporary address | OpenAI, Local and Bearer callers. Grants are kept (`G/auth.rs:448-451`), but those of a temporary address are useless because the next one is new |
| "Stop tunnel" on Cloudflare Quick | everyone on that Bearer address | the tokens themselves; the OAuth address |
| Switch the Named Tunnel off | everyone on that hostname | grants; OAuth waits for the hostname (`docs/connections/oauth.md:148-151`) |
| Switch the OpenAI tunnel off | ChatGPT through it | everything else |
| Revoke a Bearer token | that token, everywhere it was allowed | other tokens |

The row "OAuth Quick session" has only a Copy button (`P/connections-page.ts:107-116`); it is closed under Authentication.

## 7. Do not say

- "The Quick Tunnel can edit files." Bearer Quick is `read` only in every permission mode.
- "All Quick Tunnels are read-only." The OAuth Quick session is not.
- "Turning on Quick gives you OAuth", or "OAuth uses the Quick address you started". They are two sessions with two addresses.
- "Install `cloudflared`", or "open a port".
- "Copy the OpenAI tunnel URL." There is none.
- "Choose scopes for the OpenAI tunnel", or "approve ChatGPT on the OAuth page" on that route. Neither exists there.
- "The OpenAI API key is your ChatGPT subscription", or "your CodeMCP token".
- "The Cloudflare token logs the client in." It only connects CodeMCP to Cloudflare.
- "Cloudflare Access works with ChatGPT or Claude OAuth."
- "Ready / Connected means the client works." Only a successful read proves it.
- "The discovery check proves sign-in works."
- "Write tools disappear on a read-only route." In Code mode `search` and `execute` stay listed; the call is refused.
- "Control is just one more permission." On the consent page it grants every offered permission.
- "Approving in VS Code can add a missing scope." It cannot.
- "You can view the token again later", or "edit a grant's scopes".
- "Switching windows switches the workspace." Only "Activate here" does.
- "The Quick address or local port survives a restart."
- "Tested live with ChatGPT / Claude" unless this production records that run.

## 8. Mismatches found (source wins)

1. Named enable dialog describes Access only, also in OAuth mode (section 3D). Product copy issue.
2. Authentication → "Connection settings" says "Choosing OAuth does not publish a tunnel: route your own tunnel or proxy…", yet CodeMCP publishes OAuth itself unless you set your own URL. Keep that screen out of the film.
3. `docs/guides/editor-ui.md` says a permission the client did not request cannot be given. Source and `oauth.md` allow it ("Additional").
4. `quick-start.md` says "Activate Here" for the sidebar button; the button reads "Activate here". It also says Overview shows the gateway as `Ready`; that word is in the header chip.
5. `local-http.md` names the button "New token"; the UI says "Create token".
6. `editor-ui.md` puts "Revoke all" above a table; the source draws it below the list.
