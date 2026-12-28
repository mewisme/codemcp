# OpenAI Secure MCP Tunnel

**Language:** English · [Tiếng Việt](../vi/connections/openai-tunnel.md).

CodeMCP can connect the machine's gateway to an OpenAI Secure MCP Tunnel so ChatGPT / OpenAI clients can call the
same MCP tools as local clients. The client is native Rust (`crates/openai-tunnel`); no external tunnel binary is
needed. Nothing is provisioned for you: you bring an existing tunnel ID and API key.

## Setup

1. Create a tunnel in your OpenAI account (see OpenAI's Secure MCP Tunnel documentation) and note the tunnel ID and an
   API key that may use it.
2. Run **CodeMCP: OpenAI Tunnel: Set ID and API Key…**. The ID is stored in the `codemcp.openai.tunnelId` setting; the
   key goes into the editor's secret storage and nowhere else.
3. **CodeMCP: OpenAI Tunnel: Test Connection** reconnects and reports `connected` or `credentials rejected`.
   `codemcp.openai.enabled` (or the Enable/Disable commands) turns the connection on and off. It is a user setting: a
   workspace's `.vscode/settings.json` cannot change it.

The status tree shows `connected`, `reconnecting` (with the coarse error kind and retry time), `credentials rejected`
or why the tunnel is not running.

## Behaviour

* The gateway owns the connection, so it survives window switches and uses the same dispatcher as the local listener.
  After you activate another workspace the client is told: its reads carry a notice, and its first call that changes
  something is returned once with `WorkspaceChanged`, without running.
  Windows only hand the key to the gateway over the authenticated local IPC; the gateway keeps it in memory and
  never writes it to disk, logs it or returns it in status. After a gateway restart the UI pushes it again.
* The tunnel can be connected with no active workspace: calls then fail with `NotActive`. Connecting never activates a
  project. Each call is bound to the workspace active when it is admitted; if the workspace changes while it runs
  the call fails and is never re-routed.
* Wire protocol `2026-08-25` (source pinned in `crates/openai-tunnel/fixtures/SOURCE.md`). `X-Tunnel-MCP-Server-Info`
  declares one `main` channel that is `stateless` (modern requests) with `proc_affinity` (legacy sessions live in the
  gateway). No optional capability (`wrong-cluster-v1`, `trace-context-v1`) is advertised because none is implemented.
* Deadlines: `response_timeout` runs from the monotonic receipt of the poll response; expired work is dropped without
  a response, a deadline passing mid-call cancels the call and its response. Malformed timeouts fall back to no
  deadline, as specified.
* Retries: polls and response POSTs back off with jitter and honour `Retry-After`; response POSTs repeat the same
  body; a `404` on a response POST is terminal. A request ID delivered again, also after a reconnect, is not executed
  twice while the gateway runs (a restarted gateway no longer knows it). A result the service refuses as too large or
  invalid is replaced by a small error saying that the call may have taken effect. At most eight calls run at once;
  cancellations and session ends are not held up by them.
* Redial: a tunnel that ends on its own is started again by the gateway, so **Reconnect** is never required to recover.
  `401`/`403` show `credentials rejected` (the key may be wrong or revoked), and the gateway keeps probing with the same
  key: the wait grows by 10 s per failed attempt (10 s, 20 s, 30 s, ...) up to 5 minutes and starts over after the tunnel
  has served for 30 s. Disable, clearing the key or saving new settings ends the probing at once.

## Verification status

Contract tests run against a scripted control-plane double and validate payloads against the vendored upstream OpenAPI
schemas. A run against the real OpenAI service needs your credentials and has not been performed in this repository.
