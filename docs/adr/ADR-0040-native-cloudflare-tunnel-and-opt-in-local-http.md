# ADR-0040 — Embedded Cloudflare tunnel connector, in-memory ingress and opt-in local HTTP

Status: accepted. Supersedes the Cloudflare half of ADR-0007 (managed `cloudflared`).

## Context

Named and Quick Tunnels ran an official `cloudflared` the user had to install, pin and point a setting at. Each tunnel also
needed a loopback origin listener on a fixed port (Named) or an ephemeral port (Quick) that the child forwarded to. That
meant an external executable with a secret in its environment, a port that any local program could dial (the gateway
re-authenticated every request because network position proved nothing), and an always-on loopback MCP listener. The
Go project `mewisme/cf-tunnel` showed that the Edge protocol can be served by an in-process handler (`Token + Handler`)
without any origin address.

## Decision

1. **A reusable crate, `crates/cf-tunnel` (`codemcp-cf-tunnel`)** is a pure-Rust client of the Cloudflare tunnel Edge
   protocol: connector-token parsing, QUIC (`quinn`, rustls TLS 1.3, ALPN `argotunnel`, SNI `quic.cftunnel.com`, only the
   Cloudflare tunnel roots as trust anchors), Edge discovery (SRV over DNS-over-HTTPS, two regional hostnames as
   fallback), Cap'n Proto control RPC (`capnp-rpc`, schema in `crates/cf-tunnel/schema`, generated code committed) for
   registration and for the Edge-initiated `ConfigurationManager`, per-request data streams, bounded buffers,
   cancellation, jittered exponential reconnect and a typed lifecycle state machine. It has no binary, never spawns a
   process (a test scans the sources) and never listens on or dials a socket other than the outbound Edge connection.
2. **Portless ingress.** The crate hands each routed HTTP request to an injected `TunnelHttpHandler`
   (`Request<Bytes>` → `Response<Bytes>`). The Dashboard's service address is validated as metadata and then discarded:
   an HTTP(S)/WebSocket service selects the handler, `http_status:N` answers locally, everything else (TCP, SSH, RDP,
   Unix sockets, bastion, private-network routes) rejects the whole configuration atomically and keeps the last good one.
   Before the first valid configuration every request is answered 503; stale versions are ignored; WebSocket upgrades and
   raw TCP streams are refused. Rule matching follows the reference connector (first match, last rule is the catch-all,
   path regex), on a percent-decoded path with dot segments and encoded separators refused.
3. **The gateway serves routers in memory.** `crates/gateway/src/tunnel_http.rs` runs an axum `Router` as a
   `tower::Service` per request. A host-keyed table is the only thing that selects an authentication scheme:
   * Named, `authMode: access`: the Access-verified router (`Cf-Access-Jwt-Assertion`, allow-list, scopes, Host/Origin).
   * Named, `authMode: oauth`: the existing OAuth origin router, looked up per request (so stopping or reconfiguring OAuth
     takes effect immediately), only for OAuth's own https public host.
   * Quick: the bearer-token, read-only router, only for the hostname the API assigned.
   Unknown hosts get 403 before any router runs. Nothing a request carries can switch schemes and there is no fallback
   between Access, OAuth and bearer. The connector token authenticates the connector to Cloudflare and never a caller.
4. **Local MCP HTTP is a separate, default-off service** (`crates/gateway/src/local_http.rs`). Off means no socket, no
   token and no `mcp-endpoint.json` (a stale one is deleted at start). `localhttp.configure {enabled}` toggles it hot:
   enable binds loopback with a fresh bearer and writes the descriptor atomically (failure leaves nothing running);
   disable deletes the descriptor, closes the listener, refuses requests on connections that outlive it, and revokes the
   sessions it authenticated; re-enable rotates the token. The owner's preference is the machine-scoped editor setting
   `codemcp.localHttp.enabled`, applied by the extension whenever it attaches; the gateway itself starts off. IPC, the
   OpenAI tunnel, the Cloudflare tunnels and the OAuth origin are untouched by a toggle.
5. **QUIC only.** Cloudflare's HTTP/2 fallback is not implemented. When UDP to the Edge is blocked the tunnel reports
   `retrying` with a sanitized reason (for example "edge handshake timed out (UDP may be blocked)"), never `ready` and
   never a usable route; one connection per tunnel (the reference Quick/managed handler also runs one).

## Provenance and licence

The wire protocol, stream framing, registration RPC schema and ingress semantics are reimplemented from Cloudflare's
Apache-2.0 `cloudflared` (as reduced in `mewisme/cf-tunnel` at the `cloudflared` 2026.9.1 base with the 2026.10.x
selective backports). `crates/cf-tunnel/schema/*.capnp` are copies of its schemas with the Go annotations removed, and
`cloudflare-edge-roots.pem` is its published tunnel trust-anchor bundle. Attribution is in `THIRD_PARTY_NOTICES.md` and
`docs/audit/upstream-sources.md`. The Rust code is original MIT code.

## Consequences

* No executable to install, pin or ship; the old `cloudflaredPath`, `cloudflaredSha256` and `originPort` settings are
  deprecated no-ops that are never sent to the gateway. A stored connector token keeps working unchanged.
* Status distinguishes edge-registered from route-ready (`waiting_for_remote_config`).
* The automated tests run against a labelled mock Edge (`codemcp_cf_tunnel::mock_edge`) that proves self-consistency only.
  Compatibility was checked live once, for a Quick Tunnel (registration, serving, teardown; `docs/cloudflare.md`), which also
  found a bug the mock could not. The Edge-pushed configuration path of a Named Tunnel (and with it the real hostname
  routing) has **not** run against the real Edge: it needs a non-production tunnel token. Other unknown real-Edge behaviour
  (version gating of the reported connector version, the local-configuration document) can only show up in live runs.
* A hard-killed gateway no longer leaves a `cloudflared` process behind: there is none.
* Reconfiguring a Named Tunnel brings the replacement connector up before the old one is retired; a replacement the Edge
  refuses leaves the running tunnel in place and returns the error.

## Alternatives

Keep managed `cloudflared` (external binary, origin port, secret in a child environment). Port the Go supervisor wholesale
(large, unaudited derivative surface). HTTP/2-only transport (needs the `h2mux`-style session layer and still needs the
same registration RPC). A shared sidecar process (explicitly rejected: no sidecar).
