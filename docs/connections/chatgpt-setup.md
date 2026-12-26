# Connect CodeMCP to ChatGPT: complete setup

**Language:** English · [Tiếng Việt](../vi/connections/chatgpt-setup.md).

This guide walks through two independent ways to use CodeMCP from ChatGPT. **Option A** uses an OpenAI Secure MCP Tunnel (outbound, OpenAI-managed). **Option B** uses a Cloudflare Named Tunnel with CodeMCP OAuth (a stable HTTPS MCP endpoint). You do **not** need both. Do not paste an OpenAI tunnel ID into a Cloudflare form or use a Cloudflare connector token as a ChatGPT API key.

> Examples use `mcp.example.com` and `example.com` as placeholders. Replace them with a hostname in a domain you control. Labels in ChatGPT or Cloudflare may change; use the matching setting if the label differs.

## 0. Prepare CodeMCP

1. Install CodeMCP in **Microsoft VS Code**, open the project folder, and trust the workspace.
2. Open the CodeMCP sidebar and select **Activate Here**. Only one workspace is active at a time.
3. Open **Control Center** and confirm the gateway is **Ready** and permissions are **Ask for Approval** (or a stricter mode).
4. Keep VS Code running for remote calls and OAuth consent. An active tunnel does not automatically activate a workspace.
5. Start with the `read` scope. Only enable `write`, `execute`, `network`, or `control` if required.

## 1. Option A — OpenAI Secure MCP Tunnel

This is a separate transport from the public HTTPS URL used for custom MCP servers. CodeMCP connects **outbound** using its native Rust client; no inbound port or Cloudflare tunnel is needed.

### 1.1 Create the tunnel on OpenAI

### Official OpenAI links

