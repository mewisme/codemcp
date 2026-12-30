# OAuth for remote MCP clients

**Language:** English · [Tiếng Việt](../vi/connections/oauth.md).

CodeMCP can serve its MCP endpoint behind OAuth 2.1 so that hosted clients (ChatGPT, Claude and others) connect to a
stable HTTPS address, you approve each client once in VS Code, and you can revoke every connection at any time. This is
a separate ingress: it never replaces or weakens the local bearer token, Cloudflare Access, Quick Tunnel or OpenAI tunnel,
and none of those credentials is accepted on it (nor is an OAuth token accepted on them).

## What you need

* A **stable public HTTPS origin** that you control, for example `https://mcp.example.com`. It is the OAuth *issuer*; the
  MCP URL is `<origin>/mcp`. The gateway does not terminate TLS: either a Cloudflare Named Tunnel configured with
  `authMode: oauth` serves the OAuth routes in memory (no port), or a reverse proxy or other tunnel forwards that hostname
  to the gateway's loopback OAuth origin.
* One VS Code window with an **active workspace**. Approvals are shown in that window, and every connection is bound to
  the workspace that was active when you approved it.

## Setup

1. Enable OAuth in the CodeMCP settings and enter the public origin. The gateway checks it (an https DNS name; no IP
   address, credentials, path other than an optional `/mcp`, query or fragment) and picks a fixed loopback port once; it is
   shown as `localOriginUrl` (`http://127.0.0.1:<port>`) and stays the same across restarts.
2. Route your hostname to `localOriginUrl`:
   * Embedded Cloudflare Named Tunnel: set `codemcp.cloudflare.named.authMode` to `oauth` and `hostname` to the OAuth
     public host, and add a public hostname route for it in the Dashboard (its service value is never contacted). The
     tunnel hands requests straight to the OAuth handlers in memory; `localOriginUrl` is not used. Use a hostname separate
     from any Access-protected one (`docs/connections/cloudflare.md`); Access JWTs never authorize OAuth requests and an Access policy
     in front of this hostname would block the OAuth clients.
   * Reverse proxy: forward `Host: mcp.example.com` unchanged to `localOriginUrl`. The gateway compares the `Host` header
     with the configured name and never reads `X-Forwarded-*`. Behind your own proxy every caller therefore looks like
     the proxy and **shares one rate limit**: a flood from one caller also blocks new sign-ins of the others, so limit
     requests per client in the proxy. A client that presents a valid refresh token can still renew its access.
