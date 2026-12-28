# Configuration reference

**Language:** English · [Tiếng Việt](../vi/reference/configuration.md).

CodeMCP is configured from the editor: the **Control Center → Settings** page edits every active `codemcp.*` setting
([ui.md](../guides/editor-ui.md)), commands handle secrets, and a few environment variables tune the gateway for tests and CI. Settings are
declared in `extensions/codemcp/package.json`; this page is checked against that file.

Secrets (OpenAI API key, Cloudflare tunnel token) are **never** settings: they are entered through commands and kept in the
editor's secret storage ([storage.md](storage.md)).

## Settings

Machine scope means the value is read from user (machine) settings and is not taken from a workspace's `.vscode/settings.json`.

VS Code Stable, Insiders and each VS Code profile have settings of their own but share one gateway. A window that connects sends
only what you set in that editor, never a default: it does not turn off a connection, the browser program or telemetry that another
editor set up. If two open editors set the same thing differently, the first one stays in force until you change it in the other.
Turning telemetry or `codemcp.browser.allowPrivateNetwork` off always applies, and either ends when the last window of the editors
that allowed it closes while another editor stays connected.

An on/off setting whose value is not `true` or `false` (text in quotes, `null`, a number) counts as off, and the settings page says so.
Exceptions: `codemcp.eval.bun.enabled`, `codemcp.eval.python.enabled`, the Bun and Python downloads of `codemcp.assets.autoDownload`, and
the on/off settings under `codemcp.terminal.cleanup` use their default, which is on.

