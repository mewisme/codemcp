# Cloudflare tunnels

CodeMCP can publish the gateway through a **Named Tunnel** (production) or a **Quick Tunnel** (development only). Both
run inside the gateway as an embedded connector (`crates/cf-tunnel`): there is **no `cloudflared` to install, no process,
no origin port and no listening socket**. Requests arrive from the Cloudflare Edge over an outbound QUIC connection and
are served in memory by the same authentication → MCP dispatcher → active-workspace path as local calls (ADR-0040). The
ingress name is metadata only; no ingress has a privileged bypass.

## What authenticates what

| Credential | Authenticates | Never authenticates |
| --- | --- | --- |
| Named connector token (SecretStorage → gateway memory) | this connector to Cloudflare | any MCP caller |
| Cloudflare Access assertion (`Cf-Access-Jwt-Assertion`) | a caller on an `access` Named route | OAuth routes, Quick, the connector |
| OAuth access token | a caller on an `oauth` Named route (the existing OAuth server, unchanged) | Access routes, Quick |
| Quick bearer (random per run) | a caller on the Quick route, read-only tools | anything else |

The gateway chooses the scheme from a host-keyed table it built from your settings; nothing in a request can select a
different scheme, and an unknown `Host` is refused (403) before any router sees the request.

## Named Tunnel

1. In Cloudflare create a **remotely managed** tunnel and copy its connector token. Add a *public hostname* route for the
   hostname you will use. The route's service can be any HTTP URL (for example `http://localhost:80`): the connector never
   contacts it. Services that are not HTTP(S)/WebSocket or `http_status:N` (TCP, SSH, RDP, Unix sockets, bastion, private
   network) make the **whole** configuration unusable here; the previous valid one stays in force.
2. Settings (`codemcp.cloudflare.named.*`): `hostname`, `authMode`, and for `access`: `teamDomain`
   (`<team>.cloudflareaccess.com`), `audience` (the Access AUD tag), `allowedCallers` (emails or service-token client IDs),
   `scopes` (default `["read"]`), optional `allowedOrigins`. Store the token with **CodeMCP: Cloudflare: Set Named Tunnel
   Token**, then enable `codemcp.cloudflare.named.enabled`.
3. `authMode: access` (default). Every request is verified by the gateway:
   * `Host` must equal the configured hostname; a browser `Origin` must be the hostname or allow-listed;
   * `Cf-Access-Jwt-Assertion` must carry a valid RS256 signature from the team's published keys (rotation followed with
     a rate-limited refetch; stale keys fail closed), the exact issuer `https://<team>.cloudflareaccess.com`, the AUD tag,
     and valid `exp`/`nbf` (60 s skew);
   * the verified email / service-token ID must be in `allowedCallers` (empty denies everyone: Access alone is not
     authorization), and `scopes` limit which tool categories are listed and callable.
   Failures answer 401 (no or invalid assertion), 403 (valid but not allowed, wrong host/origin) or 503 (keys
   unavailable) without reaching the workspace. Only `POST /mcp` exists on this route.
4. `authMode: oauth` publishes the gateway's OAuth origin (`docs/oauth.md`) on `hostname`. OAuth follows it: when OAuth is
   on and the owner entered no URL of their own, OAuth's public address is this hostname (otherwise `hostname` must equal the
   owner's URL host). Discovery, registration, authorization with
   in-editor consent, token, revocation and `/mcp` run through the existing OAuth handlers in memory, with their own
   guards, scopes and challenges; do **not** put an Access application in front of this hostname (OAuth clients cannot
   present an Access JWT). If OAuth is switched off or its host changes, the route answers 403 immediately while the
   tunnel stays up. The OAuth origin's own loopback listener is OAuth's, not the tunnel's, and is not required by it.
5. Status (`tunnel.cloudflare.status`, Control Center → Connections → Cloudflare Named) distinguishes `connecting`, `waiting_for_remote_config`
   (registered with the Edge but the Dashboard has not sent a usable route: requests get 503), `ready`, `retrying`,
   `auth_failed` (the Edge refused the connector permanently: wrong or revoked token), `failed` (gave up) and
   `stopped`. A hostname is only usable in `ready`.

Reconfiguring starts the replacement connector first and retires the old one afterwards (the Edge load-balances the
connectors of one tunnel). If the Edge refuses the replacement the old tunnel keeps serving and the error is returned.

### In the editor (Control Center → Connections → Cloudflare Named)

Token, hostname, mode and the Access fields are edited in one form (no sequence of native prompts). The token is kept in SecretStorage
under the same key as before; the page shows only *Stored* / *Not stored*, and a blank token box never changes or deletes it. Access is
the default; the form never switches a hostname to OAuth by itself, and turning the tunnel on is refused on the fields until the token,
hostname and (in Access mode) team domain, audience, at least one allowed caller and one tool category are set. Turning it on asks first.
The page names what is true: *Configured*, *Connecting*, *Waiting for remote configuration*, *Ready*, *Auth failed*, *Unavailable*. **Ready**
means the connector is registered and Cloudflare sent its routes; it does not mean the public hostname was tried end to end. If the
gateway serves a different hostname than the setting, the page says so.

The page always shows the **Service URL** the Dashboard route asks for, with Copy (the OAuth loopback origin when the gateway has one,
otherwise `http://127.0.0.1:53138`), and once a hostname is saved the hostname to create; the Service URL is a **Dashboard compatibility hint only**. The connector answers requests inside the gateway and never contacts that address; nothing listens on it,
and the deprecated `named.originPort` stays ignored and is not shown as a control.