3. Run **Run discovery check** (`oauth.test`; it checks CodeMCP's own metadata and endpoints and does not prove that a client can sign in). From the gateway it fetches the public metadata documents, checks that the advertised
   resource and issuer equal your configuration, that `S256` is offered and that `/mcp` without a token answers `401` with
   the `resource_metadata` challenge.
4. Copy the **MCP URL** into the client. The client discovers the authorization server itself.
5. The first connection opens a browser page ("Waiting for approval in VS Code") and a prompt in the active window. It
   names the client, how it identified itself, where the result will be sent and the scopes. Both show the same short code:
   compare them, and deny a request whose code is not the one in your browser or that you did not start. Approve once; the grant is then
   listed under *Authentication → Authorized clients*.
6. **Revoke** one connection or all of them at any time. Revocation is immediate: the very next request is refused, and
   [what the client has running](../guides/permissions-and-operations.md#when-a-client-cancels-disconnects-or-loses-its-access) is stopped.

## Scopes

The scopes are the tool categories `read`, `write`, `execute`, `network`, `control`. All five are offered by default
(`oauth.configure` accepts a narrower `scopes` list); what a client asks for is only the preselection, and on the
approval page you may grant fewer or more than it requested, up to what is offered. **`control` includes all the
others**: ticking Control grants every permission offered. A token only lists and calls tools of its categories;
a call outside them gets `403 insufficient_scope` before it reaches the workspace. Scopes never widen the permission mode:
Workspace Trust, the permission mode, review and approval prompts and the audit trail apply to every call exactly as for the
local endpoint, and a connection's principal (`oauth:<id>`) is distinct per grant.

## How it behaves

* Clients register themselves with a metadata document URL (CIMD) or dynamic client registration. Both are labelled in the
  prompt: a metadata document proves only its host, a dynamically registered name and redirect URI are unverified.
  Registration is lenient: a client that asks for a client secret, other grant types or unknown scopes is answered with what
  CodeMCP supports (a public client with PKCE and no secret), not refused.
* Connectors that cannot register themselves and ask for an OAuth client ID and secret (for example Gemini's custom MCP
  connector) use an **owner-created client**: in the OAuth page choose *Create client* (it opens a
  [form editor tab](../guides/editor-ui.md#form-editor-tabs); you confirm before anything is created), enter the redirect URI the connector
  shows, then paste the client ID and secret into the connector. The secret is shown once and only its hash is stored. Such a
  client authenticates with `client_secret_basic` or `client_secret_post` on every token request and appears as a *Known
  client* in the approval page. Deleting it revokes its grants.
* Access tokens last one hour; refresh tokens rotate, and reuse of an old refresh token or authorization code revokes the
  whole grant.
* A grant is valid for the workspace it was approved for. After you switch workspaces its calls fail with
  `WorkspaceChanged` ("this connection was approved for another workspace; approve moving it to this workspace in VS Code,
  then retry") and the window that holds the workspace opens a page asking whether the grant may follow you. **Approve**
  moves the grant to this workspace: its permissions, tokens and expiry do not change, and the client only needs to retry.
  **Deny**, closing the page, Escape, expiry or a workspace that changed meanwhile leave it where it was, and the same grant is
  not asked about again for a minute. If you return to the old workspace without moving it, its calls work there again.
* If no window is active, or the window cannot be reached, a connection request is denied immediately. A prompt that is not
  answered, is answered for another request, or whose workspace changed meanwhile is denied.
* Grants, clients and revocations are stored in `<state dir>/oauth/oauth.db` (hashes only, never token values) and survive
  restarts; pending prompts and authorization codes do not. If the database is damaged it is set aside as
  `oauth.db.corrupt-<time>`, a new one is created and the status reports `storage_reset` (all grants are lost).
* A revocation that cannot be written to the database (a full disk, for example) is reported as an error (`storage`). It is
  in force at once all the same, and the gateway keeps trying to save it; until it is saved, a restart would undo it.
* Changing the public origin changes the issuer, which orphans every grant. While clients are authorized the change is refused
  until you confirm it (`confirmIssuerChange`); confirming revokes all grants. Without an active grant nothing is asked.

## IPC contract (for UI and tests)

| Method | Payload | Result |
| --- | --- | --- |
| `oauth.status` | `{}` | `{enabled, state, issuer, mcpUrl, publicHost, localOriginUrl, port, devLoopback, scopesOffered, pendingConsents, grants: {active, total}, issuerChanged, error?: {code, message}, lastSelfTest?: {at, ok}}`; `state` is `not_configured` (also when disabled), `starting`, `ready`, `unreachable` (last self test failed, or the tunnel that carries OAuth has ended), `awaiting_approval`, `error`. `error.code` `named_unavailable` and `address_changed`: see [below](#where-oauth-is-published) |
| `oauth.configure` | `{enabled, publicUrl?, port?, devLoopback?, scopes?, confirmIssuerChange?}` | status |
| `oauth.test` | `{}` | `{ok, checks: [{id, ok, detail}]}` |
| `oauth.grants` | `{offset?, limit?}` | `{grants: [{id, clientId, clientDisplay, identity, scopes, createdMs, lastUsedMs, expiresMs, status, workspace}], total}` |
| `oauth.revoke` | `{grantId}` | `{revoked}` |
| `oauth.revokeAll` | `{}` | `{revoked}` |
| `oauth.deleteRevoked` | `{grantId}` | `{deleted}`; removes only a revoked grant and its token hashes |
| `oauth.clients` | `{}` | `{clients: [{clientId, name, redirectUris, createdMs}]}` (never secrets) |
| `oauth.clientCreate` | `{name, redirectUris}` | `{client, clientSecret}`; the secret is in this response only |
| `oauth.clientDelete` | `{clientId}` | `{deleted, revoked}` |
| `ingress.setLocalAuth` | `{mode: "bearer" \| "none", acknowledge?}` | `{mode}` |
| `auth.status` | `{}` | `{revision, requireAuth, methods: {oauth, bearer}, routes, offBlockers, storageError}` |
| `auth.preview` | `{requireAuth, oauth, bearer}` | `{revision, after, reduces, sessions, blockers, warnings}` (changes nothing) |
| `auth.apply` | `{requireAuth, oauth, bearer, revision, acknowledge?, confirmIssuerChange?}` | the new status; atomic, `acknowledge` needed to turn authentication off, `confirmIssuerChange` when the preview warned `issuer_changes` |

The window answers `ui.oauth.consent` (sent by the gateway) with `{consentId, decisionToken, approve, scopes}`. Status never
contains a secret; the decision token goes only to the active window.

## Local no-auth mode

`ingress.setLocalAuth {mode: "none", acknowledge: true}` lets the *loopback* `/mcp` endpoint accept requests without a
token (principal `local-none`; the Host and Origin guards, Workspace Trust, permission mode, approvals and audit still
apply). Any program on the machine can then use your workspace tools, so it is refused while OAuth, a Cloudflare tunnel or
the OpenAI tunnel is configured, those cannot be started while it is on, and it is never persisted: a restart requires
authentication again. It is never reachable through the OAuth origin, which always requires an OAuth token.

## Authentication methods

**Require authentication** and the two methods under it are independent:

* **OAuth**: the client signs in and you approve it in VS Code.
* **Bearer token**: the system token and [your own tokens](local-http.md#bearer-tokens), each only on the connections it
  names.

Both can be on at once; a route uses what it supports. The local endpoint and the Quick Tunnel accept Bearer tokens only,
the OAuth origin OAuth only, and a Named Tunnel in OAuth mode accepts both (a token needs the **Cloudflare Named Tunnel**
connection). A Named Tunnel in Access mode is checked by Cloudflare Access alone, and the OpenAI tunnel is unaffected.
A request's credential decides which method judges it: a rejected one is never retried as the other kind.

On the **Sign-in** tab you change the switches and choose **Save changes**. CodeMCP shows what will change, including
which connected sessions will end, and asks before applying it; nothing changes if any part fails. At least one method
must stay on while authentication is required. **Require authentication** can be turned off only for the local
(loopback) endpoint, with OAuth off and no tunnel configured, and it comes back on when the gateway restarts. Turning
OAuth on may start a Quick Tunnel to publish it. When OAuth would come up at another address than the one your clients were
approved for, the question also says how many of them stop working.

## Where OAuth is published

When you do not enter your own URL, the gateway chooses the public address:

1. **A Named Tunnel set up in `oauth` authMode** (`docs/connections/cloudflare.md`): OAuth uses its hostname. It follows the Named Tunnel
   when it is set up, changed or stopped; a stable hostname keeps its grants.
2. **Otherwise a Quick Tunnel**, started on demand when OAuth is enabled and stopped when OAuth is turned off. It serves only the
   OAuth origin, on the one name Cloudflare assigned; any other host is refused. The address is new on every
   start, so grants made for the old address are replaced (clients must be added again). Like a Named Tunnel in OAuth mode, it also accepts managed tokens granted the Quick Tunnel connection. It is separate from the
   bearer Quick Tunnel of *Start Quick Tunnel…*. When it ends for good (the computer slept, the network was away for minutes), the
   state is **Unreachable** and the gateway starts a new one by itself; **The public URL changed** is shown until a client is
   approved at the new address.

CodeMCP never leaves a lasting address by itself while clients are authorized for it. When the Named Tunnel is stopped, refused
by Cloudflare or not connected yet, OAuth waits for it (`named_unavailable`) and the grants stay; when the tunnel gets another
hostname, OAuth waits for you (`address_changed`). **Use another address…** on the page moves OAuth after you confirm that
every client must connect again.

When a Named Tunnel in OAuth mode is available, **Authentication → Connection settings** (or *CodeMCP: Switch OAuth Address (Named / Quick
Tunnel)…*) shows **Switch to the Quick Tunnel** / **Switch to the Named Tunnel**. It asks first, because the public address changes
and every authorized client must connect again. The choice is kept (`ingress`: `auto`, `named` or `quick` in `oauth.configure`;
`oauth.status` reports `ingress`, `prefer` and `available`); switching to the Named Tunnel stops the Quick Tunnel.

A change of OAuth settings (`oauth.configure`) is all or nothing. The replacement origin is started first; only when it runs and the settings are saved does it take over, and only then are the grants of a previous issuer revoked. When it cannot start (port in use, tunnel failure) or the settings cannot be saved, the previous origin keeps serving or is restored, no grant is revoked, and `oauth.status` says what is really running (`rollback_failed` when the previous address cannot be restored). A consent the owner approves is bound to the window, workspace and activation generation it was asked under and is refused if any of them changed while the prompt was open, also when the same workspace was closed and reopened.

A Named Tunnel in `access` authMode is never used for OAuth: its hostname is protected by Cloudflare Access, which OAuth clients
cannot satisfy. OAuth uses a Quick Tunnel instead, and moves onto the Named Tunnel as soon as it is in OAuth mode. An address you enter yourself
(*Use my own HTTPS URL…*) is left alone and nothing is published for it; a `*.trycloudflare.com` address is refused there. The editor asks the gateway to start OAuth after it has pushed the Named Tunnel settings, so a Quick Tunnel is not started
and torn down at every launch.

## Limits and troubleshooting

* **No CORS.** Browser-based clients that call the endpoints from a web page cannot work; hosted clients call from their
  servers.
* ChatGPT and Claude on the web need a public https origin. CodeMCP publishes one for you (see *Where OAuth is published*). A
  Cloudflare **Quick Tunnel** address changes on every start and therefore makes a poor issuer: each new address revokes the
  grants of the old one. Use a Named Tunnel in OAuth mode or your own domain for anything lasting.
* A new Quick Tunnel hostname can take about half a minute to answer from outside. *Test connection* may fail until then.
* `403` on every request: the `Host` header does not equal the configured public name (check the proxy preserves it).
* `401` with `invalid_token`: the token was revoked, expired, belongs to another issuer or is not an OAuth access token.
* "Waiting for approval" never completes: no window with an active workspace, or the prompt was dismissed. The request is
  denied after at most two minutes.
* Port busy (your own HTTPS URL only): the local port is fixed so that your proxy's route stays valid. *Use my own HTTPS URL…*
  also asks for the port: enter another one and update the route. Through a Named or Quick Tunnel the port does not matter, and
  another one is used when it is taken.
* `devLoopback` (development) allows `http://127.0.0.1:<port>` or `http://localhost:<port>` as the origin and also accepts
  that local name in `Host`; leave it off in production.
* Not supported: client secrets for self-registered clients (only owner-created clients have one), the implicit and password
  grants, OpenID Connect ID tokens, per-client scope policies.
* Verification status: the server, the consent path and the ingress rules are tested end to end against a real gateway with
  a test window double (`crates/gateway/tests/ingress/oauth_http.rs`), and the same flow through the embedded tunnel against a mock
  Edge (`crates/gateway/tests/ingress/oauth_tunnel.rs`). **Not verified**: a real public HTTPS origin, a real Cloudflare route, and the
  real ChatGPT or Claude connectors (no public hostname or accounts were available here).

## In the editor

OAuth is operated from the CodeMCP Control Center (**Authentication**) and a few commands; there is no
separate tool. The steps:

1. **Enable OAuth.** Switch **OAuth** on under *Sign-in* and save, or run *CodeMCP: Enable OAuth…*. No address is asked
   for: CodeMCP publishes OAuth itself (next section). *Use my own HTTPS URL…* is only for a tunnel or proxy you run
   yourself.
2. **Nothing to route** unless you chose your own URL: then route it to the local address the page shows under *Route your tunnel
   or proxy to*.
3. **Copy the MCP URL** (*Copy MCP URL*, or *CodeMCP: Copy OAuth MCP URL*). The button is disabled, with the reason beside it,
   until the state is **Ready** (or awaiting approval). *Test connection* lists each check as Passed or Failed.
4. **Connect in the client** by adding the MCP URL. The client registers itself and sends you to CodeMCP.
5. **Approve once in VS Code.** The window that holds the active workspace opens a page at once (there is no notification to
   click first) titled *"<client> wants to connect to this workspace"*, with who the client says it is and how that was checked
   (*Verified document at <host>*, *Unverified (dynamic registration)* or *Known client*), the redirect address and host, the
   permissions asked for with a checkbox each (**Control** starts unchecked and grants everything offered; **Execute** and **Control** are high risk), the
   workspace and a countdown. **Deny** is the default; closing the page, Escape, expiry, a changed workspace and a page that cannot
   open deny. Several clients at once are answered one page at a time; if you moved away from the page, run *CodeMCP: Review
   Pending OAuth Connection…* to bring it back.
6. **Manage and revoke.** *CodeMCP: Show Authorized MCP Clients…* lists clients with their permissions and times and revokes
   one; the Control Center shows a DataTable, 20 clients per server page, with **Revoke all** above the table, **Revoke** on active clients and **Delete** on revoked clients. A client approved for another
   workspace shows `Denied: approved for another workspace`. To reconnect a revoked or expired client, run its own connect
   flow again and approve it again.

The **Sign-in** tab of the same page holds the [authentication methods](#authentication-methods); Bearer tokens are
managed on the **Bearer tokens** tab. Turning authentication off needs a confirmation that states the risk and shows a
warning on the page and in the sidebar while it is off. Changing the HTTPS URL changes the address every client was
approved for: you are told first that every authorized client stops working.

The editor never shows, stores or logs an access token, a refresh token, an authorization code, a decision token or a claim
secret, and the page that asks for your approval holds none of them. More about the editor surfaces: `docs/guides/editor-ui.md`.