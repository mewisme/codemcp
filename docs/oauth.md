# OAuth for remote MCP clients

CodeMCP can serve its MCP endpoint behind OAuth 2.1 so that hosted clients (ChatGPT, Claude and others) connect to a
stable HTTPS address, you approve each client once in VS Code, and you can revoke every connection at any time. This is
a separate ingress: it never replaces or weakens the local bearer token, Cloudflare Access, Quick Tunnel or OpenAI tunnel,
and none of those credentials is accepted on it (nor is an OAuth token accepted on them).

## What you need

* A **stable public HTTPS origin** that you control, for example `https://mcp.example.com`. It is the OAuth *issuer*; the
  MCP URL is `<origin>/mcp`. The gateway does not terminate TLS: a Cloudflare Named Tunnel route or any reverse proxy
  forwards that hostname to the gateway's loopback OAuth origin.
* One VS Code window with an **active workspace**. Approvals are shown in that window, and every connection is bound to
  the workspace that was active when you approved it.

## Setup

1. Enable OAuth in the CodeMCP settings and enter the public origin. The gateway checks it (an https DNS name; no IP
   address, credentials, path other than an optional `/mcp`, query or fragment) and picks a fixed loopback port once; it is
   shown as `localOriginUrl` (`http://127.0.0.1:<port>`) and stays the same across restarts.
2. Route your hostname to `localOriginUrl`:
   * Cloudflare Named Tunnel: add a public hostname whose service is `localOriginUrl`. Use a hostname (or path) separate
     from the Access-protected one (`docs/cloudflare.md`); Access JWTs never authorize OAuth requests and an Access policy
     in front of this hostname would block the OAuth clients.
   * Reverse proxy: forward `Host: mcp.example.com` unchanged to `localOriginUrl`. The gateway compares the `Host` header
     with the configured name and never reads `X-Forwarded-*`.
3. Run **Test** (`oauth.test`). From the gateway it fetches the public metadata documents, checks that the advertised
   resource and issuer equal your configuration, that `S256` is offered and that `/mcp` without a token answers `401` with
   the `resource_metadata` challenge.
4. Copy the **MCP URL** into the client. The client discovers the authorization server itself.
5. The first connection opens a browser page ("Waiting for approval in VS Code") and a prompt in the active window. It
   names the client, how it identified itself, where the result will be sent and the scopes. Approve once; the grant is then
   listed under *Connections*.
6. **Revoke** one connection or all of them at any time. Revocation is immediate: the very next request is refused.

## Scopes

The scopes are the tool categories `read`, `write`, `execute`, `network`, `control`. You choose which ones may be offered
(default: `read` only); the prompt lets you grant fewer than requested. A token only lists and calls tools of its categories;
a call outside them gets `403 insufficient_scope` before it reaches the workspace. Scopes never widen the permission mode:
Workspace Trust, the permission mode, review and approval prompts and the audit trail apply to every call exactly as for the
local endpoint, and a connection's principal (`oauth:<id>`) is distinct per grant.

## How it behaves

* Clients register themselves with a metadata document URL (CIMD) or dynamic client registration. Both are labelled in the
  prompt: a metadata document proves only its host, a dynamically registered name and redirect URI are unverified.
* Access tokens last one hour; refresh tokens rotate, and reuse of an old refresh token or authorization code revokes the
  whole grant.
* A grant is valid for the workspace it was approved for. After you switch workspaces its calls fail with
  `WorkspaceChanged` ("this connection was approved for another workspace; reconnect it from the client") and work again if
  you return to that workspace.
* If no window is active, or the window cannot be reached, a connection request is denied immediately. A prompt that is not
  answered, is answered for another request, or whose workspace changed meanwhile is denied.
* Grants, clients and revocations are stored in `<state dir>/oauth/oauth.db` (hashes only, never token values) and survive
  restarts; pending prompts and authorization codes do not. If the database is damaged it is set aside as
  `oauth.db.corrupt-<time>`, a new one is created and the status reports `storage_reset` (all grants are lost).
* Changing the public origin changes the issuer, which orphans every grant. The change is refused until you confirm it
  (`confirmIssuerChange`); confirming revokes all grants.

## IPC contract (for UI and tests)

| Method | Payload | Result |
| --- | --- | --- |
| `oauth.status` | `{}` | `{enabled, state, issuer, mcpUrl, publicHost, localOriginUrl, port, devLoopback, scopesOffered, pendingConsents, grants: {active, total}, issuerChanged, error?: {code, message}, lastSelfTest?: {at, ok}}`; `state` is `not_configured` (also when disabled), `starting`, `ready`, `unreachable` (last self test failed), `awaiting_approval`, `error` |
| `oauth.configure` | `{enabled, publicUrl?, port?, devLoopback?, scopes?, confirmIssuerChange?}` | status |
| `oauth.test` | `{}` | `{ok, checks: [{id, ok, detail}]}` |
| `oauth.grants` | `{offset?, limit?}` | `{grants: [{id, clientId, clientDisplay, identity, scopes, createdMs, lastUsedMs, expiresMs, status, workspace}], total}` |
| `oauth.revoke` | `{grantId}` | `{revoked}` |
| `oauth.revokeAll` | `{}` | `{revoked}` |
| `ingress.setLocalAuth` | `{mode: "bearer" \| "none", acknowledge?}` | `{mode}` |

The window answers `ui.oauth.consent` (sent by the gateway) with `{consentId, decisionToken, approve, scopes}`. Status never
contains a secret; the decision token goes only to the active window.

## Local no-auth mode

`ingress.setLocalAuth {mode: "none", acknowledge: true}` lets the *loopback* `/mcp` endpoint accept requests without a
token (principal `local-none`; the Host and Origin guards, Workspace Trust, permission mode, approvals and audit still
apply). Any program on the machine can then use your workspace tools, so it is refused while OAuth, a Cloudflare tunnel or
the OpenAI tunnel is configured, those cannot be started while it is on, and it is never persisted: a restart returns to
the bearer token. It is never reachable through the OAuth origin, which always requires an OAuth token.

## Limits and troubleshooting

* **No CORS.** Browser-based clients that call the endpoints from a web page cannot work; hosted clients call from their
  servers.
* ChatGPT and Claude on the web need a public https origin. A Cloudflare **Quick Tunnel** URL changes on every start and
  therefore makes a poor issuer; use a Named Tunnel or your own domain.
* `403` on every request: the `Host` header does not equal the configured public name (check the proxy preserves it).
* `401` with `invalid_token`: the token was revoked, expired, belongs to another issuer or is not an OAuth access token.
* "Waiting for approval" never completes: no window with an active workspace, or the prompt was dismissed. The request is
  denied after at most two minutes.
* Port busy: the origin port is fixed so the tunnel route stays valid; choose another port in the settings and update the
  route.
* `devLoopback` (development) allows `http://127.0.0.1:<port>` or `http://localhost:<port>` as the origin and also accepts
  that local name in `Host`; leave it off in production.
* Not supported: client secrets, the implicit and password grants, OpenID Connect ID tokens, per-client scope policies.
* Verification status: the server, the consent path and the ingress rules are tested end to end against a real gateway with
  a test window double (`crates/gateway/tests/oauth_http.rs`). **Not verified**: a real public HTTPS origin, a real Cloudflare
  route, and the real ChatGPT or Claude connectors (no public hostname or accounts were available here).
