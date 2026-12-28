# Storage, upgrades and recovery

**Language:** English · [Tiếng Việt](../vi/reference/storage.md).

CodeMCP never writes its own state into your project. Everything lives in per-user locations owned by the extension.

| What | Where | Notes |
| --- | --- | --- |
| Coordination database, gateway endpoint files | per-user state directory: Windows `%LOCALAPPDATA%\CodeMCP\coordination`, macOS `~/Library/Application Support/CodeMCP/coordination`, Linux `$XDG_STATE_HOME/codemcp` (or `~/.local/state/codemcp`) | local disk only; owner-only permissions; `endpoint.json` (IPC token) and `mcp-endpoint.json` (local MCP URL and system bearer token; URL only once you [disable the system token](../connections/local-http.md#moving-off-the-system-token)) are rewritten on every gateway start |
| Memory | workspace extension storage (`globalStorage/.../memory/<workspace identity>.sqlite`) on the host where the project lives | one database per workspace identity |
| Model endpoints and routing | `model-api/endpoints.json` in the state directory ([configuration](configuration.md#subagent-settings)) | no secret: API keys and header values are in the editor's secret storage and the gateway's memory only |
| Subagent settings | `subagent/config.json` in the state directory | on or off, scope ceiling, budget, runs at once, denied paths |
| Subagent runs | memory of the gateway, never on disk | forgotten when the gateway restarts, results included |
| Permission mode | `permissions.json` in the state directory | the mode per workspace identity (default Ask for Approval) |
| Bearer tokens | `tokens.json` in the state directory: name, permissions, connections, expiry, revocation and last use of each [managed token](../connections/local-http.md#bearer-tokens), a hash of its secret (never the secret), whether the system token is still accepted and whether Bearer tokens are accepted at all | a damaged file refuses every token until you reset it |
| OAuth | `oauth/` under the state directory: `config.json` (settings, no secret) and `oauth.db` (clients, hashed tokens, grants) | present only when OAuth was enabled |
| Browser profiles | `browser-profiles/` under the state directory | Camoufox profiles: throw-away ones per private session (deleted when it closes) and durable `tool-persisted` ones, with the cookies and sign-ins of the sites you use in them |
| Browser files | `browser-artifacts/` under the state directory | `uploads` and `cookies` hold files you put there for the browser tools; `exports` holds exported storage states (cookies and storage values) and HAR files |
| Call history | `trace/` under the state directory: `trace.db` and `trace-payload.db` | every tool call, with its masked input and result unless capture is metadata only ([Activity](../guides/activity-and-call-history.md)); in a remote window it is on the remote host |
| Tool list mode | `mcp-mode` in the state directory | which form of the tool list MCP clients get |
| Tool lists of clients | `client-catalogs.json` in the state directory | which tool list each client last fetched, for the reminder to refresh a connector |
| Upstream servers | `capability-trust.json`, `capability-profiles.json` and `capability-servers/` in the state directory | digests of the server definitions you trusted, the chosen capability profiles, and the working directories of user-level stdio servers |
| Workspace switch | `workspace-switch.json` in the state directory | the clients that still have to be told that the active workspace was switched |
| Plan mode | `plan-sessions.json` in the state directory | the MCP sessions that are in plan mode |
| Work plans | `globalStorage/.../plans/<workspace identity>.sqlite` on the workspace host | one database per workspace identity |
| Downloaded programs | `globalStorage/.../assets/` (Bun, Python), `browser/` (Camoufox) and `grammars/` on the workspace host | downloaded again when needed ([Runtimes & Assets](../guides/runtimes-and-assets.md)) |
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
  the coordination database). Update the extension, then reload the window. For the coordination database the sidebar, the
  status bar, the activity panel and Diagnostics say **Update CodeMCP** (`schema_newer`), and CodeMCP stops trying until you
  choose **Try again** or reload.
- A database that belongs to another workspace identity is refused.
- A coordination database that is damaged is quarantined as `coordinator.db.corrupt-*` and replaced; activation generations
  are re-seeded far above any earlier value so stale requests can never match a new lease.
- A memory database that is damaged is reported as an error and left untouched, so you decide what to do with the file (this
  case is not covered by a test). Backward compatibility within a schema version is kept; there is no automatic rollback of a migrated database, so
  back the file up before downgrading the extension.
- Extension components refuse to talk across versions or protocol revisions (the UI and Diagnostics show the
  connection as failed and say why), and the gateway refuses clients of another version.

### Model endpoints of earlier releases

Earlier releases kept model endpoints and agent settings under `managed/` in the state directory, and the history of their
agents in `managed-agents.db`. On its first start, this version takes over the model endpoints, the routing and the settings that
still apply, and writes them to `model-api/endpoints.json` and `subagent/config.json`. Your keys stay in the editor's secret
storage under the same names.

The old files are left on disk unchanged and are not used after that first start. You may delete `managed/` and
`managed-agents.db` by hand once the new version works.

> [!WARNING]
> Do not delete `managed/endpoints.json` before the first start of the new version: your endpoints and routing would be lost.

### Chat task databases of earlier releases

Earlier releases kept one chat task database per workspace, `agents/<workspace identity>.sqlite` in the extension's global storage on
the workspace host. These files stay on disk and are not opened any more. You may delete them by hand.

### Signed-in browser profile of earlier releases

Earlier releases could sign in to ChatGPT and Gemini in one shared browser profile, `browser-profiles/auth/managed-agents` in the
state directory, and kept the status of those accounts in `accounts.json`. Both are left on disk and are not used any more, and no
tool can open that profile. **The profile still holds sign-in cookies.** CodeMCP does not delete it on its own. To remove it, open
**Control Center → Browser → Profiles** and delete the **Sign-in profile of an earlier version**. It asks first, is refused while a
browser has the profile open, and removes the folder with the saved ChatGPT and Gemini sign-ins. `accounts.json` may be deleted by hand.

### Damaged or newer settings

If the model endpoint or subagent settings are damaged, or were written by a newer version, CodeMCP does not replace them with
defaults. Model APIs are unavailable and the Subagent page says why, until you repair or restore the file, or install the
newer version.

## Backup, export and import

- **Memory:** `CodeMCP: Manage Memory…` exports all memories to a JSON file you choose, imports such a file (entries are
  re-checked, credentials are skipped, entries arrive as unverified imports) and can adopt durable memories from another
  workspace's `memory.sqlite` (read-only access to the other file).
- **Skills** live in your repository or personal skill folders; they are ordinary files and are never modified by CodeMCP
  (no installer exists).
- **Model endpoints:** copy `model-api/endpoints.json` while the editor is closed. It holds no keys.
- A plain file copy of a database is consistent only while the editor is closed (SQLite WAL mode).

## New installation and recovery

1. Install the extension package and trust the workspace; nothing else is needed for local tools.
2. Tunnels: run `OpenAI Tunnel: Set ID and API Key…` or `Cloudflare: Set Named Tunnel Token…` (nothing else to install:
   the Cloudflare connector is built in). The local MCP HTTP endpoint is off until `codemcp.localHttp.enabled` is set. On a
   new machine these secrets must be entered again; they are not synced.
3. Damaged or stale coordination state: close every editor window on that host, then move `coordinator.db`, `coordinator.db-wal` and
   `coordinator.db-shm` out of the state directory. Only these files hold the coordination state. You lose the activation history, the
   record of finished calls that stops a repeated call from running twice, and the block that an operation of unknown outcome puts on
   the workspace, so check first whether that operation took effect.

   Do **not** delete the whole state directory for this. That also deletes, on that host:
   - every managed bearer token, and all OAuth settings, clients and grants, so each client has to be connected again;
   - the saved browser profiles with their cookies and sign-ins, and the files in `browser-artifacts/`;
   - the permission mode of every workspace (back to Ask for Approval);
   - the Telegram settings and paired accounts;
   - the model endpoints and routing, and the subagent settings;
   - the call history and its capture settings;
   - the trusted upstream server definitions, the capability profile choices and the tool list mode.

   Secrets in the editor's secret storage, memory and work plans are not in that directory. Deleting memory files loses those entries only.
4. Revoking access: remove a credential with its `Remove…` command, disable the tunnel, or close all browser sessions;
   revoke a managed bearer token on the Bearer tokens tab. The system token is regenerated every time the gateway restarts
   (`Restart Gateway`); managed tokens survive restarts.

## Uninstalling

Uninstalling the extension removes the program only. Its data stays on disk: the state directory and the extension's global storage (both in the table above), with browser profiles and their sign-ins, the call history and downloaded programs (Camoufox alone is about 2.6 GB). Keys and tokens stay in the editor's secret storage.

To delete the data, run **CodeMCP: Delete Local Data** before you uninstall. It names the two folders and asks first. It then stops CodeMCP in the window, deletes both folders and removes the saved keys and tokens. Your projects and editor settings are not touched.

- It is refused while another editor window uses CodeMCP on that machine, and when `CODEMCP_STATE_DIR` is set: delete the folders by hand then.
- A file that is still in use is left and named in the result, on Windows for example the copy of CodeMCP's native module. Delete it after closing the editor.
- It works on the host where the window's extension runs. In a Remote window that is the remote machine, and each editor and profile has its own global storage.
- Uninstall before you reload the window, or CodeMCP creates new data.

If the extension is already gone, close every editor window and delete the two folders by hand. The global storage folder is `User/globalStorage/mewisme.codemcp` in the editor's data directory (Windows: `%APPDATA%\Code\User\globalStorage\mewisme.codemcp`).
