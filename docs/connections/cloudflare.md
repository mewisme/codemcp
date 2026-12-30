# Cloudflare tunnels

**Language:** English · [Tiếng Việt](../vi/connections/cloudflare.md).

CodeMCP can publish the gateway through a **Named Tunnel** (production) or a **Quick Tunnel** (temporary address). Both
run inside the gateway as an embedded connector (`crates/cf-tunnel`): there is **no `cloudflared` to install, no process,
no origin port and no listening socket**. Requests arrive from the Cloudflare Edge over an outbound QUIC connection and
are served in memory by the same authentication → MCP dispatcher → active-workspace path as local calls. The
ingress name is metadata only; no ingress has a privileged bypass.

## What authenticates what

| Credential | Authenticates | Never authenticates |
| --- | --- | --- |
| Named connector token (SecretStorage → gateway memory) | this connector to Cloudflare | any MCP caller |
| Cloudflare Access assertion (`Cf-Access-Jwt-Assertion`) | a caller on an `access` Named route | OAuth routes, Quick, the connector |
| OAuth access token | a caller on an `oauth` Named route (the existing OAuth server, unchanged) | Access routes, Quick |
| Quick bearer (random per run) | a caller on the Quick route, the tools its permissions allow | anything else |
| Managed Bearer token granted to the connection | a caller on the Quick route, or on an `oauth` Named route | `access` routes |

The gateway chooses the scheme from a host-keyed table it built from your settings; nothing in a request can select a
different scheme, and an unknown `Host` is refused (403) before any router sees the request.

## Named Tunnel

1. In Cloudflare create a **remotely managed** tunnel and copy its connector token. Add a *public hostname* route for the
   hostname you will use. The route's service can be any HTTP URL (for example `http://localhost:80`): the connector never
   contacts it. Services that are not HTTP(S)/WebSocket or `http_status:N` (TCP, SSH, RDP, Unix sockets, bastion, private
   network) make the **whole** configuration unusable here; the previous valid one stays in force.
