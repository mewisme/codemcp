# Protocol feasibility report

Sources read on the audit date (re-verify at implementation time; upstream moves quickly):

| Source | Revision observed |
| --- | --- |
| MCP specification `2026-07-28` (`basic`, `basic/lifecycle`, `basic/transports`, Tasks overview) | modelcontextprotocol.io, current |
| Rust SDK `rmcp` | crates.io **3.12.1**, tag `rmcp-v3.12.1` published 2026-12-02 |
| OpenAI tunnel client `docs/protocol.md` | `openai/tunnel-client` @ `91e5137351889b89c0c0d4d64cbdfb8f8d65bd5e` (2026-12-03); `openapi.json` is the machine contract |
| Cloudflare Quick Tunnels doc; `cloudflared` | docs dated 2026-12-03; `cloudflared` **2026.12.0** (Apache-2.0) |

## MCP `2026-07-28` and `rmcp`

* Modern era is **stateless**: every request carries `_meta.io.modelcontextprotocol/*` (protocol version, client
  capabilities). `server/discover` is mandatory on the server but optional for clients. Unsupported version →
  JSON-RPC error `-32022` with `data.supported` / `data.requested`.
* Legacy era (`2025-11-25` and earlier) opens with `initialize`. A dual-era server selects behaviour **per opening
  request**: modern `_meta` ⇒ stateless; `initialize` ⇒ legacy session. Legacy clients cannot fall forward, so the
  gateway must stay dual-era.
* Streamable HTTP mirrors metadata into headers (`MCP-Protocol-Version`); body is the source of truth; mismatches are
  rejected. Cancellation = closing the request stream (HTTP) / `notifications/cancelled` (stdio).
* Tasks extension `io.modelcontextprotocol/tasks`: negotiated **per request** (client declares it in request
  capabilities; server declares it in `server/discover`). Server decides per request whether to return a
  `CreateTaskResult` (`resultType: "task"`, durable `taskId` created *before* returning). Methods: `tasks/get`,
  `tasks/update`, `tasks/cancel` (no `tasks/wait`). Statuses: `working`, `input_required`, `completed`, `failed`,
  `cancelled`. Notifications via `subscriptions/listen` are opt-in.
* `rmcp` 3.12.1 README states it implements stable `2026-07-28` and stays compatible with `2025-11-25` and earlier;
  `ProtocolVersion` constants cover 2024-11-05 … 2026-07-28; discover lifecycle (`ClientLifecycleMode::Discover`),
  tasks, subscriptions and MRTR are documented. **Decision:** adopt `rmcp` for the protocol engine, pin the exact
  version, and gate every advertised feature on a passing conformance test in Phase 3 — README claims are not
  evidence. Gaps found in Phase 3 get a thin, tested compatibility adapter (no second protocol).

## OpenAI Secure MCP Tunnel (wire protocol)

Endpoints (plural paths only): `GET /v1/tunnels/{id}` (metadata), `GET …/cloudflare/runtime` (not used by this
product), `GET …/poll?limit≤25&timeout_ms`, `POST …/response`.

* Headers: `Authorization: Bearer`, `X-Tunnel-Client-Name/Version`, `X-Tunnel-Client-Capabilities`
  (only implemented capabilities; first defined: `wrong-cluster-v1`; `trace-context-v1` only with tracing),
  `X-Tunnel-Client-Wire-Protocol-Version: 2026-08-25` (distinct from MCP version), `X-Tunnel-MCP-Server-Info` (v1 or
  v2 JSON; v2 adds `stateless`), `X-Tunnel-Client-Instance-Id`, `X-Tunnel-Shard-Token` on responses **only** (never in
  body).
* Poll: `204` idle; `200` → `{commands:[{request_id, shard_token, command_type, channel?, created_at,
  response_timeout?, headers, jsonrpc|…}]}`. Process **all** commands even if more than `limit`. Record a monotonic
  receipt time before decoding; `deadline = receipt + response_timeout`; expired ⇒ drop silently (no response);
  malformed `response_timeout` ⇒ legacy no-deadline (fail open); `0s` ⇒ immediately expired.
* `command_type`: `jsonrpc` and `session_termination`; dispatch on the discriminator; unknown types are logged and
  skipped.
* Response: `request_id`, `channel`, `resp_json`, `resp_headers` (allowlist: `Content-Type`, `Mcp-Session-Id`,
  `Mcp-Protocol-Version`, `Last-Event-ID`, `Access-Control-Expose-Headers`, `WWW-Authenticate`), `resp_code`,
  `resp_type` ∈ {`jsonrpc_response`, `jsonrpc_notify`, `notify_ack`, `session_termination_response`}; optional
  `resp_timing`. Preserve MCP error codes (`-32003`, `-32004`, `-32022`); synthesize `-32603` with bounded
  `error.data.tunnel_failure` only when no valid MCP error exists.
* Retries: polls retry network/429/5xx with backoff+jitter; terminal POSTs retry network/408/429/502/503/504 with the
  identical body; notification POSTs retry only 429/pre-write failures; **401/403 stop**; POST `404` = terminal
  (already fulfilled), never replay MCP work. `Retry-After` is a minimum delay, capped, never past the deadline.
* Contract tests (Phase 4) will vendor the OpenAPI document by commit and assert fixtures against it.

## Cloudflare

* Quick Tunnels (`trycloudflare.com`): no account, **no SSE**, ≤200 in-flight requests, no uptime guarantee, hostname
  changes per run, "anyone with the URL" access; `--allowed-mail` (cloudflared ≥ 2026.9.2) requires an interactive
  browser, so it does not protect non-interactive MCP clients.
* Rust options on crates.io are young third-party crates (`cloudflared` 0.0.3, `libcfd` 0.3.1,
  `cloudflare-quick-tunnel` 0.3.1, `nexo-tunnel-quick`); none are official. **Decision (provisional):**
  `managed-cloudflared` for Named and Quick; native Rust stays `native-experimental` behind a Phase 5 spike with
  explicit parity tests. Official `cloudflared` is Apache-2.0, release 2026.12.0.
* Edge identity ≠ origin authorization: the origin must verify Cloudflare Access JWTs (signature via JWKS,
  issuer, audience, expiry, key rotation) — Phase 5.
