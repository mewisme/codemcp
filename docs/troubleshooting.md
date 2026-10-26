# Troubleshooting

Start here:

```bash
cm status
cm health
cm doctor
cm config verify
cm transport openai status
cm logs -f
```

## Codex reports `codemcp: failed (0 tools)` for local HTTP

`codex mcp list` only confirms that an MCP URL is configured; it does not
confirm that the MCP `initialize` handshake succeeded. Codex's standard
Streamable HTTP client sends `POST /mcp` with JSON-RPC method `initialize`
before requesting `tools/list`. CodeMCP's managed HTTP listener must route
these standard requests to the Go MCP SDK while retaining its extended
`server/discover` protocol for callers using the `Mcp-Method` header.

Verify that Codex is using the intended local server and an up-to-date
CodeMCP runtime:

```bash
codex mcp list
codex mcp get codemcp --json
cm transport http status
```

For a loopback HTTP listener with authentication intentionally disabled,
Codex's URL should be `http://127.0.0.1:37421/mcp` when that is the active
port; no bearer-token environment variable is required. For authenticated
HTTP, configure Codex's `--bearer-token-env-var` using a securely provisioned
loopback credential. Do not use the Cloudflare or OpenAI tunnel credential.

Opening `/mcp` in a browser may return HTTP 405 for `GET`; this alone is not
an error. A `POST initialize` response of `404` with JSON-RPC `-32601 method
not found` indicates an older HTTP runtime that did not mount the standard MCP
handler. Rebuild/restart CodeMCP before retrying in a new Codex session.
`codex_apps.wsl` and the locally configured `codemcp` are separate tool
namespaces; a working connected app does not establish loopback MCP health.

If Codex lists CodeMCP tools but `fanout_turn`, `agent_spawn`, or
`project_context(plan_execution=true)` returns `trusted controller identity
required`, the local runtime may still use an older **stateless** SDK transport.
For Codex using MCP 2025-06-18, CodeMCP must provide a server-issued
`Mcp-Session-Id` and retain that identity across requests. Modern MCP
2026-07-28+ is sessionless and does not automatically gain controller authority.
Restart the current CodeMCP runtime and start a new Codex session. Never set controller identity using request `_meta`,
`clientInfo`, or a manually selected session ID. The HTTP and Cloudflare
session pools are independent; Cloudflare continues to require its own bearer
token on every request.
With `transports.http.security.allow_unauthenticated_loopback=true` and HTTP
auth disabled, **any process able to reach the local listener** can create an
MCP session and use controller-scoped orchestration within existing workspace
and approval limits. This is an explicit local-trust tradeoff, not Codex-only
pairing. To restrict controller access, enable HTTP bearer authentication and
configure Codex with the loopback credential; never reuse the Cloudflare token.

## Broken historical managed service keeps restarting

An old user-service definition may still reference an executable or launcher
removed by a later installation or a development rebuild. `cm restart`
and `cm down` operate on the **current** configuration root; neither removes
service definitions owned by another historical root.

On Linux, macOS, and Windows, preview verified CodeMCP-managed per-user service
definitions with an unusable executable or launcher. Linux also recognizes
systemd `203/EXEC` failures:

```bash
cm doctor --cleanup-services
cm doctor --cleanup-services --json
```

To remove **one** verified broken service definition:

```bash
cm doctor --cleanup-services --service-id "$VERIFIED_SERVICE_ID" --apply
```

Set `VERIFIED_SERVICE_ID` to the exact identifier from the preceding preview
before running the apply command. The preview is read-only. Cleanup requires
an explicit service ID, verifies
its embedded config-root hash and managed startup command, and rechecks the
native service manager's inactive state before removing the user unit or
scheduled task. Active, unverified, and current-runtime services are never
automatically deleted; configurations, logs, and healthy services are preserved.
System-scope services are not included in this cleanup operation.

## Tunnel enabled but not connected

Verify the tunnel ID, runtime key, **Tunnels Read + Use**, OpenAI organization/workspace associations, and outbound HTTPS. OpenAI reference: <https://developers.openai.com/api/docs/guides/secure-mcp-tunnels>.

