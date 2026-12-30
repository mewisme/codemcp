# Provider eligibility, costs and setup labels

> Superseded on 2026-12-30 (commit 418d3ea8): a Quick Tunnel is no longer read-only. A Bearer token there gets the permissions it was granted, as on Named; the permission mode and approvals still apply, and the OAuth Quick session also accepts managed tokens allowed on Quick. Statements below that say otherwise describe the earlier product.

All pages were read on **2026-12-29** (that is the access date of every source below). CodeMCP 0.6.0.
Evidence is documentation only. No provider account was used, so **no hosted client connection was tested here**.
Quotes are verbatim. "UNVERIFIED" means no official source proves it.

## 1. Answer: is there a free, write-capable route?

**Yes, on paper: Claude Free + one custom connector + CodeMCP OAuth over the OAuth Quick Tunnel.** Every link is documented. The
whole chain has not been run live: `docs/connections/oauth.md:184-187` lists "the real ChatGPT or Claude connectors" as **Not verified**.

| Link in the chain | Cost | Evidence |
| --- | --- | --- |
| Claude Free accepts a custom remote MCP connector | $0 | "available on Claude, Cowork, and Claude Desktop for users on Free, Pro, Max, Ultra, Team, and Enterprise plans. Free users are limited to one custom connector." [C1] |
| Custom connectors can write | included | "Creating, modifying, or deleting data in connected applications." [C1]. No Free-only write restriction appears in [C1], [C2] or [C3]. |
| Claude's OAuth methods match CodeMCP's | included | Claude: CIMD and DCR "Supported by default" [C4]. CodeMCP: CIMD or DCR (`docs/connections/oauth.md:57`). |
| Public HTTPS address | $0, no account, no domain | "You do not need a Cloudflare account or domain." [F1] |
| The OAuth Quick session is not limited to read | included | Separate from the read-only bearer Quick Tunnel (`docs/connections/oauth.md:141-146`). All five scopes are offered by default (`oauth.md:47-50`). Code: `crates/gateway/src/cloudflare.rs:638-662`. |

Limits to state with it:

1. **Claude usage.** Free is "Limited usage every 5 hours and every week" [C5]; no message count is published there. "Tools and connectors are token-intensive" [C6]. The pricing table shows Sonnet for Free, Opus and Fable not [C5].
2. **One connector.** An existing custom connector must be removed first.
3. **The address is temporary.** "The hostname changes each time you create a Quick Tunnel." and "Quick Tunnels have no uptime guarantee." [F1]. A new address replaces CodeMCP's grants (`oauth.md:141-146`). Claude cannot edit a connector: "you'll need to remove it first, then re-add it" [C1]. So a new address means remove, add and approve again.
4. **Development use.** "Quick Tunnels are for testing and development." [F1]
5. **VS Code must stay open** with the workspace active; consent and approvals happen there.
6. **Privacy.** Requests and results pass through Cloudflare and Anthropic. Claude calls "from Anthropic's cloud infrastructure, rather than from your local device" [C1], also in Claude Desktop.

Safe line for the film: "Claude's free plan currently allows one custom connector. Usage limits apply." Call it free end to end only after a live run.

**ChatGPT Free on the web is not a documented route.** See section 3.

**Second $0 candidate, different product:** the ChatGPT *desktop app* can add a local Streamable HTTP MCP server with a bearer token [O7], so it needs no tunnel. The Free plan lists "GPT-6 Luna at Standard speed in the desktop app, subject to rollout" [O8]. Two cautions: the MCP page names no plan, and the MCP row in the [O8] feature matrix has no Free or Go column, so MCP on Free is UNVERIFIED. That surface also runs on a Codex host, which is itself a coding agent. Do not present it as "your free web chat".

## 2. Compatibility table

"Write" means the provider permits write tools. CodeMCP scopes, permission mode and approvals still apply.

