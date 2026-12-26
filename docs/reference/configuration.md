# Configuration reference

**Language:** English · [Tiếng Việt](../vi/reference/configuration.md).

CodeMCP is configured from the editor: the **Control Center → Settings** page edits every active `codemcp.*` setting
([ui.md](../guides/editor-ui.md)), commands handle secrets, and a few environment variables tune the gateway for tests and CI. Settings are
declared in `extensions/codemcp/package.json`; this page is checked against that file.

Secrets (OpenAI API key, Cloudflare tunnel token) are **never** settings: they are entered through commands and kept in the
editor's secret storage ([storage.md](storage.md)).

## Settings

Machine scope means the value is read from user (machine) settings and is not taken from a workspace's `.vscode/settings.json`.

| Setting | Type | Default | Scope | Purpose |
| --- | --- | --- | --- | --- |
| `codemcp.language` | `auto` \| `en` \| `vi` | `auto` | application | Language of CodeMCP's own pages and messages. `auto` follows the VS Code display language. Command and setting names always follow VS Code; open pages change when reopened |
| `codemcp.approvals.notifyWhenUnfocused` | boolean | `true` | machine | Show a system notification when an approval or access request has been waiting for 3 seconds and this window is in the background. It says only that something is waiting. On the Settings page it is **Notifications outside VS Code** |
| `codemcp.approvals.timeoutSeconds` | number | `120` | machine | Seconds an approval prompt may stay unanswered before it counts as a denial. Applies when the gateway next starts |
| `codemcp.mcp.mode` | `code` \| `direct` | `code` | machine | Public MCP tool surface: `code` offers `search`, `execute` and `approval_wait`, `direct` every native tool. Clients must reconnect to refresh tools and instructions ([MCP modes](mcp-modes.md)) |
| `codemcp.localHttp.enabled` | boolean | `false` | machine | Loopback, bearer-protected MCP endpoint. Off means no listening socket, no token and no `mcp-endpoint.json` ([mcp.md](../connections/local-http.md)) |
| `codemcp.openai.enabled` | boolean | `false` | window | Connect to your OpenAI Secure MCP Tunnel ([openai-tunnel.md](../connections/openai-tunnel.md)) |
| `codemcp.openai.tunnelId` | string | `""` | machine | Tunnel ID (not secret) |
| `codemcp.cloudflare.named.enabled` | boolean | `false` | machine | Connect as your Named Tunnel ([cloudflare.md](../connections/cloudflare.md)) |
| `codemcp.cloudflare.named.hostname` | string | `""` | machine | Public hostname of the Named Tunnel route |
| `codemcp.cloudflare.named.authMode` | `access` \| `oauth` | `access` | machine | Who may call through the Named Tunnel. `oauth` publishes the OAuth origin and ignores the Access settings ([oauth.md](../connections/oauth.md)) |
| `codemcp.cloudflare.named.teamDomain` | string | `""` | machine | Cloudflare Access team domain (`<team>.cloudflareaccess.com`) |
| `codemcp.cloudflare.named.audience` | string | `""` | machine | Audience (AUD) tag of the Access application |
| `codemcp.cloudflare.named.allowedCallers` | string[] | `[]` | machine | Emails or service-token client IDs allowed to call tools. An empty list denies everyone |
| `codemcp.cloudflare.named.scopes` | string[] | `["read"]` | machine | Tool categories exposed through the Named Tunnel |
| `codemcp.cloudflare.named.allowedOrigins` | string[] | `[]` | machine | Browser origins allowed to call the tunnel besides its own hostname |
| `codemcp.browser.privateMode` | `headless` \| `headed` | `headless` | machine | The mode a private Camoufox session starts in when the tool names none. A session that is open keeps its mode |
| `codemcp.browser.agentMode` | `headless` \| `headed` | `headless` | machine | The mode the browser profiles of the agent backends (ChatGPT Web, Gemini Web) work in. A browser that is already running keeps its mode until it closes; signing in is always a visible window |
| `codemcp.providers.verifyInContext` | boolean | `true` | machine | Let **Check** read, inside your own sign-in tab, only whether the chat composer is visible (no page text, cookies or tokens) |
| `codemcp.assets.autoDownload` | boolean | `true` | machine | Download runtime programs CodeMCP needs (Bun, from the official `oven-sh/bun` release) into private extension storage in the background after startup, each checked against the SHA-256 GitHub publishes for it. Off: nothing is downloaded automatically; installed versions keep working |
| `codemcp.assets.updateCheckIntervalHours` | integer 1–720 | `24` | machine | How many hours a looked-up latest release of a downloaded program is trusted before GitHub is asked again (latest channel only) |
| `codemcp.eval.bun.enabled` | boolean | `true` | machine | Allow `execute` to run JavaScript and TypeScript in a Bun kernel. Off stops Bun kernels and any Bun download ([runtimes-and-assets.md](../guides/runtimes-and-assets.md)) |
| `codemcp.eval.bun.releaseChannel` | `latest` \| `pinned` \| `installed` | `latest` | machine | `latest`: the newest official release; `pinned`: exactly `codemcp.eval.bun.version`; `installed`: never download |
| `codemcp.eval.bun.version` | string | `""` | machine | The exact Bun release for the pinned channel (`1.2.3`, `v1.2.3` or `bun-v1.2.3`) |
| `codemcp.eval.python.enabled` | boolean | `true` | machine | Allow `execute` to run Python. Off stops Python kernels. On a machine with no usable Python, CodeMCP downloads one |
| `codemcp.eval.python.interpreter` | string | `""` | machine | Full path of the Python to use; empty finds one automatically. When set it is the only candidate and is checked when Python is used |
| `codemcp.ast.downloadGrammars` | boolean | `true` | machine | Allow `ast_grammar_install` (after approval) to download a pinned WebAssembly grammar ([tools.md](tools.md)) |
| `codemcp.problems.hover` | boolean | `true` | machine | Add a "Copy prompt for CodeMCP" link to the hover of errors and warnings ([Problem prompts](../guides/editor-ui.md#problem-prompts)) |
| `codemcp.logs.enabled` | boolean | `true` | machine | Keep a masked log of the output (and, with `codemcp.logs.logInput`, the input) of each command, process, test run and `execute` cell, so you can open it in the editor ([permissions-and-operations.md](../guides/permissions-and-operations.md#execution-logs)). Off stops new logs; existing ones stay until cleared or expired. Never given to AI tools |
| `codemcp.logs.autoCleanup` | boolean | `true` | machine | Remove the log of a finished run on its own once its retention time has passed (checked every minute). Off: finished logs stay until cleared; only the count and size limits remove older ones. Clearing by hand always works |
| `codemcp.logs.retentionHours` | integer 1–168 | `24` | machine | Hours the log of a finished run is kept. The log of a run that is still going is never removed |
| `codemcp.logs.logInput` | boolean | `false` | machine | Also store the input of each run (command text, `execute` cell source) in its log. Off: a log holds only a note that input is not recorded. On: known secrets are masked and values of options such as `--password`, `--token`, `-p=`, `Authorization` headers and credentials in URLs are hidden; this is a best-effort filter, not a guarantee |

### Deprecated and ignored

`codemcp.cloudflare.cloudflaredPath`, `codemcp.cloudflare.cloudflaredSha256` and `codemcp.cloudflare.named.originPort` have no
effect: the Cloudflare connector is embedded in the gateway, so there is nothing to install and no local port. A previously
stored Named tunnel token keeps working.

### Permission mode

The permission mode (Read Only, Ask for Approval, Auto Execute, Trusted Workspace, Full Control) is not a `codemcp.*` setting. Set
it with **CodeMCP: Set Permission Mode…** or Control Center → Permissions; **Reset Permission Mode to Ask for Approval** returns to Ask for
Approval ([operations.md](../guides/permissions-and-operations.md)).

## Environment variables

Read by the gateway at start. They exist mainly for tests, CI and diagnostics; the extension supplies the normal values.

| Variable | Default | Effect |
| --- | --- | --- |
| `CODEMCP_STATE_DIR` | per-user state directory ([storage.md](storage.md)) | Where the coordination database, endpoint files and browser profiles live. Use a separate directory for each test gateway: one gateway owns a state directory (a second one exits `Busy`) |
| `CODEMCP_LOCAL_HTTP` | unset (off) | `1` or `true` starts with the local MCP endpoint enabled |
| `CODEMCP_MCP_PORT` | `0` (random) | Port for the local MCP endpoint |
| `CODEMCP_MCP_MODE` | unset | `code` or `direct` forces the MCP mode a gateway starts in, over the saved choice. For CI and tests |
| `CODEMCP_APPROVAL_TIMEOUT_MS` | `120000` | Approval timeout of a client that cannot use `approval_wait` (clamped to 50 ms – 600000 ms) |
| `CODEMCP_APPROVAL_INLINE_MS` | `20000` | How long a request waits for the owner before it returns `pending_approval` (same limits) |
| `CODEMCP_APPROVAL_TICKET_TTL_MS` | `600000` | How long a prompt stays open for a client that can use `approval_wait`, and a request to move a connection (same limits) |
| `CODEMCP_TRANSFER_DEADLINE_MS` | `10000` | How long a workspace handoff waits for effectful calls to finish (same clamp) |
| `CODEMCP_HOLDER_GRACE_MS` | `15000` | Grace period before a disconnected holder loses the lease (same clamp) |
| `CODEMCP_OPENAI_BASE_URL` | `https://api.openai.com` | OpenAI API base URL (tests point it at a local double) |
| `CODEMCP_BROWSER_HEADLESS` | unset | `1` or `true`: the host has no display (tests, servers); every Camoufox window opens headless |

Opt-in test switches: `CODEMCP_NET_TESTS=1` (grammar downloads), `CODEMCP_BENCH=1` (benchmarks) and `CODEMCP_LIVE_QUICK_TUNNEL=1` (a real
Quick Tunnel, see [cloudflare.md](../connections/cloudflare.md)). See [building and testing](../development/building-and-testing.md#test-layers).

## Managed agent settings

Managed agents ([guide](../guides/chat-tasks-and-managed-agents.md)) are configured by the owner on the Control Center page **Agent
backends** ([guide](../guides/agent-backends.md)), not in VS Code settings. The values live in non-secret files in the gateway's state
directory, under `managed/`, and are changed by owner-only gateway requests (never MCP tools): `managed.configure`, `managed.check`,
`managed.endpoint.*` and `managed.routing.set`. Every backend is optional and off by default.

`managed/config.json` (version 2), changed with `managed.configure {patch: {...}}`:

| Key | Default | Effect |
| --- | --- | --- |
| `fanoutMode` | `auto` | How eagerly `agent_fanout` suggests splitting work: `off`, `auto`, `conservative` or `aggressive` |
| `maxAgents` | `4` | Agents running at once across all backends (1-4) |
| `routingOrder` | `[]` | Backend ids in the order they are tried; backends not listed are never chosen automatically (an empty list means every backend, in registration order). At most 16 |
| `routingSpillover` | `false` | An unattended spawn that names a backend may move on to the other enabled backends of the order. Off: naming a backend means that backend |
| `claimGuard` | `true` | While an agent waits for its claim, effectful calls of sessions bound to no agent ask the owner in Auto Execute and Trusted Workspace as well; Full Control never asks |
| `pathDeny` | `[]` | Gitignore-style patterns, relative to the workspace root, that no managed agent may read or write whatever its policy says. At most 64 |

`managed/backends/<id>.json`, one per backend, changed with `managed.configure {backend: "<id>", patch: {...}}` (a patch is checked as a
whole and applied or refused as a whole):

| Backend | Keys |
| --- | --- |
| `chatgpt-web`, `gemini-web` | `enabled` (needs `acknowledgeTerms: true` in the same patch; the time is stored as `termsAcknowledgedMs`), `connectorName` (default `CodeMCP` for `gemini-web`, none for `chatgpt-web`), `maxAgents` (1-4, default 2), `responseGraceMs`, `noCompletionGraceMs` |
| `model-api` | `enabled` (no acknowledgement), `scopeCeiling` (a list of `read`, `write`, `execute`, `network`; default `["read"]`; `control` is refused), `budget` (`maxTurns` 30, `maxToolCalls` 100, `maxTokens` 1 000 000, `maxWallSeconds` 1200 by default; hard limits 500, 2000, 50 000 000 and 21600) |

`managed/endpoints.json` (non-secret, changed with `managed.endpoint.upsert`, `.remove`, `.setHeader`, `.clearHeader`,
`managed.template.upsert`, `.template.remove` and `managed.routing.set`; strict, unknown keys are refused). Files written by
earlier releases load unchanged. It holds your saved providers (name, protocol and address, no key), `endpoints[]` (shown as
*profiles*, at most 16; each keeps its own copy of the provider it was made from) each with `id` (lowercase letters, digits and
dashes), `label`, `family` (`openai-chat`, `openai-responses` or `anthropic`), `baseUrl` (`https`, or `http` for a loopback host),
`headers[]` (names only, at most 8), `accounts[]` (`label`, `maxConcurrent` 1-8; at most 8), `models[]` (models entered by hand: `id`,
`contextWindow`, `maxOutput`, `capabilities` `{tools, images, thinking, effortLevels}`; at most 64), `timeoutMs` (1000-600000, default 60000) and
`anthropicVersion` (Anthropic only); and `policy.workloads`, a map from `light`, `coding`, `reasoning` or `multimodal` to the models
tried in order (`{endpoint, model, effort?}`, at most 8; no `effort` means Auto, an empty list lets the gateway choose).
The models and capabilities a provider reports are cached in memory only (24 hours) and found again after a restart.

**Secrets are not in these files.** API keys and secret header values are kept in the editor's secret storage and sent to the
gateway's memory only (`managed.endpoint.setCredential`, `.clearCredential`, `.setHeader`); a gateway restart forgets them and the
editor sends them again. A file of the single-backend layout of earlier releases is migrated once, forward only, into
`backends/chatgpt-web.json`; the original is kept as `config.json.v1`, and a flat `managed.configure` patch of the old shape still
goes to the first backend.

## Commands

Every command is prefixed `CodeMCP:` in the Command Palette. The identifiers are the contribution points in
`extensions/codemcp/package.json`.

| Area | Command identifiers |
| --- | --- |
| Status and workspace | `codemcp.showStatus`, `codemcp.controlCenter.open`, `codemcp.pickWorkspace`, `codemcp.activateHere`, `codemcp.deactivate`, `codemcp.reconcile`, `codemcp.restartGateway`, `codemcp.views.refresh`, `codemcp.diagnostics.copy`, `codemcp.settings.open` |
| Operations and permissions | `codemcp.operations.show`, `codemcp.operations.stop`, `codemcp.operations.stopEligibleAndDeactivate`, `codemcp.terminals.open`, `codemcp.terminals.cleanup`, `codemcp.logs.open`, `codemcp.logs.clear`, `.clearWorkspace`, `.clearAll`, `codemcp.permissions.setMode`, `codemcp.permissions.reset` |
| Runtimes | `codemcp.runtimes.retry`, `.reinstall`, `.cleanup`, `.cancelInstall`, `.stopKernel`, `.resetKernel` (the last two are reached from the Runtimes & Assets page only) |
| Local MCP | `codemcp.localHttp.enable`, `codemcp.localHttp.disable`, `codemcp.mcp.copyConnection` |
| OpenAI tunnel | `codemcp.openai.setCredential`, `.removeCredential`, `.enable`, `.disable`, `.test`, `.reconnect` |
| Cloudflare | `codemcp.cloudflare.setNamedToken`, `.removeNamedToken`, `.startQuick`, `.stopQuick`, `.named.enable`, `.named.disable`, `.named.reconnect` |
| OAuth | `codemcp.oauth.enable`, `.disable`, `.setPublicUrl`, `.switchIngress`, `.setMode`, `.test`, `.copyUrl`, `.reviewPending`, `.showClients`, `.revoke`, `.revokeAll` |
| Browser and accounts | `codemcp.browser.test`, `.closeAll`, `.setPrivateMode`, `.profile.create` / `.delete` / `.setMode` / `.grant` / `.revoke`, `.session.close` / `.closeTab` / `.restart`, `.viewer.open`; `codemcp.account.login`, `.done`, `.verify`, `.disconnect`, `.forget` |
| Chat tasks | `codemcp.agents.monitor`, `codemcp.agent.openChat`, `.copyPrompt`, `.pasteReply`, `.viewResult`, `.cancel`, `.revive` |
| Managed agents | `codemcp.managed.showAgents`, `.cancel`, `.delete`, `.copyResult` (turning a backend on and its connector name, browser, profile and limit are actions on the backend cards of the Agent backends page) |
| Agent backends | `codemcp.backends.enable`, `.disable`, `.check`, `.moveUp`, `.moveDown`, `.setScopeCeiling`, `.setBudget`, `.setMaxAgents`, `.setFanout`, `.toggleSpillover`, `.toggleClaimGuard`, `.addPathDeny`, `.removePathDeny`; `codemcp.backends.endpoint.add`, `.edit`, `.test`, `.discover`, `.addModel`, `.addAccount`, `.remove`; `codemcp.backends.account.setKey`, `.removeKey`, `.remove`; `codemcp.backends.routing.setEffort` |
| Work plans | `codemcp.plans.show`, `.edit`, `.review`, `.resolveConflict`, `.lockDecision`, `.comment`, `.resolveComment`, `.reject`, `.archive`, `.restore`, `.delete`, `.copyImplementPrompt` (approving a plan is possible only on the review page) |
| Data | `codemcp.memory.manage`, `codemcp.skills.list`, `codemcp.context.debug`, `codemcp.showAuditLog` |

Hidden `_codemcp.*` test hooks exist only when the extension is not running in Production mode.
