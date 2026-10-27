# Integrations

Integrations extend the same CodeMCP runtime; they do not create a parallel authorization model.

## Fanout

Fanout is the built-in managed-agent orchestration strategy. It is enabled by default in `auto` mode and advises the parent agent when substantial work should be split into independent child workstreams.

```bash
cm integration fanout enable
cm integration fanout disable
cm integration fanout mode auto
cm integration fanout mode conservative
cm integration fanout mode aggressive
```

The configured mode is a default. A host agent can select a transient strategy for its current trusted controller/workspace with `/fanout`, `/fanout auto`, `/fanout conservative`, `/fanout aggressive`, or `/fanout off`. Transient selection is not persisted and resets to configured defaults after restart.

Fanout is advisory only. It does not spawn agents itself, change backend readiness, raise `agent.max_parallel`, widen workspace access, bypass child claims, or permit grandchildren. Existing `agent_spawn`, `agent_list`, `agent_wait`, `agent_send`, and `agent_cancel` remain the execution/lifecycle tools. `/fanout off` suppresses proactive delegation guidance without unregistering those tools.

Parallel mutation should use explicitly disjoint ownership. Child output returns to the parent for aggregation, deduplication, contradiction handling, and verification.

## Upstream MCP OAuth without Browser Admin

Upstream OAuth is managed by the Go runtime. No Browser Admin listener, web callback endpoint, or separate token store is required.

For a browser and provider that accept a dynamically registered loopback callback, keep the existing automatic login flow:

```bash
cm upstream server auth login <upstream-id>
```

For a provider that requires a pre-registered redirect URI, a browser that cannot reach the temporary listener, or remote browser sessions, start the protected manual completion flow:

```bash
cm upstream server auth complete <upstream-id>
cm upstream server auth complete <upstream-id> --redirect-uri http://127.0.0.1:37423/oauth/callback
cm upstream server auth status <upstream-id>
```

The second command is an example **only if that exact redirect URI has been approved by the OAuth provider**. Use the provider's actual registered URI when it differs; a different scheme, host, port, or path cannot be substituted after authorization begins. The default manual URI is an *unserved* loopback callback (`http://127.0.0.1:37423/oauth/callback`). After login, the browser may show a connection error: copy the **entire URL** from its address bar, including `code`, `state` and any issuer parameter, then paste it into the protected CLI input. Do not pass the code/URL as a shell argument, publish it in a terminal log, or paste it into chat. Never use a callback from another login: flows are short-lived, bound to the initiating upstream and runtime, and single-use.

The TUI (`cm tui`) retains automatic loopback login as the default. Its upstream OAuth editor additionally offers **Manual callback**, with an optional provider-registered redirect URI and a masked URL-paste editor. Cancel discards the pending session; malformed callbacks may be corrected while the valid session still exists.

Telegram upstream authorization uses private-chat, user-bound protected replies. Complete callback URLs must be sent only to the bot's protected reply prompt, **never** to group chats, public channels, or unrelated threads. The bot attempts to delete callback replies; if Telegram reports a deletion failure, manually delete the sensitive message. Pending sessions expire and cannot be reused.

OAuth discovery, redirect validation, PKCE, issuer/state checks and credential persistence remain within the existing Go OAuth authority. Providers that disallow a loopback or the registered redirect cannot be bypassed; configure an allowed URI/client registration instead.

## RTK

RTK can rewrite eligible shell commands for compact/structured execution. CodeMCP resolves configured, system, and managed installations deterministically and validates managed assets.

```bash
cm integration rtk --help
```

## CodeGraph

CodeGraph provides repository indexing/search/context and completion-time synchronization. Executable resolution is canonicalized and managed assets are integrity checked.

```bash
cm integration codegraph --help
```

## TypeSafe / SystemOne

TypeSafe supplies SystemOne semantic evaluation and execution-risk classification through one selected provider generation.

Optional semantic enrichment can fail open. Risk-classification failure does **not** authorize execution; eligible execution returns to the normal manual-review/deny boundary.

```bash
cm integration typesafe --help
```

## Browser and ChatGPT Web

CodeMCP can use an installed Chrome, Chromium, or Edge as an isolated browser runtime for the optional ChatGPT Web agent backend. CodeMCP does not download a browser and never reuses the user's ordinary browser profile.