2. Settings (`codemcp.cloudflare.named.*`, edited with **Edit** on **Control Center → Connections → Cloudflare Named**, which opens a
   [form editor tab](../guides/editor-ui.md#form-editor-tabs)): `hostname`, `authMode`, and for `access`: `teamDomain`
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
4. `authMode: oauth` also accepts [managed Bearer tokens](local-http.md#bearer-tokens) that were granted **Cloudflare
   Named Tunnel**, while the Bearer switch is on. It publishes the gateway's OAuth origin ([OAuth](oauth.md)) on `hostname`. OAuth follows it: when OAuth is
   on and the owner entered no URL of their own, OAuth's public address is this hostname (otherwise `hostname` must equal the
   owner's URL host). Discovery, registration, authorization with
   in-editor consent, token, revocation and `/mcp` run through the existing OAuth handlers in memory, with their own
   guards, scopes and challenges; do **not** put an Access application in front of this hostname (OAuth clients cannot
   present an Access JWT). If OAuth is switched off or its host changes, the route answers 403 immediately while the
   tunnel stays up (a granted Bearer token keeps working there). The OAuth origin's own loopback listener is OAuth's, not
   the tunnel's, and is not required by it.
5. Status (`tunnel.cloudflare.status`, Control Center → Connections → Cloudflare Named) distinguishes `connecting`, `waiting_for_remote_config`
   (registered with the Edge but the Dashboard has not sent a usable route: requests get 503), `ready`, `retrying`,
   `auth_failed` (the Edge refused the connector permanently: wrong or revoked token), `failed` (gave up) and
   `stopped`. A hostname is only usable in `ready`.

Reconfiguring starts the replacement connector first and retires the old one afterwards (the Edge load-balances the
connectors of one tunnel). If the Edge refuses the replacement the old tunnel keeps serving and the error is returned.
Any edited field, including one allowed caller, reconfigures the running tunnel. After a gateway restart or crash each
window sends its settings again; a tunnel that already runs the same configuration is kept.

### In the editor (Control Center → Connections → Cloudflare Named)

Hostname, mode and the Access fields are edited in one form (no sequence of native prompts). The connector token has its
own **Set token** / **Update** / **Delete** actions, each in a masked dialog; it is kept in SecretStorage and never shown.
A replacement that Cloudflare refuses, or that never connects, is not kept (the previous token is restored), and
**Delete** asks first. Access is
the default; the form never switches a hostname to OAuth by itself, and turning the tunnel on is refused on the fields until the token,
hostname and (in Access mode) team domain, audience, at least one allowed caller and one tool category are set. Turning it on asks first.
The page names what is true: *Configured*, *Connecting*, *Waiting for remote configuration*, *Ready*, *Auth failed*, *Unavailable*. **Ready**
means the connector is registered and Cloudflare sent its routes; it does not mean the public hostname was tried end to end. If the
gateway serves a different hostname than the setting, the page says so.

The page always shows the **Service URL** the Dashboard route asks for, with Copy (the OAuth loopback origin when the gateway has one,
otherwise `http://127.0.0.1:53138`), and once a hostname is saved the hostname to create; the Service URL is a **Dashboard compatibility hint only**. The connector answers requests inside the gateway and never contacts that address; nothing listens on it,
and the deprecated `named.originPort` stays ignored and is not shown as a control.

## Quick Tunnel (temporary address)

A Quick Tunnel that was on is started again after a gateway restart, with a new address and token shown once. A Quick Tunnel
gets a new address on every start and promises no uptime: use a Named Tunnel for a fixed address or a
long-running service. The OAuth Quick session is separate, listed on its own row and managed under Authentication.

**CodeMCP: Cloudflare: Start Quick Tunnel…** asks in a Quick Pick that states the public exposure, then provisions a
`*.trycloudflare.com` tunnel (one POST to Cloudflare's Quick Tunnel API; the response is size-capped, redirects are not
followed and the returned hostname must be a single `trycloudflare.com` label). This bearer Quick Tunnel is never started
implicitly (OAuth starts a separate Quick Tunnel of its own when no Named Tunnel carries it, see `docs/connections/oauth.md`). Anyone
who has the URL can reach the tunnel, so the route additionally requires a bearer token: a per-run one (shown once, with a copy
button) or a [managed token](local-http.md#bearer-tokens) that allows the remote connection, only on the hostname the API assigned. The caller can use what that token is granted (the per-run
token has every permission), and the workspace permission mode and approvals still apply. It never reuses a Named identity and does
not serve OAuth; the separate OAuth Quick Tunnel also accepts such managed tokens, as a Named Tunnel in OAuth mode does. Known limits: no uptime guarantee, no Server-Sent Events, the hostname changes on every start. Stopping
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
  failures, Named retries until stopped or permanently refused. When the Edge refuses a Named connector for good
  (`auth_failed`) the gateway still connects it again by itself, waiting 10 s longer after each failed attempt (up to
  5 minutes; the count starts over after 30 s of serving), until you stop the tunnel or save new settings. The status
  carries `restarts` and `nextRetryMs`.

## Settings that no longer apply

`codemcp.cloudflare.cloudflaredPath`, `codemcp.cloudflare.cloudflaredSha256` and `codemcp.cloudflare.named.originPort` are deprecated and ignored: nothing is installed or spawned and the Dashboard service value is never contacted. A stored Named token keeps working. The local MCP endpoint is off by default ([local HTTP](local-http.md)).

## Test coverage

The connector is tested end to end against a **labelled mock Edge** (`codemcp_cf_tunnel::mock_edge`): token parsing and redaction; ingress rule validation, matching, atomic replacement and 503 before the first configuration; request framing limits and path-confusion refusal; the Quick provisioning checks; registration, remote configuration, serving, reconnect, abandoned requests, permanent refusal, shutdown while connecting and TLS with the wrong roots. The gateway's Access, scope, Host/Origin, Quick and OAuth-over-tunnel paths run through that mock (`crates/gateway/tests/ingress/{cloudflare,oauth_tunnel}.rs`), and a real gateway process has no TCP listener at all while Local HTTP is off (`crates/gateway/tests/runtime/process.rs`). The mock proves self-consistency, not compatibility with the real Edge.

A live Quick Tunnel run is opt-in. It covers Edge discovery, QUIC/TLS with the Cloudflare roots only, registration, a public `*.trycloudflare.com` URL, an MCP `tools/call` over HTTPS with the bearer token, 401 without it and a clean stop:

```sh
CODEMCP_LIVE_QUICK_TUNNEL=1 cargo test -p codemcp-gateway --test ingress live_quick_tunnel_end_to_end -- --nocapture
```

The Quick Tunnel API rate-limits repeated runs with HTTP 429; wait a few minutes between runs. A new hostname can take a while to propagate, so the first request may need a retry.

A **Named Tunnel against the real Edge** is not covered by automated tests: Edge-pushed configuration, hostname routing by Dashboard rules, Access headers and multi-hostname routes are exercised only against the mock. To try it, use a non-production remotely managed tunnel whose Dashboard route sends a test hostname to the tunnel, start the gateway with its token and the Access settings, and call `POST /mcp` through the hostname with and without a valid Access assertion. Never use a production connector token for this. HTTP/2 fallback and multi-connection (HA) operation are not implemented.