| Client and plan | Custom MCP server | Write | Who can add it | Surface | CodeMCP routes that fit | Source |
| --- | --- | --- | --- | --- | --- | --- |
| ChatGPT Free | Not listed; Developer mode "No" | No documented route | n/a | n/a | none on web | [O1], [O3] |
| ChatGPT Go | Not listed; Developer mode "No" | No documented route | n/a | n/a | none on web | [O1], [O3] |
| ChatGPT Plus | **Conflict**: Developer mode (beta) "Yes" on pricing, absent from Help Center | Guide says "both read and write tools", without naming plans | the account holder, if the option is shown | web | OpenAI tunnel, OAuth Named, OAuth Quick | [O3] against [O1]; [O2] |
| ChatGPT Pro | Same conflict as Plus | Same as Plus | same as Plus | web | same as Plus | [O3] against [O1]; [O2] |
| ChatGPT Business | Yes | Yes, "full MCP support" | "Only admins and owners" | web | OpenAI tunnel, OAuth Named, OAuth Quick | [O1], [O4] |
| ChatGPT Enterprise / Edu | Yes | Yes, "full MCP support" | admins and owners, plus members granted by RBAC | web | same as Business, subject to policy | [O1], [O4] (pricing names Enterprise, not Edu) |
| ChatGPT mobile, any plan | "No - web only." (connecting a server) | Using one already connected: UNVERIFIED | n/a | n/a | none to set up | [O1] |
| ChatGPT desktop app | Local servers: **Settings > MCP servers > Add server** | Depends on server; plan eligibility not stated | the user | desktop (Codex host) | Local HTTP with Bearer | [O7], [O8] |
| Claude Free | Yes, **one** | Yes | the user | web, Desktop, Cowork; use on mobile | OAuth Quick, OAuth Named; Bearer Quick (read-only); Bearer on Named in OAuth mode | [C1], [C2], [C3] |
| Claude Pro / Max / Ultra | Yes; no connector count stated | Yes | the user | same | same | [C1], [C2], [C3] |
| Claude Team | Yes | Yes, unless an Owner restricts actions | "only Owners and Primary Owners"; each member then connects | same | same; a shared Bearer token is shared by everyone, so prefer OAuth | [C1], [C7] |
| Claude Enterprise | Yes | Yes, unless restricted | Owners, Primary Owners, or a custom role with Manage access to Libraries | same | same | [C1], [C7] |

The OpenAI tunnel serves OpenAI products only. Claude cannot use it. Anthropic's own MCP tunnels are for Enterprise plans [C1].

Transport facts for CodeMCP:

| Route | Credentials | Address lifetime | Operations | Money |
| --- | --- | --- | --- | --- |
| OpenAI Secure MCP Tunnel | tunnel ID + runtime API key | until the tunnel is deleted; no public URL | exposed categories | no price published, see 3.4 |
| Cloudflare Quick, bearer | per-run or managed Bearer token | one run | **read only** (`docs/connections/cloudflare.md:88-90`) | $0 [F1] |
| Cloudflare Quick, OAuth session | OAuth consent in VS Code | one run | granted scopes | $0 [F1] |
| Cloudflare Named, OAuth mode | Cloudflare account, domain, connector token; client uses OAuth or a managed Bearer token | stable | granted scopes | tunnel included on Free plan [F4]; you pay for a domain if you have none |
| Local HTTP | system or managed Bearer token | local | token scopes | $0; not reachable by claude.ai or ChatGPT web |

## 3. ChatGPT

### 3.1 Plans: OpenAI's own pages conflict