| Purpose | Direct link |
| --- | --- |
| **Manage tunnels** | [Platform — Tunnels](https://platform.openai.com/settings/organization/tunnels) |
| **Create runtime API key** | [Platform — API keys](https://platform.openai.com/settings/organization/api-keys) |
| **Tunnel permissions** | [Organization roles](https://platform.openai.com/settings/organization/people/roles) |
| **Admin keys (management only)** | [Admin keys](https://platform.openai.com/settings/organization/admin-keys) |
| **ChatGPT connector setup** | [ChatGPT Plugins](https://chatgpt.com/#settings/Connectors) |
| **Official guide** | [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels) |

1. Open [Platform Tunnels](https://platform.openai.com/settings/organization/tunnels), create or select a tunnel, and copy its **Tunnel ID** (`tunnel_id`). This is **not** a URL.
2. Associate the tunnel with the **ChatGPT workspace** that should see it. Association with only a Platform organization does not automatically expose it to another ChatGPT workspace.
3. Open [API keys](https://platform.openai.com/settings/organization/api-keys) and create a **Restricted runtime API key** with **Tunnels Read + Use**. Do not use an admin API key for the CodeMCP runtime.
4. If tunnel creation/editing is denied, request **Tunnels Read + Manage** from your Platform organization owner or RBAC administrator. Access to add custom MCP servers in ChatGPT is managed separately.
5. After connecting CodeMCP, go to ChatGPT **Plugins → + → Add custom MCP server**, choose **Connection: Tunnel**, select the tunnel or enter `tunnel_id`, review the risk warning, and create the plugin.

CodeMCP does not create an OpenAI tunnel or API key for you. Availability depends on your account and workspace permissions.

### 1.2 Fill in CodeMCP → Control Center → Connections → OpenAI

| CodeMCP field | Enter | Notes |
| --- | --- | --- |
| **Connect the OpenAI Secure MCP Tunnel** | On, after credentials are entered | `codemcp.openai.enabled`; off by default. |
| **Tunnel ID** | The exact tunnel ID from OpenAI | `codemcp.openai.tunnelId`; 1–128 letters, digits, `_`, or `-`. **Not** a hostname or URL. |
| **API key** | The authorized OpenAI API key | SecretStorage only; leave blank on later edits to keep the existing key. |

Save, enable, then select **Test connection**. A successful result reports **connected**. If credentials are rejected, verify that the API key belongs to the correct account/project and is authorized for the tunnel. Use **Reconnect** after updating credentials. A connected tunnel with no active workspace still returns `NotActive` on calls.

**Important:** This is not the same as adding a custom MCP server by URL in ChatGPT. The OpenAI tunnel transport has its own OpenAI-side association workflow. Do not invent a `https://...` MCP URL from the tunnel ID.

## 2. Option B — Cloudflare Named Tunnel + OAuth (recommended for a stable ChatGPT MCP URL)

End-to-end example:

| Component | Example | Purpose |
| --- | --- | --- |
| Domain in Cloudflare | `example.com` | Domain managed in Cloudflare DNS. |
| Public hostname | `mcp.example.com` | The Named Tunnel's public route. |
| OAuth issuer / public HTTPS address | `https://mcp.example.com` | Exact HTTPS origin, **no `/mcp`**. |
| MCP server URL | `https://mcp.example.com/mcp` | Paste this into ChatGPT. |
| Dashboard Service URL | Copy from CodeMCP's **Service URL for the Cloudflare Dashboard route** | A compatibility hint only; not a real origin listener. |

### 2.1 Create a remotely managed Cloudflare tunnel

1. Sign in to the [Cloudflare dashboard](https://dash.cloudflare.com/) and select the account and domain.
2. Open **Zero Trust / Networking / Tunnels** (Cloudflare may rename this to **Networks → Connectors → Cloudflare Tunnels**).
3. Select **Create tunnel**, choose **Cloudflared** as the connector type if prompted, and choose a memorable name such as `codemcp-vscode`.
4. Choose a **remotely managed** tunnel, not a locally managed configuration-file tunnel.
5. On the connector installation page, copy the **tunnel run token** (the long token in the `cloudflared service install ...` command). Paste **only the token** into CodeMCP, not the command.
6. You do **not** need to install or run `cloudflared`: CodeMCP includes its own Rust QUIC connector. Keep the token private.

The Cloudflare tunnel **UUID**, **tunnel name**, **run token**, **public hostname**, and **MCP URL** are five different values. CodeMCP's Named Tunnel token requires the run token, not the UUID.

### 2.2 Configure CodeMCP → Control Center → Connections → Cloudflare Named

| Field | Value for this example | Explanation |
| --- | --- | --- |
| **Set token** (its own dialog) | Paste Cloudflare run token | Stored as a secret; use **Update** to replace it or **Delete** to remove it. |
| **Public hostname** | `mcp.example.com` | Hostname **only**: no `https://`, slash, port, or `/mcp`. |
| **Who may call** | **OAuth** | Required for ChatGPT's OAuth flow. Do **not** choose Cloudflare Access for this route. |
| **Access team domain** | Not applicable | Only used when **Who may call = Cloudflare Access**. |
| **Access audience (AUD)** | Not applicable | Only used in Access mode. |
| **Allowed callers** | Not applicable | Access-mode email/service-token allow-list. |
| **Tool categories exposed** | Not applicable in OAuth mode | OAuth's own scopes govern permissions. |
| **Allowed browser origins** | Leave empty | Only needed for separately allowed browser origins. |
| **Connect the Cloudflare Named Tunnel** | On | Switch it on after saving the fields, and confirm public exposure. |

**Edit** on that tab opens the Named Tunnel form editor for the hostname and access fields; the token and the on/off switch stay
on the Connections page.

The tunnel may show **Waiting for remote configuration** until its public hostname route is configured in Cloudflare. **Ready** means the connector registered and received routes, **not** that ChatGPT successfully connected.

### 2.3 Create the public hostname route in Cloudflare

In the tunnel's **Public Hostnames / Published Application Routes** page, add a route:

| Cloudflare field | Enter |
| --- | --- |
| **Subdomain** | `mcp` |
| **Domain** | `example.com` |
| **Path** | Leave blank (the entire host must reach CodeMCP) |
| **Service Type** | `HTTP` |
| **Service URL / URL** | Copy the exact **Service URL for the Cloudflare Dashboard route** shown in CodeMCP |
| **Additional settings** | Leave defaults unless your deployment needs a specific override |

The hostname must match **exactly** `mcp.example.com`. Do not enter `/mcp` in the Cloudflare hostname or Service URL field. CodeMCP routes the `/mcp` path internally.

**Why the Service URL looks local:** CodeMCP's embedded Cloudflare connector handles the request **in memory**. The Dashboard requires a syntactically valid HTTP service value, but CodeMCP does not connect to it. There is no local HTTP listener to open, no `cloudflared` binary to install, and the deprecated `codemcp.cloudflare.named.originPort` setting is ignored.

Do **not** put a Cloudflare Access application, Access login wall, or Access JWT requirement in front of the OAuth hostname. ChatGPT's OAuth client cannot supply the Cloudflare Access assertion required by CodeMCP's separate Access mode.

### 2.4 Enable OAuth in CodeMCP

Open **Control Center → Authentication**.

1. On the **Sign-in** tab, switch **OAuth** on and save.
2. Leave the **custom HTTPS URL** unset when you want CodeMCP to automatically use the Named Tunnel configured in OAuth mode. If you explicitly set one, use exactly `https://mcp.example.com` (not `/mcp`), and ensure it matches the Named hostname.
3. Confirm the change. If offered **Switch to the Named Tunnel**, choose it. Confirm the selected ingress is **Your Named Tunnel**, not a development Quick Tunnel.
4. In **Overview**, check **Public HTTPS address** = `https://mcp.example.com`, **MCP URL** = `https://mcp.example.com/mcp`, and state **Ready**.
5. Select **Run discovery check**. Review the individual **Passed / Failed** checks. This validates discovery metadata, but is not proof of a successful ChatGPT sign-in.
6. Select **Copy MCP URL**. Use the copied value when configuring ChatGPT.

**Do not copy** `http://127.0.0.1:...` into ChatGPT: that is a local loopback origin, not the public HTTPS address. OAuth clients discover the authorization and token endpoints from CodeMCP's published metadata; you do not manually enter those URLs in the normal ChatGPT setup.

### 2.5 OAuth URL reference

For `https://mcp.example.com`:

| URL | Use |
| --- | --- |
| `https://mcp.example.com/mcp` | ChatGPT **MCP server URL**; Streamable HTTP endpoint. |
| `https://mcp.example.com/.well-known/oauth-protected-resource` | Protected-resource metadata discovery (may advertise a resource-specific path). |
| `https://mcp.example.com/.well-known/oauth-authorization-server` | Authorization-server metadata discovery. |
| `https://mcp.example.com` | Public OAuth issuer/origin; **not** the MCP endpoint. |

The actual authorization, token, client-registration, and revocation endpoint URLs must be taken from the returned metadata rather than guessed. ChatGPT discovers them automatically. Do not manually construct a redirect/callback URL: the client supplies its redirect URI during OAuth registration.

### 2.6 OAuth scopes and approvals

| Scope | Meaning |
| --- | --- |
| `read` | Read-only workspace operations. Start here. |
| `write` | Edit or write files. |
| `execute` | Execute commands and processes. |
| `network` | Network-capable operations. |
| `control` | High-impact management/control operations. |

OAuth consent opens **directly in a VS Code webview** for the active workspace. Verify the requesting client, redirect destination, requested scopes, and workspace before approving. You may grant fewer scopes than requested. Closing or ignoring the consent denies the connection. Authorized clients and **Revoke / Revoke all** are under **Authentication → Authorized clients**. A token does not bypass CodeMCP permission modes or tool-level approvals.

## 3. Add the CodeMCP MCP server in ChatGPT

This section applies to **Option B** (a public MCP URL). Open [ChatGPT](https://chatgpt.com/), sign in, then find **Plugins → + → Add custom MCP server** (some accounts or UI versions may show **Connectors**, **Apps**, or a similar custom-server action). Account/workspace permissions and availability vary.

Fill the fields presented by your ChatGPT version:

| ChatGPT field | Example / choice | Notes |
| --- | --- | --- |
| **Name** | `CodeMCP` | Display name of the connection. |
| **Description** (if shown) | `Access my active VS Code workspace through CodeMCP` | Optional; avoid including private details. |
| **MCP server URL / Server URL** | `https://mcp.example.com/mcp` | Use **Copy MCP URL** from CodeMCP. Not the issuer, Cloudflare Dashboard Service URL, or OpenAI tunnel ID. |
| **Authentication** | **OAuth** | Use OAuth if ChatGPT offers the choice; do not enter a Cloudflare tunnel token. |
| **OAuth client ID / secret** (if requested) | Follow ChatGPT's supported registration flow | CodeMCP supports client metadata documents and dynamic client registration; do not invent a static secret. |
| **Other optional fields** | Leave default unless your organization requires them | Do not guess callback URLs or scopes. |

Select **Connect / Add / Save**. If prompted to authorize, complete the OAuth browser flow. In the active VS Code window, review and approve the **CodeMCP OAuth consent** webview. Return to ChatGPT and verify the server is connected, then select its tools in a conversation and test a harmless read operation.

**ChatGPT custom-server UI can change:** if a listed field does not appear, skip it rather than trying to emulate it. If ChatGPT does not offer custom MCP servers for your account/workspace, the feature may be restricted by plan or administrator settings.

## 4. Verify each layer in order

1. **VS Code:** CodeMCP gateway **Ready**, workspace active, permission mode as intended.
2. **Cloudflare:** Named Tunnel **Ready**, remote routes received, public hostname matches the configured host.
3. **OAuth:** Authentication **Ready**; **Run discovery check** passes; **Copy MCP URL** is enabled.
4. **ChatGPT:** Custom MCP server connects and its OAuth consent appears in VS Code.
5. **Authorization:** Approve only the requested scopes you intend to grant; check the client under **Authorized clients**.
6. **Tools:** Call a safe read tool from ChatGPT. Observe the call in CodeMCP's **Activity & Call History**.

## 5. Troubleshooting

| Symptom | Check / action |
| --- | --- |
| OpenAI tunnel says **credentials rejected** | Verify the OpenAI API key and tunnel ID, update the key and reconnect. This is not a Cloudflare issue. |
| OpenAI tunnel is connected but tools fail `NotActive` | Activate the target VS Code workspace. |
| Cloudflare Named **Waiting for remote configuration** | Add or correct the public hostname route in the same remotely managed tunnel. |
| Cloudflare Named **auth failed** | Replace an invalid/revoked run token; do not paste the tunnel UUID or install command. |
| Cloudflare Named **retrying** | Check outbound UDP/7844, firewall and network. CodeMCP's embedded connector is QUIC-only. |
| Wrong hostname / `403` | Ensure Cloudflare route, CodeMCP Named hostname and OAuth public issuer host agree exactly. |
| OAuth route returns `403` | Confirm Named **Who may call = OAuth**, OAuth is enabled, and no Access application is intercepting the hostname. |
| OAuth returns `401` | An unauthenticated MCP request can correctly return `401` with a discovery challenge; use the OAuth flow. For an existing connection, reconnect if token was revoked or expired. |
| Discovery check fails | Verify the public hostname, HTTPS route, OAuth state, and returned issuer/resource metadata. |
| OAuth approval never appears | Keep VS Code open with an active workspace; use **Review pending connection…**. |
| ChatGPT cannot connect | Check the server URL ends in `/mcp`, HTTPS is public, and custom MCP servers are enabled for the account/workspace. |
| Connection stops after changing hostname | OAuth issuer changed; existing grants are invalidated. Re-add the server and authorize again. |
| Read succeeds but write/execute is denied | Check OAuth scopes, CodeMCP permission mode, and tool approval; do not disable safeguards just to make a test pass. |
| Cloudflare tunnel shows Ready but public URL fails | Ready confirms connector/route receipt only. Check public DNS/hostname routing and test externally. |

## 6. Security notes

- Never share OpenAI API keys, Cloudflare connector tokens, OAuth access/refresh tokens, or authorization codes.
- The Cloudflare connector token authenticates **CodeMCP to Cloudflare**, not ChatGPT to CodeMCP.
- Cloudflare **Access** and CodeMCP **OAuth** are different modes; ChatGPT's OAuth flow uses the latter.
- Keep `read` as the initial scope and approve effectful tool calls deliberately.
- Use a **Named** Tunnel for a stable issuer. Quick Tunnel hostnames change on every start, so a client set up with one stops working.
- You can revoke ChatGPT's OAuth grant under **Authentication → Authorized clients**.

## Further reading

- [OpenAI Secure MCP Tunnel](openai-tunnel.md)
- [Cloudflare tunnels](cloudflare.md)
- [OAuth](oauth.md)
- [Connections overview](overview.md)
- [CodeMCP configuration reference](../reference/configuration.md)
- [Cloudflare Tunnel documentation](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/)
- [Cloudflare published applications](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/routing-to-tunnel/)
- [OpenAI MCP documentation](https://platform.openai.com/docs/mcp)