# Storage, upgrades and recovery

**Language:** English · [Tiếng Việt](../vi/reference/storage.md).

CodeMCP never writes its own state into your project. Everything lives in per-user locations owned by the extension.

| What | Where | Notes |
| --- | --- | --- |
| Coordination database, gateway endpoint files | per-user state directory: Windows `%LOCALAPPDATA%\CodeMCP\coordination`, macOS `~/Library/Application Support/CodeMCP/coordination`, Linux `$XDG_STATE_HOME/codemcp` (or `~/.local/state/codemcp`) | local disk only; owner-only permissions; `endpoint.json` (IPC token) and `mcp-endpoint.json` (local MCP URL and system bearer token; URL only once you [disable the system token](../connections/local-http.md#moving-off-the-system-token)) are rewritten on every gateway start |
| Memory | workspace extension storage (`globalStorage/.../memory/<workspace identity>.sqlite`) on the host where the project lives | one database per workspace identity |
| Chat tasks | extension storage on the workspace host (`.../agents/<workspace identity>.sqlite`) | history of chat tasks (prompt preview, state, untrusted reply text, privacy mode, attempts) |
| Managed agents | `managed-agents.db` in the state directory (agents, attempts, events, usage, checkpoints, session tombstones) and, under `managed/`, `config.json`, `backends/<id>.json` and `endpoints.json` ([configuration](configuration.md#managed-agent-settings)) | no model transcript is stored (a model API agent's conversation lives in memory only); API keys are never stored here (editor secret storage and gateway memory only) |
| Permission mode, account status | `permissions.json`, `accounts.json` in the state directory | the mode per workspace identity (default Ask for Approval); the sign-in status of each web backend's account, without any credential |
| Bearer tokens | `tokens.json` in the state directory: name, permissions, connections, expiry, revocation and last use of each [managed token](../connections/local-http.md#bearer-tokens), a hash of its secret (never the secret), whether the system token is still accepted and whether Bearer tokens are accepted at all | a damaged file refuses every token until you reset it |
| OAuth | `oauth/` under the state directory: `config.json` (settings, no secret) and `oauth.db` (clients, hashed tokens, grants) | present only when OAuth was enabled |
| Browser profiles | `browser-profiles/` under the state directory | Camoufox profiles: throw-away ones per private session (deleted when it closes), durable `tool-persisted` ones and the one shared `managed-agent` profile every provider signs in to (**Forget** removes only that account's sign-in cookies) |
| Change journal | memory of the workspace host, never on disk | per-line salted digests and authors of edits made through CodeMCP; dropped with the activation (see Security) |
| Stored command output | `globalStorage/.../scratch/artifacts/host-<random>/` on the workspace host, files `0600` in a `0700` directory | masked output of long runs; 8 MiB each, 64 MiB total, one hour, removed when the activation ends or the host closes; a directory of a crashed host is removed after 24 hours |
| Syntax parse cache | memory of the workspace host | at most 64 parses and about 64 MiB (estimate); reset with the activation |
| Telegram | `telegram.db` (SQLite, WAL) in the state directory: settings, paired accounts (numeric ids, display names, roles), per-account permissions and notification preferences, pairing sessions (SHA-256 hash of the code only), the poll cursor, a bounded outbox (sanitized summaries, at most 500 rows, removed after a day) and a bounded activity log | present only when Telegram was used; never holds the bot token, a pairing code or chat text; the bot token is in the editor's secret storage |
| Secrets (OpenAI key, Cloudflare tunnel token, Telegram bot token) | the editor's secret storage on the local UI host | never in settings, files or logs |
| Settings | the editor's settings (`codemcp.*`), machine scope for anything that is a path or credential reference | |

## Upgrades

- Every SQLite database carries `PRAGMA user_version`. Opening is idempotent: a fresh file is created, an up-to-date file is
  used as is (the tests reopen repeatedly).
- A database written by a **newer** version is refused with a clear error and **never rewritten or downgraded** (memory and
  agents; the coordination database likewise). Install the newer version or move the file aside.
- A database that belongs to another workspace identity is refused.
- A coordination database that is damaged is quarantined as `coordinator.db.corrupt-*` and replaced; activation generations
  are re-seeded far above any earlier value so stale requests can never match a new lease.
- An agent database that is damaged is reported as an error and left untouched (tested), so you decide what to do with the
  file; the memory database follows the same open path but a damaged file is not covered by a test. Backward compatibility within a schema version is kept; there is no automatic rollback of a migrated database, so
  back the file up before downgrading the extension.
- Extension components refuse to talk across versions or protocol revisions (a clear "incompatible" state in the UI and
  Diagnostics), and the gateway refuses clients of another version.

## Backup, export and import

- **Memory:** `CodeMCP: Manage Memory…` exports all memories to a JSON file you choose, imports such a file (entries are
  re-checked, credentials are skipped, entries arrive as unverified imports) and can adopt durable memories from another
  workspace's `memory.sqlite` (read-only access to the other file).
- **Skills** live in your repository or personal skill folders; they are ordinary files and are never modified by CodeMCP
  (no installer exists).
- **Agents** history is disposable; copy the SQLite file while the editor is closed if you want to keep it.
- A plain file copy of a database is consistent only while the editor is closed (SQLite WAL mode).

## New installation and recovery

1. Install the extension package and trust the workspace; nothing else is needed for local tools.
2. Tunnels: run `OpenAI Tunnel: Set ID and API Key…` or `Cloudflare: Set Named Tunnel Token…` (nothing else to install:
   the Cloudflare connector is built in). The local MCP HTTP endpoint is off until `codemcp.localHttp.enabled` is set. On a
   new machine these secrets must be entered again; they are not synced.
3. Lost or stale state: delete the state directory while the editor is closed. You lose nothing but the activation
   history. Deleting memory or agents files loses those entries only.
4. Revoking access: remove a credential with its `Remove…` command, disable the tunnel, or close all browser sessions;
   revoke a managed bearer token on the Bearer tokens tab. The system token is regenerated every time the gateway restarts
   (`Restart Gateway`); managed tokens survive restarts.