```bash
cm integration browser status
cm integration browser doctor
cm integration chatgpt-web status
cm integration chatgpt-web login
cm integration chatgpt-web doctor
```

Browser discovery is automatic unless an absolute executable is configured through `integrations.browser.path`. The browser profile is CodeMCP-owned and persistent so authentication can survive runtime restarts. Under WSL, CodeMCP prefers a usable native WSL/WSLg browser and otherwise may use an installed Windows browser with its profile stored under Windows LocalAppData.

Managed browser verification and agent tabs are normal graphical browser windows. They can start minimized:

```bash
cm config set integrations.browser.minimized true
```

`integrations.browser.minimized` affects only managed CDP sessions: post-login authentication verification, doctor live verification, and browser-backed agent tabs. Those sessions remain headful and graphical, but CodeMCP starts and enforces the browser window in the minimized state. **Interactive login always opens normally**, even when this setting is enabled. The login command opens a visible CodeMCP-owned browser window without remote debugging or automation attachment so the user can complete ChatGPT/identity-provider login and any browser challenge directly. Close that browser after sign-in; CodeMCP then reopens the same isolated profile under private managed CDP and verifies the authenticated Temporary Chat session.

Managed CDP binds only to loopback. WSL Windows-host automation uses a WSL-local loopback relay to Windows loopback; interactive login does not create that relay. Plain login and managed automation never own the same profile concurrently.

The ChatGPT Web backend uses Temporary Chat for each agent and keeps one browser process with independent tab leases. The first lease reuses the managed bootstrap page; each additional agent gets one sibling page. Releasing one agent does not close its siblings.

ChatGPT Web access is driven through browser UI automation because there is no supported upstream API contract for this workflow. Upstream UI changes, login redirects, or browser challenges can therefore make the backend unavailable until the adapter is updated. CodeMCP fails closed on such conditions: it does not automate CAPTCHA, MFA, passkeys, or other authentication challenges.

The configured OpenAI Secure MCP Tunnel remains the only ChatGPT-to-CodeMCP tool transport. Browser cookies, auth headers, storage, raw session payloads, prompts, and responses are not copied into CodeMCP configuration or logs. After a successful login, the CLI may show only the bounded account name/email returned by the immediate verification result; that identity is not persisted in the auth marker or later status/doctor output.

## LLM providers and Explain

```bash
cm llm status
cm llm provider list
cm llm provider --help
```

Ollama is a core provider. Provider credentials remain in managed secret storage.

Explain is reusable and independent of approval. It receives a redacted command and produces bounded structured explanation content; it does not decide whether a command should be approved or executed.

## Telegram

```bash
cm telegram token set
cm telegram token status
cm telegram --help
```

Bot credentials are managed secrets. Token set/remove reconciles a running runtime; setup rolls back credential changes when later authorization reconciliation fails.

The Activity Mini App is supplemental. Failure to start its quick-tunnel dependency does not disable core Telegram polling.

When Telegram topics are enabled and supported, CodeMCP provisions **Requests, Completions, Agents, Processes, Workspaces, Network, Integrations, Runtime / System, Activity, and Assets** per authorized user. Existing topic IDs are retained; reconnecting creates only missing topics. Notifications are routed by event kind, and new event families can use the corresponding managed topic. Topics without event producers remain empty until those producers are implemented.

**Assets** receives approved screenshots captured with the CodeMCP `screenshot` tool whenever Telegram is connected and managed topics are effective. Screenshot approval may therefore share screen content with authorized Telegram recipients; delivery uses Telegram protected content. The screenshot result is returned to the MCP client even when Telegram upload fails. Telegram receives the **original lossless PNG screenshot as a document**, independent of the 10 MiB MCP inline image budget (which may convert to JPEG or downscale). Telegram's inline file preview may be smaller than the original file. Sensitive assets never fall back to the General chat if their Assets topic is unavailable. Other file uploads can use the same outbound asset path (PNG/JPEG/WebP/GIF, MP4/WebM/MOV, PDF, ZIP, and existing text formats), up to the Bot API's **50 MiB outbound** file upload limit. Inbound Telegram downloads stay capped at **20 MiB** and document types remain restricted.