## Quick Tunnel (development only)

**CodeMCP: Cloudflare: Start Quick Tunnel…** asks in a Quick Pick that states the public exposure, then provisions a
`*.trycloudflare.com` tunnel (one POST to Cloudflare's Quick Tunnel API; the response is size-capped, redirects are not
followed and the returned hostname must be a single `trycloudflare.com` label). This bearer Quick Tunnel is never started
implicitly (OAuth starts a separate Quick Tunnel of its own when no Named Tunnel carries it, see `docs/oauth.md`). Anyone
who has the URL can reach the tunnel, so the route additionally requires a per-run bearer token (shown once, with a copy
button) and exposes **read-only** tools, only on the hostname the API assigned. It never reuses a Named identity and does
not serve OAuth. Known limits: no uptime guarantee, no Server-Sent Events, the hostname changes on every start. Stopping
it (or the gateway exiting) unregisters and closes the connection.

## Edge protocol notes

* Discovery: SRV `_v2-origintunneld._tcp.argotunnel.com` via DNS-over-HTTPS (`1.1.1.1`), falling back to
  `region1.v2.argotunnel.com` / `region2.v2.argotunnel.com` on UDP port 7844.
* Transport: QUIC, TLS 1.3, ALPN `argotunnel`, SNI `quic.cftunnel.com`, trust anchors = the Cloudflare tunnel roots in
  `crates/cf-tunnel/cloudflare-edge-roots.pem` only (system roots are not consulted). **QUIC only**: with UDP blocked the
  tunnel reports `retrying` ("edge handshake timed out (UDP may be blocked)") and never `ready`.
* Control: the first client stream carries Cap'n Proto RPC (`RegistrationServer.registerConnection`, schema in
  `crates/cf-tunnel/schema/tunnelrpc.capnp`); the connector reports itself as `codemcp-cf-tunnel.v<version>` with the
  features `allow_remote_config`, `serialized_headers`, `support_quic_eof`. Edge-initiated streams starting with the RPC
  signature serve `ConfigurationManager.updateConfiguration`; those starting with the data signature carry one HTTP request
  each (`ConnectRequest` metadata `HttpMethod`/`HttpHost`/`HttpHeader:*`, body), answered with `ConnectResponse` metadata
  (`HttpStatus`, `HttpHeader:*`) and the body. UDP/ICMP sessions are declined.
* Limits: 1 MiB request body (the MCP limit), 128 KiB of request headers, 16 MiB response, 256 concurrent requests per
  connection (further streams wait in QUIC flow control), 300 s per request, bounded configuration size (1 MiB, 256 rules).
* One connection per tunnel. Retry uses jittered exponential backoff (1 s … 60 s); Quick gives up after 8 consecutive
  failures, Named retries until stopped or permanently refused.

## Upgrade from the `cloudflared` implementation

| Old | Now |
| --- | --- |
| `codemcp.cloudflare.cloudflaredPath`, `…cloudflaredSha256` | deprecated, ignored, never sent; nothing to install |
| `codemcp.cloudflare.named.originPort`, Dashboard service `http://127.0.0.1:<port>` | deprecated, ignored; the Dashboard service value is never contacted |
| stored Named token (SecretStorage) | kept and used as is |
| always-on loopback MCP endpoint | off by default: enable `codemcp.localHttp.enabled` (`docs/mcp.md`) |

## Verification status

Automated and passing: connector token parsing and redaction; ingress rule validation, matching, atomic replacement and
503-before-configuration; request framing limits and path-confusion refusal; the Quick provisioning checks; the full
connector lifecycle (register, configure, serve, reconnect, abandoned requests, permanent refusal, shutdown while
connecting, TLS with the wrong roots) against a **labelled mock Edge** (`codemcp_cf_tunnel::mock_edge`); the gateway's
Access, scope, Host/Origin, Quick and OAuth-over-tunnel paths through that mock (`crates/gateway/tests/{cloudflare,
oauth_tunnel}.rs`); a real gateway process with no TCP listener at all while Local HTTP is off
(`crates/gateway/tests/process.rs`).

**Live against the real Edge.** A live Quick Tunnel run (2026-12-10, Windows x64, Edge location `hkg01`, authorized by the
maintainer) passed end to end: Edge discovery, QUIC/TLS with the Cloudflare roots only, `registerConnection`, a public
`*.trycloudflare.com` URL, a read-only MCP `tools/call` over HTTPS with the bearer token (about 25 s after registration,
while the new hostname propagated), 401 without the token, and a clean stop. The run found (and the code now has fixed) a
real bug the mock could not: an inconsistent random sort key panicked while ordering Edge addresses.
Reproduce: `CODEMCP_LIVE_QUICK_TUNNEL=1 cargo test -p codemcp-gateway --test cloudflare live_quick_tunnel_end_to_end -- --nocapture`
(the Quick Tunnel API rate-limits repeated runs with HTTP 429; wait a few minutes between runs).

**Not verified (environment-blocked): a Named Tunnel against the real Edge.** Quick Tunnels are not remotely managed, so
the live run did not exercise the Edge-pushed configuration (`ConfigurationManager.updateConfiguration`), hostname routing
by Dashboard rules, Access headers or multi-hostname routes: those paths are covered only by the mock Edge. To run that
gate use a **non-production** remotely managed tunnel whose Dashboard route sends your test hostname to the tunnel, start the
gateway with its token and the Access settings, and call `POST /mcp` through the hostname with and without a valid Access
assertion. Never use a production connector token for this. HTTP/2 fallback and multi-connection (HA) operation are not
implemented.