| Setting | Type | Default | Scope | Purpose |
| --- | --- | --- | --- | --- |
| `codemcp.language` | `auto` \| `en` \| `vi` | `auto` | application | Language of CodeMCP's own pages and messages. `auto` follows the VS Code display language. Command and setting names always follow VS Code; open pages change when reopened |
| `codemcp.approvals.notifyWhenUnfocused` | boolean | `true` | machine | Show a system notification when an approval or access request has been waiting for 3 seconds and this window is in the background. It says only that something is waiting. On the Settings page it is **Notifications outside VS Code** |
| `codemcp.timeouts.waitSeconds` | integer | `120` | application | Seconds CodeMCP waits (10 to 600): for an approval of a client that cannot use `wait` or of a call a subagent makes (then it counts as a denial), and for running calls in a workspace handoff (then the workspace is blocked and the calls go on). Applies when the gateway next starts, with the value of the window that starts it. It replaces `codemcp.approvals.timeoutSeconds`; a value set there is moved |
| `codemcp.mcp.mode` | `code` \| `direct` | `code` | machine | Public MCP tool surface: `code` offers `search` and `execute`, `direct` every native tool. Clients must reconnect to refresh tools and instructions ([MCP modes](mcp-modes.md)) |
| `codemcp.localHttp.enabled` | boolean | `false` | machine | Loopback, bearer-protected MCP endpoint. Off means no listening socket, no token and no `mcp-endpoint.json` ([mcp.md](../connections/local-http.md)) |
| `codemcp.openai.enabled` | boolean | `false` | machine | Connect to your OpenAI Secure MCP Tunnel ([openai-tunnel.md](../connections/openai-tunnel.md)) |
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
| `codemcp.browser.allowPrivateNetwork` | boolean | `false` | machine | Let the browser reach private, loopback and link-local addresses. Turning it on asks first; a session keeps the rule it started with ([browser](../guides/browser.md)) |
| `codemcp.capabilities.enabled` | boolean | `true` | machine | Use upstream MCP servers and the definition files in `.agents`, `.cm` and `~/.cm`. Off closes every upstream connection and leaves only the built-in tools; `.cm` skills are not read; files, trust and stored credentials are kept ([capabilities](../guides/capabilities.md)) |
| `codemcp.telemetry.enabled` | boolean | `false` | machine | Send anonymous usage and failure counts (codes only). VS Code's own telemetry switch must allow it too ([telemetry](../guides/telemetry-and-support-reports.md)) |
| `codemcp.assets.autoDownload` | boolean | `true` | machine | Download the runtime programs CodeMCP needs into private extension storage in the background after startup and keep them up to date: Bun (from `oven-sh/bun`), the Camoufox browser (from `mewisme/camoucat-mirror`) and, when the machine has no usable Python, Python (from `astral-sh/python-build-standalone`). Each archive is checked against the SHA-256 GitHub publishes for it ([security](../concepts/security.md#eval-and-downloaded-runtimes)). Off: nothing is downloaded or updated automatically; installed versions keep working, and **Retry** and **Reinstall** still download |
| `codemcp.assets.updateCheckIntervalHours` | integer 1–720 | `24` | machine | How many hours a looked-up latest release of a downloaded program is trusted before GitHub is asked again (latest channel only) |
| `codemcp.eval.bun.enabled` | boolean | `true` | machine | Allow `execute` to run JavaScript and TypeScript in a Bun kernel. Off stops Bun kernels and any Bun download ([runtimes-and-assets.md](../guides/runtimes-and-assets.md)) |
| `codemcp.eval.bun.releaseChannel` | `latest` \| `pinned` \| `installed` | `latest` | machine | `latest`: the newest official release; `pinned`: exactly `codemcp.eval.bun.version`; `installed`: never download |
| `codemcp.eval.bun.version` | string | `""` | machine | The exact Bun release for the pinned channel (`1.2.3`, `v1.2.3` or `bun-v1.2.3`) |
| `codemcp.eval.python.enabled` | boolean | `true` | machine | Allow `execute` to run Python. Off stops Python kernels and any Python download. On a machine with no usable Python, CodeMCP downloads one |
| `codemcp.eval.python.interpreter` | string | `""` | machine | Full path of the Python to use; empty finds one automatically. When set it is the only candidate and is checked when Python is used |
| `codemcp.ast.downloadGrammars` | boolean | `true` | machine | Allow `ast_grammar_install` (after approval) to download a pinned WebAssembly grammar ([tools.md](tools.md)) |
| `codemcp.problems.hover` | boolean | `true` | machine | Add a "Copy prompt for CodeMCP" link to the hover of errors and warnings ([Problem prompts](../guides/editor-ui.md#problem-prompts)) |
| `codemcp.terminal.reveal` | `never` \| `onError` \| `first` \| `always` | `onError` | machine | When the terminal of a command is shown. Showing it never takes the keyboard focus |
| `codemcp.terminal.cleanup.enabled` | boolean | `true` | machine | Close terminals of finished commands automatically, by count and age. The terminal of a running command, the one you look at and one whose end was not verified are never closed |
| `codemcp.terminal.cleanup.maxCompleted` | integer 1–100 | `5` | machine | How many terminals of finished commands may stay open; the oldest are closed first |
| `codemcp.terminal.cleanup.successTtlMinutes` | integer 1–1440 | `10` | machine | Minutes the terminal of a command that succeeded stays open after its end |
| `codemcp.terminal.cleanup.failureTtlMinutes` | integer 1–10080 | `30` | machine | Minutes the terminal of a command that failed or timed out stays open after its end |
| `codemcp.terminal.cleanup.onDeactivate` | boolean | `true` | machine | Close the terminals of finished commands when CodeMCP is deactivated. Running commands are not affected |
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
| `CODEMCP_APPROVAL_TIMEOUT_MS` | `120000` | Approval timeout of a client that cannot use `wait`; the extension sets it from `codemcp.timeouts.waitSeconds` (clamped to 50 ms – 600000 ms) |
| `CODEMCP_APPROVAL_INLINE_MS` | `20000` | How long a request waits for the owner before it returns `pending_approval` (same limits) |
| `CODEMCP_APPROVAL_TICKET_TTL_MS` | `600000` | How long a prompt stays open for a client that can use `wait`, and a request to move a connection (same limits) |
| `CODEMCP_TRANSFER_DEADLINE_MS` | `120000` | How long a workspace handoff waits for effectful calls to finish; the extension sets it from `codemcp.timeouts.waitSeconds` (same clamp) |
| `CODEMCP_HOLDER_GRACE_MS` | `15000` | Grace period before a disconnected holder loses the lease (same clamp) |
| `CODEMCP_OPENAI_BASE_URL` | `https://api.openai.com` | OpenAI API base URL (tests point it at a local double) |
| `CODEMCP_BROWSER_HEADLESS` | unset | `1` or `true`: the host has no display (tests, servers); every Camoufox window opens headless |

Opt-in test switches: `CODEMCP_NET_TESTS=1` (grammar downloads), `CODEMCP_BENCH=1` (benchmarks) and `CODEMCP_LIVE_QUICK_TUNNEL=1` (a real
Quick Tunnel, see [cloudflare.md](../connections/cloudflare.md)). See [building and testing](../development/building-and-testing.md#test-layers).

## Subagent settings

[Subagents](../guides/subagent.md) are configured by the owner on the Control Center page **Subagent**, not in VS Code settings. The
values live in two non-secret files in the gateway's state directory and are changed by owner-only gateway requests, never by MCP
tools: `subagent.configure`, `model.endpoint.*`, `model.template.*` and `model.routing.set`.

`subagent/config.json`:

| Key | Default | Effect |
| --- | --- | --- |
| `enabled` | `false` | Whether subagents may be started |
| `scopeCeiling` | `["read"]` | The most a run may be given: a list of `read`, `write`, `execute`, `network`; `control` is refused |
| `budget` | `maxTurns` 30, `maxToolCalls` 100, `maxTokens` 1,000,000, `maxWallSeconds` 1200 | What one run may use when the client names no budget. Hard limits: 500, 2000, 50,000,000 and 21600 |
| `maxRunning` | `4` | Runs at once (1 to 4). At most 16 more are queued, and one client has at most 8 unfinished runs |
| `pathDeny` | `[]` | Gitignore-style patterns, relative to the workspace root, that no run may read or write whatever it asked for |

`model-api/endpoints.json` (strict, unknown keys are refused) holds your saved providers (name, protocol and address, no key),
`endpoints[]` (shown as *profiles*, at most 16; each keeps its own copy of the provider it was made from) each with `id` (lowercase
letters, digits and dashes), `label`, `family` (`openai-chat`, `openai-responses` or `anthropic`), `baseUrl` (`https`, or `http` for a
loopback host), `headers[]` (names only, at most 8), `accounts[]` (`label`, `maxConcurrent` 1-8; at most 8), `models[]` (models
entered by hand: `id`, `contextWindow`, `maxOutput`, `capabilities` `{tools, images, thinking, effortLevels}`; at most 64),
`timeoutMs` (1000-600000, default 60000) and `anthropicVersion` (Anthropic only); and `policy.workloads`, a map from `light`,
`coding`, `reasoning` or `multimodal` to the models tried in order (`{endpoint, model, effort?}`, at most 8; no `effort` means Auto,
an empty list lets the gateway choose). The models and capabilities a provider reports are cached in memory only (24 hours) and
found again after a restart.

**Secrets are not in these files.** API keys and secret header values are kept in the editor's secret storage and sent to the
gateway's memory only (`model.endpoint.setCredential`, `.clearCredential`, `.setHeader`); a gateway restart forgets them and the
editor sends them again.

Settings of earlier releases are taken over on the first start; damaged or newer files are never replaced with defaults. See
[Storage](storage.md#model-endpoints-of-earlier-releases).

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
| Browser | `codemcp.browser.test`, `.closeAll`, `.profile.create` / `.delete` / `.setMode` / `.grant` / `.revoke`, `.session.close` / `.closeTab` / `.restart`, `.viewer.open` |
| Subagent | `codemcp.subagent.show`, `.cancel`, `.enable`, `.disable`, `.setScopeCeiling`, `.setBudget`, `.setMaxRunning`, `.addPathDeny`, `.removePathDeny` |
| Model endpoints | `codemcp.models.endpoint.add`, `.addFrom`, `.edit`, `.test`, `.discover`, `.addModel`, `.addAccount`, `.headers`, `.remove`; `codemcp.models.account.setKey`, `.removeKey`, `.setLimit`, `.remove`; `codemcp.models.model.edit`, `.remove`; `codemcp.models.template.add`, `.edit`, `.remove`; `codemcp.models.routing.setWorkload`, `.setEffort`; `codemcp.models.cleanup.retry` (`endpoint.addFrom`, `template.edit` and `template.remove` are reached from the Subagent page only) |
| Work plans | `codemcp.plans.show`, `.edit`, `.review`, `.resolveConflict`, `.lockDecision`, `.comment`, `.resolveComment`, `.reject`, `.archive`, `.restore`, `.delete`, `.copyImplementPrompt` (approving a plan is possible only on the review page) |
| Data | `codemcp.memory.manage`, `codemcp.skills.list`, `codemcp.context.debug`, `codemcp.showAuditLog` |

Hidden `_codemcp.*` test hooks exist only when the extension is not running in Production mode.