For `tunnel_client_not_seen` (including the OpenAI 300-second message) or
`tunnel_client_not_connected`, capture diagnostics **before** restarting:

```bash
cm transport openai status --json
cm transport openai status --verbose
cm logs -f
```

`poll_last_attempt` records when the embedded SDK began a poll, while
`poll_last_success` records completed HTTP polls, including successful empty
polls. Failed polls also expose the latest structured `poll_error_code`,
`poll_http_status`, `poll_request_id`, consecutive failure count, and the start
of the failure interval. These observations reset when the tunnel starts a new
generation and are unavailable until the relevant events are observed. The
embedded SDK does not currently expose these health timestamps through its
public API, so CodeMCP derives them from the SDK's structured lifecycle logs;
future SDK logging changes may require updating this adapter.
Compare these timestamps in UTC with the error returned by OpenAI:

- If the last successful poll is old and attempts fail, check proxy/VPN idle
  timeouts, DNS, outbound HTTPS, and runtime key permissions. The SDK retries
  failed polls with backoff and can recover without restarting CodeMCP.
- If OpenAI reports the tunnel missing despite recent completed polls, preserve
  the timestamp, error code, request ID, and redacted logs for OpenAI support.
  A recent local success does not alone prove the server's session registry is
  correct.

Only use `cm service restart tunnel` when manual recovery is needed. Neither
the 300-second response nor a failed poll triggers an automatic hard restart.
CodeMCP requests a shorter **2-second wait for the initial poll** via a
loopback-only, per-generation HTTP adapter, then uses the SDK's normal
**30-second long-poll wait**. The adapter does not modify the SDK, consume
commands, change polling retries, or initiate additional tunnel restarts.
When the control plane accepts an initial short poll, startup readiness no
longer needs to wait for a full empty 30-second poll. Network failures and
server-side delays can still make readiness slower. Never include runtime keys
or other credentials in support reports.

## ChatGPT cannot see the tunnel

Platform tunnel permissions and ChatGPT developer-mode workspace access are separate. Ensure the tunnel is associated with the target ChatGPT workspace, not only a Platform organization.

## Workspace path rejected

```bash
cm workspace list
cm workspace show ws_...
```

Register the project explicitly instead of widening access unnecessarily.

## Managed child appears stuck or retries repeatedly

Inspect the agent's recovery state and attempt generation through the operator
UI or managed-agent tools, then verify `cm status`, `cm doctor`, and
`cm logs -f`. A child which has not finished `agent_claim` within the
default 2-minute token lifetime is retried, even if its browser is already
idle. For a claimed working child, the normal no-tool-response timeout is
10 minutes with no in-flight tool calls. Verified ChatGPT Web generating/tool
activity may extend that window to a hard limit of 30 minutes, but a stale
browser tab or a frozen generating indicator cannot extend it indefinitely.
A replacement may have a new tab while the previous attempt's browser or
Desktop WebSurface is still being cleaned up.

Recovery carries only a bounded checkpoint and server-observed progress
facts, not the old browser conversation or hidden reasoning. Check current
workspace files, Git state, and process results before retrying an operation.
Repeated physical cleanup failures can reach the independent orphan ceiling,
temporarily delaying further replacements; do not reuse the old claimed
session. See [Managed agents and recovery](managed-agents.md).

## Telegram token change failed

Token changes reconcile the running runtime. On failure, CodeMCP attempts to restore the prior credential and reports rollback/reconciliation status.

```bash
cm telegram token status
cm status
cm logs -f
```

## Generic MCP HTTP fails

```bash
cm mcp http --help
```

Base is the direct-transport default. Use `--profile openai` only when the client needs the OpenAI projection. Protected HTTP still requires configured MCP authentication.

## Clean source checkout does not build

```bash
make bootstrap
make build
```

The Go binary embeds only Telegram Mini App frontend assets. The Desktop UI is built separately for Tauri. Canonical `make check`, `make test`, and `make test-race` build the Mini App first.

## Package-managed install does not self-upgrade

Homebrew, Scoop, Debian, and RPM remain package-manager-owned. Use that package manager's update flow. `cm upgrade` is for managed-direct ownership.