- Help Center [O1]: "Custom MCP server connections and full MCP support are available for ChatGPT Business and Enterprise/Edu customers on ChatGPT web." Plus and Pro are not mentioned.
- Personal pricing page [O3], row **Developer mode (beta)**: Free No, Go No, Plus Yes, Pro Yes (read from the page's accessible Yes/No labels).
- Business pricing page [O4]: "Plan: Business, Feature: Developer mode (beta), Yes"; the same for Enterprise.
- Developer guide [O2]: "ChatGPT supports both read and write tools from your server." It names no plan: "Workspace permissions and security restrictions, including Lockdown, apply".
- Free and Go do get "Discover & use Plugins" [O3]. That is the ready-made directory, not custom servers.

Wording that fits all pages: "On ChatGPT, OpenAI documents custom MCP servers for Business, Enterprise and Edu on the web. On Plus or Pro, check whether **Add custom MCP server** appears in your account." Do not advise buying Plus or Pro for this.

### 3.2 Navigation (current)

From [O1], [O2] and [O5]:

1. Open **Plugins** (`chatgpt.com/plugins`).
2. Select the plus button, then **Add custom MCP server**.
3. Enter a name and, optionally, a description.
4. Under **Connection**, enter the **Server URL** including `/mcp`, or select **Tunnel** and choose a tunnel or enter its `tunnel_id`.
5. Configure authentication.
6. Review the risk warning and select **I understand and want to continue**.
7. Select **Create as a plugin**, then review the discovered tools.
8. Install the resulting plugin, start a **new** conversation, type `@` and select it.

"You don't need to turn on Developer Mode first." [O1]. The older **Settings → Security and login → Developer mode** text still surfaced in a search excerpt of an Apps SDK testing page; that URL now redirects to [O5], which has no such step. Legacy workspace path: **Workspace settings > Apps > Create** [O1].

"App selection applies to the message where you use it, not the entire conversation." and "@mention the app again when a follow-up needs new data or another app action." [O1]. Show `@CodeMCP` again in the edit request.

### 3.3 Authentication and confirmation

- "Authentication options include **OAuth**, **No authentication**, and **OAuth or no authentication**." [O2]. **No bearer or API-key field is documented** for ChatGPT web, so CodeMCP's bearer Quick Tunnel does not fit it.
- OAuth: static credentials, CIMD or DCR [O2].
- Which authentication option to pick with CodeMCP over **Tunnel** is not stated in OpenAI's or this repo's docs. UNVERIFIED.
- "Write actions by default require confirmation." and "Tools without this hint are treated as write actions." (`readOnlyHint`) [O2]. CodeMCP sends the hint (`crates/mcp/src/server.rs:367`).
- Card controls vary: **Deny** or **Decline**, **Allow** or **Allow once**, **Allow low-risk actions**, **Always allow** [O6].
- This is a provider prompt. It is separate from the CodeMCP approval in VS Code.

### 3.4 Secure MCP Tunnel

Source [O9] unless marked.

- Needs: "A `tunnel_id` from Platform tunnel settings", "A runtime API key", and a client process. CodeMCP has a native client, so the viewer does **not** install `tunnel-client` (`docs/connections/openai-tunnel.md:5-7`).
- Permissions: create or edit = Tunnels **Read** + **Manage**. Run the client or select the tunnel = Tunnels **Read** + **Use**.
- Key: "create a **Restricted** key and select Tunnels **Read** + **Use**. Do not use **All** or an admin key" [O10].
- Association: "Include the ChatGPT workspace that should list the tunnel when creating apps." For personal accounts, "use the personal Platform organization that belongs to that account."
- Timing: wait 25-30 seconds after creation [O10]; allow up to 15 minutes for a new role to propagate.
- Direction: "outbound-only connection". There is no HTTPS URL to paste into ChatGPT.
- Limits: 600 requests per minute; 10 MiB per message; **120-second request deadline**, queue time included. A local approval has to be answered inside that window.
- **Cost: UNVERIFIED.** Neither the guide nor the API pricing page [O11] lists a tunnel price. That is absence of a price, not a statement that it is free. Whether a Platform organization needs a payment method was not established.
- ChatGPT and API billing are separate: "A ChatGPT Business subscription does not include API usage" [O12].
- ChatGPT eligibility still applies: tunnel permissions and custom MCP access "are separate".

Business price, if shown: Standard seat "$25 per user per month", or $20 billed annually; one paid seat is enough to start [O12]. Better left out of the film.

## 4. Claude

### 4.1 Add the connector (Free, Pro, Max, Ultra)

From [C1] and [C2]:

1. Open **Connectors** (`claude.ai/customize/connectors`). In the desktop app: **Customize** in the sidebar, then **Connectors**; some builds show **Plugins** instead [C3].
2. Select **Add**, then **Add custom connector**.
3. Enter the remote MCP server URL including `/mcp`, then **Continue**.
4. Check **Name**. Under **Sign-in method**, keep the option marked **Detected**: **OAuth**, **API key** or **No sign-in**.
5. For OAuth, keep the detected client: **Claude's OAuth client (CIMD)** or **Automatic registration (DCR)**. No client ID or secret is needed with CodeMCP.
6. Click **Add**. If **Connect** appears, click it and complete the sign-in. For CodeMCP, that opens the waiting page while you approve in VS Code.

Team and Enterprise: **Organization settings > Connectors > Add > Custom > Web**, then each member clicks **Connect** [C1].

The dialog "has more than one form, and the forms name some of these settings differently" [C2]. Label any reconstruction as such.

### 4.2 Bearer token: Claude does have a field

- "Request headers are available on Free, Pro, Max, Ultra, Team, and Enterprise plans." [C2]
- Newer dialog: **API key**, paste the key, **Send as: Authorization: Bearer**, which adds the prefix.
- Other dialog: **Request headers**, header `authorization`, value `Bearer <token>` including the prefix.
- On an OAuth connection `Authorization` cannot also be set as a request header [C2].

So the film can show Bearer in a hosted client: Claude + bearer Quick Tunnel, **read-only**. On Free that uses the only connector slot, so demonstrate either Bearer or OAuth on one Free account, not both at once.

### 4.3 Use it in a chat

- Click **+** in the message box, find it under **Connectors** (or **Plugins**), and turn on the toggle [C2], [C3].
- Approval: "Select **Allow once** to continue, or **Always allow** to skip the prompt for that tool from now on." [C3]
- Permissions are on the connector's page under **Tool permissions**: **Always allow**, **Needs approval**, **Always ask**, **Blocked** [C3].
- With Research, Claude can use connector tools "automatically without further approval" [C1]. Keep Research off in the demo. CodeMCP's own checks still apply.

### 4.4 Technical limits

- Public internet and port 443 only [C1]. `127.0.0.1` cannot work in a custom connector.
- "240 seconds per tool call"; results up to about 150,000 characters [C8].
- Discovery, registration and token endpoints must answer within 10 seconds; refresh within 30 seconds [C4].
- Mobile: remote connectors work there [C3]. Adding connectors on mobile is in beta, and "Claude Desktop and web remain the primary path for custom connectors." [C7]

## 5. Cloudflare

### 5.1 Quick Tunnel

- No account or domain [F1].
- "Each Quick Tunnel supports up to 200 in-flight requests. Additional requests return a `429` response." [F1]
- "Quick Tunnels do not support Server-Sent Events (SSE)." [F1]. CodeMCP's `/mcp` takes POST and refuses GET with 405 (`crates/gateway/src/oauth_origin.rs:396-404`), and no `text/event-stream` response was found in the gateway or MCP crates. MCP lets a server answer with a single JSON object [M1]. The limit should therefore not block CodeMCP; this is an inference, not a live result.
- Do not suggest `--allowed-mail`: "It does not support non-interactive clients." [F1]
- Terms: account-less tunnels "have no uptime guarantee, are subject to the Cloudflare Online Services Terms of Use", and Cloudflare may investigate use for violations [F2].

### 5.2 Named Tunnel

- Requires a Cloudflare account and "A domain on Cloudflare (required to publish applications)" [F3].
- Cost: Tunnel is "Available on all plans" [F5]. The Zero Trust plan table lists "App connector (tunnels)" as **Included** on the Free Plan [F4]. The domain is a separate cost if the viewer does not own one.
- Current labels [F3]: **Networking > Tunnels > Create Tunnel**, enter a name, **Create Tunnel**, **Setup Environment**, **Install and Run**. Then open the tunnel: **Routes > Add route > Published application**, set **Hostname** and **Service URL**, **Add route**.
- CodeMCP needs only the token from the install command. Do not install or run `cloudflared` (`docs/connections/chatgpt-setup.md:72-73`).
- Cloudflare's proxy read timeout is 125 seconds for published applications; only Enterprise zones can change it [F6]. Answer approvals promptly on camera.

## 6. Conflicts and gaps

| Topic | Conflict | Use in the film |
| --- | --- | --- |
| Plus and Pro | Pricing [O3] says Developer mode Yes; Help Center [O1] names only Business and Enterprise/Edu | "Check your account" |
| Developer mode toggle | Older text requires it; [O1] says it is not needed | do not show a toggle |
| Claude Free write access | none found | say "one custom connector" |
| Claude approval label | "Allow always" [C1]; "Always allow" [C3] | **Always allow** |
| Claude permission label | [C3] lists **Needs approval** and **Always ask**; [C7] says "Always ask (previously Needs approval)" | avoid a close-up |
| Claude add dialog | [C1] and [C2] have **Add custom connector**; [C7] has **Custom > Web** | use [C1]/[C2] for individual plans |

Against this repo's connection pages:

| Page | Finding |
| --- | --- |
| `chatgpt-setup.md:38,155` | Navigation matches. It only says availability depends on the account; it names neither the eligible plans nor that setup is web only. |
| `chatgpt-setup.md:31` | Links `chatgpt.com/#settings/Connectors`; the current guides use `chatgpt.com/plugins`. |
| `chatgpt-setup.md:69-70,98-107` | Older Cloudflare labels ("Zero Trust", "Public Hostnames", separate Subdomain/Domain/Path). Current labels are in 5.2. |
| `cloudflare.md:91` | Lists no uptime, no SSE and a changing hostname. Omits the 200 in-flight limit and "for testing and development". |
| `cloudflare.md:18` | Bearer Quick is read-only. Consistent with this report; the OAuth Quick session is a different tunnel. |
| `openai-tunnel.md:48-51` | States that no run against the real OpenAI service was performed. |
| `oauth.md:169-171` | Calls a Quick address "a poor issuer". The free route works for a session, not as a lasting setup. |
| `overview.md`, `oauth.md` | Do not mention that Claude accepts a fixed Bearer header. |

## 7. Recommended framing

1. **Main route, lowest cost:** Claude web + OAuth Quick Tunnel. One documented path from read to edit to test, with no domain or paid plan required by the documentation.
2. **ChatGPT alternative:** Secure MCP Tunnel on a Business, Enterprise or Edu workspace, with the Plus/Pro caveat on screen.
3. **Lasting address:** Named Tunnel in OAuth mode, for either client.
4. **Bearer demonstration:** Claude **API key > Authorization: Bearer** with the read-only Quick Tunnel, or a local client over Local HTTP.

Before filming a claim of success, run route 1 once with a real Claude Free account: add, consent, read, one approved write, one test command. Until then, label it a reconstruction.

## 8. Do not say

- "Works with any free AI chat" or "free vibe coding".
- "ChatGPT Free can connect to CodeMCP", or the same for Go.
- "ChatGPT Plus and Pro support this" as settled fact, or "you need Business" as settled fact.
- "Turn on Developer mode first."
- "Set it up on your phone" for ChatGPT.
- "Unlimited", or any message count for Claude Free.
- "OpenAI's tunnel is free." Say nothing about its price.
- "Your ChatGPT subscription includes the API key" or "includes API credits".
- "Paste the tunnel URL into ChatGPT" for the OpenAI tunnel; it takes a tunnel ID.
- "Claude can use the OpenAI tunnel."
- "Claude Desktop connects to localhost" for a custom connector.
- "Quick Tunnel is read-only" without the word *bearer*; the OAuth Quick session is separate.
- "Your Quick address stays the same" or "just edit the URL in Claude".
- "A Named Tunnel is completely free" without mentioning the domain.
- "Install cloudflared" or "install tunnel-client"; CodeMCP embeds both connections.
- "ChatGPT has a Bearer token field." None is documented for the web client.
- "Approving in Claude or ChatGPT is enough"; CodeMCP decides separately.
- "Tested with Claude Free" or "tested with ChatGPT" until it has been.

## 9. Rechecked for the rewrite (2026-12-29)

- **Claude's path on the web:** `claude.ai/customize/connectors` → **Add** → **Add custom connector** [C1], [C2]. **Customize → Connectors** in the
  sidebar is documented for the desktop app only [C3].
- **After a revoke** the connector's page shows **Connect**, or its row **Reconnect** [C3]. Only a new address needs remove and add [C1].
- **ChatGPT, authentication over a tunnel:** the tunnel guide says "Configure authentication" and names no choice for a server without sign-in
  [O9]. CodeMCP's tunnel asks a caller for no credential (`crates/gateway/src/tunnel.rs:24-45`) and its page says "OAuth is not needed". The
  matching choice is therefore **No authentication** [O2]. This is an inference; it was never run live.
- **OpenAI authorises on its side:** the runtime key needs Tunnels Read + Use, the person who adds the tunnel needs the same role, and the tunnel must be
  associated with the ChatGPT workspace [O9]. CodeMCP sees one caller, `openai-tunnel`, for everybody who comes through it.
- **Cloudflare's labels** in 5.2 are current; the page was last modified on 2026-12-03 [F3].
- **VS Code Marketplace:** `mewisme.codemcp` is public, not a preview, version 0.6.0 for win32-x64, linux-x64, linux-arm64, darwin-arm64 and
  darwin-x64: https://marketplace.visualstudio.com/items?itemName=mewisme.codemcp

### 9.1 Other MCP clients and local LLM apps (added 2026-12-29)

Read as official documentation, partly through search excerpts. None of these clients was run against CodeMCP.

| Client | Where | Fields | Authentication | Source |
| --- | --- | --- | --- | --- |
| Mistral (Vibe, formerly Le Chat) | Connectors → + Add Connector → Custom MCP Connector → Connect | Connector name, Server URL, Description (optional) | detected from the URL: none, Bearer/Basic header, OAuth 2.1 with DCR | [X1] |
| Perplexity | Add custom → Add MCP connector → Remote | Name, MCP server URL (`https://`), Description (optional) | Advanced: OAuth, API Key, None | [X2] |
| Grok | grok.com/connectors → New Connector → Custom | MCP server URL | "complete any required authentication" | [X3] |
| LM Studio (local) | Program → Install → Edit mcp.json | JSON: `url`, `headers` | `"Authorization": "Bearer <token>"` in `headers` | [X4] |
| Open WebUI (local or hosted) | Settings → Integrations → Connectors → + → MCP | URL, Auth, Connection ID | None, Bearer (**Key**), OAuth 2.1 and others | [X5] |
| Jan (local) | Settings → MCP Servers | Transport HTTP, URL | an Auth line per remote server | [X6] |

- **Common to hosted clients:** a name (Grok's page mentions only the URL), the MCP URL and the sign-in. CodeMCP fits with OAuth over the OAuth Quick session or a Named
  Tunnel in OAuth mode. The Bearer Quick Tunnel is read only.
- **ChatGPT with a Server URL** and **OAuth** fits the same two addresses: ChatGPT supports CIMD and DCR [O2], CodeMCP accepts both
  (`docs/connections/oauth.md:57`). ChatGPT's plan limits still apply (section 3). The OpenAI tunnel is its additional option.
- **A local app may use Local MCP with a Bearer token**, as a key field or as a JSON header. A JSON header value includes the word `Bearer`; a key field takes the
  token alone. The port is random and changes when Local MCP is turned on again or the gateway restarts; a managed token stays valid
  (`docs/connections/local-http.md:5-12,21-32`). An app in a container or on another machine does not reach this computer at `127.0.0.1`.
- **Local LLM:** the model runs on the viewer's computer, so no AI provider's plan is needed for it. Such apps can also use cloud models, which do need
  one. Tool use depends on the model: Jan asks for a model with tool calling [X7]; LM Studio marks models with native support [X8] and warns that some
  MCP servers fill a local model's context quickly [X4].

## 10. Sources (all accessed 2026-12-29)

OpenAI

- [O1] Connecting custom MCP servers in ChatGPT, "Updated: 12 days ago": https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt
- [O2] Add custom MCP server: https://developers.openai.com/api/docs/guides/custom-mcp-server
- [O3] ChatGPT pricing, personal plans: https://chatgpt.com/pricing
- [O4] Business pricing: https://openai.com/business/pricing/
- [O5] Connect and test your plugin: https://developers.openai.com/plugins/deploy/connect-chatgpt
- [O6] Managing app permissions in ChatGPT: https://help.openai.com/en/articles/20001495-managing-app-permissions-in-chatgpt
- [O7] Model Context Protocol, desktop app and Codex: https://learn.chatgpt.com/docs/extend/mcp
- [O8] ChatGPT and Codex plan pricing: https://learn.chatgpt.com/docs/pricing.md
- [O9] Secure MCP Tunnel: https://developers.openai.com/api/docs/guides/secure-mcp-tunnels
- [O10] tunnel-client permissions: https://github.com/openai/tunnel-client/blob/master/docs/permissions.md
- [O11] API pricing: https://developers.openai.com/api/docs/pricing.md
- [O12] ChatGPT Business overview: https://help.openai.com/en/articles/8792828-chatgpt-business-overview

Anthropic

- [C1] Get started with custom connectors using remote MCP: https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp
- [C2] Add a connector that isn't in the directory: https://claude.com/docs/connectors/custom/add-unlisted
- [C3] Get started with connectors: https://claude.com/docs/connectors/getting-started
- [C4] Authentication for connectors: https://claude.com/docs/connectors/building/authentication
- [C5] Plans and pricing: https://claude.com/pricing
- [C6] How do usage and length limits work: https://support.claude.com/en/articles/11647753-how-do-usage-and-length-limits-work
- [C7] Use connectors to extend Claude's capabilities: https://support.claude.com/en/articles/11176164-use-connectors-to-extend-claude-s-capabilities
- [C8] Build an MCP server for Claude: https://claude.com/docs/connectors/building

Cloudflare and MCP

- [F1] Quick Tunnels, modified 2026-12-21: https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/
- [F2] cloudflared Quick Tunnel notice: https://github.com/cloudflare/cloudflared/blob/master/cmd/cloudflared/tunnel/quick_tunnel.go
- [F3] Create a tunnel: https://developers.cloudflare.com/tunnel/get-started/
- [F4] Zero Trust plans: https://www.cloudflare.com/plans/zero-trust-services/
- [F5] Cloudflare Tunnel overview: https://developers.cloudflare.com/tunnel/
- [F6] Connection limits: https://developers.cloudflare.com/fundamentals/reference/connection-limits/
- [M1] MCP Streamable HTTP, 2026-07-28: https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http

Other clients

- [X1] https://docs.mistral.ai/le-chat/knowledge-integrations/connectors/mcp-connectors
- [X2] https://www.perplexity.ai/help-center/en/articles/13915507-adding-custom-remote-connectors
- [X3] https://docs.grok.com/grok/connectors
- [X4] https://lmstudio.ai/docs/app/mcp
- [X5] https://docs.openwebui.com/features/tools/mcp
- [X6] https://www.jan.ai/docs/desktop/integrations/mcp-servers
- [X7] https://www.jan.ai/docs/desktop/mcp
- [X8] https://lmstudio.ai/docs/developer/openai-compat/tools

## Owner observation, 2026-12-29

The owner reports that **every ChatGPT plan can add a custom MCP server** in his experience. OpenAI's Help Center, read the same day, still
names Business, Enterprise and Edu for full MCP support. The film follows the owner: it shows where the entry is (Plugins → + → Add custom
MCP server) and states no plan limit for ChatGPT. Before publishing, note that write actions may still differ by plan.

