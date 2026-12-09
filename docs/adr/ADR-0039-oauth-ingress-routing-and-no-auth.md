# ADR-0039: OAuth is an ingress mode on its own origin; no-auth is loopback-only

Status: accepted.

## Decision
- Ingress modes are per listener, never global: `bearer-local` (default, unchanged), `oauth` (a separate origin
  listener behind a stable HTTPS public URL), `none-local-dev` (explicit opt-in, loopback listener only, refused on any
  public or tunnel listener, shown with a warning, still subject to Workspace Trust, policy, approval and audit).
- The OAuth origin serves `/.well-known/oauth-protected-resource[/mcp]`, `/.well-known/oauth-authorization-server`,
  `/oauth/{authorize,token,register,revoke}` and `/mcp` on the configured public host (issuer = resource origin).
  Cloudflare Access (its own JWT), the Quick token and the OpenAI Secure MCP Tunnel stay separate mechanisms and are
  never accepted as, or replaced by, OAuth tokens; a Named Tunnel hostname that is Access-protected cannot also serve
  OAuth discovery (Access would block the metadata): the owner points a separate hostname or path policy at the OAuth
  origin port.
- Host and scheme come from configuration, never from `X-Forwarded-*`. Missing or invalid token = HTTP 401 with
  `WWW-Authenticate: Bearer resource_metadata=...`; insufficient scope = 403 with `error="insufficient_scope"`; both
  before JSON-RPC parsing. Disabling OAuth never falls back to a bearer or to no authentication.
- A Quick Tunnel URL is not a stable issuer: changing the issuer invalidates grants and the UI says so.
- Loopback `http://127.0.0.1` issuers exist for local clients and tests only (explicit dev flag, loopback host).

## Addendum: the gateway chooses the public address

An owner no longer has to type an https URL. When none is entered, OAuth's public address is chosen by the gateway: the
hostname of a Named Tunnel set up in `oauth` mode, otherwise a Quick Tunnel started on demand for OAuth alone (served in
memory, only on the assigned name; separate from the read-only bearer Quick Tunnel, which still never starts implicitly).
A Named Tunnel in `access` mode is never reused for OAuth. An owner-entered URL stays supported and is not published by
CodeMCP. A Quick Tunnel address is new on every start, so the grants of the previous address are replaced without a
prompt; a Named hostname keeps them. Because the editor pushes the Named Tunnel settings after the gateway starts, OAuth
with a chosen address starts when the editor asks (`oauth.ensure`) and on every Named Tunnel change, never at gateway start.
