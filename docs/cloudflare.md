# Cloudflare tunnels

CodeMCP can publish the gateway through a **Named Tunnel** (production) or a **Quick Tunnel** (development only).
Both are independent of the OpenAI tunnel, run `cloudflared` as a managed child of the gateway and send every request
through the same authentication → MCP dispatcher → active-workspace path as local calls. The ingress name is metadata
only; no ingress has a privileged bypass.

## Backend decision

| Option | Status | Evidence |
| --- | --- | --- |
| Managed official `cloudflared` | **chosen** (`managed-cloudflared`) | Official, Apache-2.0, supports Named and Quick. Exercised here against the real edge (Quick Tunnel, `cloudflared 2026.8.2`). |
| Native Rust tunnel crates | not used (`native-experimental` at best) | Only young third-party crates (`cloudflared` 0.0.3, `libcfd` 0.3.1, `cloudflare-quick-tunnel` 0.3.1); none official; no parity tests exist. Nothing here claims Rust-native readiness. |

`cloudflared` is never downloaded. Install an official release yourself, point `codemcp.cloudflare.cloudflaredPath` at it
(absolute path) and optionally pin `codemcp.cloudflare.cloudflaredSha256`. The binary's `--version` banner is checked
before it is run with a credential. The tunnel token is handed to the child through its environment (`TUNNEL_TOKEN`),
never argv; child output is parsed for state only and is not stored or logged.

## Named Tunnel

1. In Cloudflare create a remotely managed tunnel, route a public hostname to service
   `http://127.0.0.1:<originPort>` (default 8788), and protect the hostname with a Cloudflare Access application.
2. Settings (`codemcp.cloudflare.named.*`): `hostname`, `originPort`, `teamDomain` (`<team>.cloudflareaccess.com`),
   `audience` (the Access AUD tag), `allowedCallers` (emails or service-token client IDs), `scopes` (default
   `["read"]`), optional `allowedOrigins`. Store the token with **CodeMCP: Cloudflare: Set Named Tunnel Token**, then
   enable `codemcp.cloudflare.named.enabled`.
3. The origin listener on `127.0.0.1:<originPort>` verifies every request itself:
   * `Host` must equal the configured hostname; a browser `Origin` must be the hostname or allow-listed;
   * `Cf-Access-Jwt-Assertion` must carry a valid RS256 signature from the team's published keys (rotation followed with
     a rate-limited refetch; stale keys fail closed), the exact issuer `https://<team>.cloudflareaccess.com`, the AUD tag,
     and valid `exp`/`nbf` (60 s skew);
   * the verified email / service-token ID must be in `allowedCallers` (empty denies everyone: Access alone is not
     authorization), and `scopes` limit which tool categories are listed and callable.
   Failures answer 401 (no or invalid assertion), 403 (valid but not allowed, wrong host/origin) or 503 (keys
   unavailable) without reaching the workspace.

## OAuth origin

The OAuth ingress (`docs/oauth.md`) is a separate loopback origin (`localOriginUrl`). To publish it through a Named Tunnel,
add another public hostname (or path) whose service URL is that origin. Do not put it behind the Access application of the
Named Tunnel above: OAuth clients cannot present an Access JWT, and an Access JWT never authorizes an OAuth request, just as
an OAuth token never authorizes the Access-protected origin. The tunnel must preserve the `Host` header.

## Quick Tunnel (development only)

**CodeMCP: Cloudflare: Start Quick Tunnel…** asks in a Quick Pick that states the public exposure, then starts a `*.trycloudflare.com` tunnel.
It is never started implicitly (not by enabling OpenAI or Named). Anyone who has the URL can reach the origin, so it
additionally requires a per-run bearer token (shown once, with a copy button) and exposes **read-only** tools. Known
limits: no uptime guarantee, no Server-Sent Events, the hostname changes on every start. Stopping it (or the gateway
exiting) ends the tunnel.

## Lifecycle

The gateway owns both tunnels and stops them on shutdown. On Windows the child is bound to a kill-on-close job object, so
it also dies if the gateway is killed. On Unix only an orderly gateway shutdown stops it (no parent-death signal is
available without `unsafe` code); a hard-killed gateway can leave `cloudflared` running until you end it.

## Verification status

Verified here: origin authentication and authorization with real RSA signatures (wrong issuer / audience / signature,
expiry, `none` and HS256 confusion, rotation, unknown key flood, not-allowed caller, scopes, host and origin checks);
process lifecycle against a test double; a **real Quick Tunnel** through Cloudflare's edge (tool call over HTTPS with the
token, 401 without it, clean stop), both in a Rust test and driven through the extension in VS Code. **Not verified**:
a real Named Tunnel with Cloudflare Access (no Cloudflare account/domain credentials were available), so production
Named connectivity is environment-blocked; its JWT path is covered by fixtures only.