## Cloudflare Tunnel (embedded Go module)

CodeMCP links `go.mewis.me/cf-tunnel` at build time. It does not download or execute a separate `cf-tunnel` binary. Check the linked module with `cm integration cf status` or `cm integration cf probe`; upgrading the module requires rebuilding/updating CodeMCP.

The Telegram Activity Mini App uses an independent Cloudflare Quick Tunnel connected directly to an in-memory, Telegram-authenticated HTTP handler. No local HTTP listener is opened for this Mini App. Its temporary URL changes after a reconnect; Telegram polling continues even if its tunnel cannot connect.

### MCP Quick Tunnel

The default `cm serve` configuration does not open a direct HTTP MCP listener or publish a public Quick Tunnel. Native Desktop/control IPC, MCP stdio and the existing OpenAI Secure MCP Tunnel are separate and unaffected.

To expose CodeMCP MCP through an in-memory Cloudflare Quick Tunnel, first create an independent Cloudflare authentication credential with `cm transport cloudflare auth create`, then enable the ingress:

```bash
cm transport cloudflare quick enable
# Optional: enable the separate local loopback MCP listener
cm transport http auth create
cm transport http enable
```

Restart the managed runtime with `cm restart` (or `cm runtime restart`) to activate the Cloudflare ingress. The ephemeral public URL is reported by `cm status`, `cm network endpoints`, and the Desktop Integrations view when a runtime is connected. The local listener can be enabled or disabled independently with `cm transport http enable|disable`. Cloudflare `/mcp` authentication uses its own hashed credential, independent from `cm transport http auth` loopback authentication. Use `cm transport cloudflare auth status` to inspect enabled/configured state without revealing secrets; `cm transport cloudflare auth create --recover` explicitly replaces an inconsistent or orphaned credential. Cloudflare public ingress must never serve unauthenticated MCP traffic. Do not distribute its public URL together with the credential.

### Dashboard-managed tunnel

To use an existing Cloudflare Dashboard-managed connector, configure the public hostname and HTTP service in Cloudflare Zero Trust. Supply the connector token once as `CM_SECRET_CLOUDFLARE_TOKEN` in the `cm serve` process environment. CodeMCP validates and imports it into encrypted SecretStore on first use. Subsequent starts read SecretStore and no longer require the environment variable. Only the import variable name, not the token value, is stored in configuration.

```bash
cm transport cloudflare auth create
cm transport cloudflare managed token set
cm transport cloudflare managed enable
```

The managed connector and Quick Tunnel have independent `enabled` settings and may both run when configured. CodeMCP uses the embedded library for in-memory MCP ingress, without opening a loopback listener. Configure the managed public hostname in Cloudflare Zero Trust; the managed tunnel ID is reported as soon as its connector is ready. If the library cannot report the Dashboard hostname, CodeMCP does not fabricate a URL. The Quick URL is ephemeral and only shown while connected. Keep Cloudflare MCP authentication enabled; loopback authentication can be configured separately.

Managed connector tokens are bearer secrets. Use `cm transport cloudflare managed token set` for protected interactive input, or inject `CM_SECRET_CLOUDFLARE_TOKEN` with a process manager for initial import. The `set` command also accepts `--from-env CM_SECRET_CLOUDFLARE_TOKEN`. Remove the variable from the process environment after successful import and restart. `cm transport cloudflare managed token remove` deletes the stored token; first unset the import environment variable so it cannot be imported again. `transports.cloudflare.managed.token_env` selects an alternative **`CM_SECRET_`-prefixed** import variable name; use `cm transport cloudflare managed token env <ENV_NAME>` to change that name, not to enter a token. Existing pre-prefix configuration names are rewritten to `CM_SECRET_` names during config migration; re-export the token under the new name for first import. SecretStore values take precedence over later environment changes; change or revoke stored credentials explicitly rather than expecting an environment override. Never put the token in `config.json`, command arguments, or logs. A connector token is not a Cloudflare management API token and does not configure DNS, public hostnames or access policies. The native IPC/control endpoints must never be made public. The existing OpenAI Secure MCP Tunnel remains an independent MCP transport.
