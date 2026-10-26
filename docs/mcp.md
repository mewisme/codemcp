# MCP profiles and transports

CodeMCP has one canonical runtime authority. A profile only changes the client-facing MCP projection; it does not change tool effects, schemas, authentication requirements, workspace scope, control guards, or approval authority.

## Independent MCP transports

Use `cm transport` for transport-specific configuration, status, and authentication without changing unrelated ingress:

```bash
cm transport list
cm transport http status
cm transport http auth create
cm transport http enable
cm transport http disable
cm transport http auth status
cm transport cloudflare status
cm transport cloudflare auth create
cm transport cloudflare quick enable
cm transport cloudflare managed enable
cm transport cloudflare auth status
cm transport openai status
```

Create a transport's own MCP credential before enabling its authenticated listener. These commands manage distinct endpoints and do not display the generated secret in documentation.

Local HTTP, Cloudflare Quick, Cloudflare Dashboard-managed, and OpenAI Secure MCP Tunnel can be configured independently. HTTP loopback and Cloudflare ingress have **different MCP credentials**; neither changes the other's authentication. Cloudflare Quick and managed connectors also have independent enable flags. Transport configuration is stored under `transports.http`, `transports.cloudflare`, and `transports.openai` in schema v1; see [Configuration](configuration.md#transport-owned-config-schema). `cm http`, `cm auth`, and `cm tunnel` are retained compatibility command paths; `cm mcp` remains the direct MCP serving command.

The lifecycle spelling `cm up`, `cm down`, or `cm restart` is interchangeable with `cm runtime up`, `cm runtime down`, or `cm runtime restart`. These control the complete runtime, not an individual transport.

## OpenAI profile

The OpenAI profile comes first because it is the normal ChatGPT path.

### Secure MCP Tunnel

Create or manage the tunnel directly in [OpenAI Platform → Tunnels](https://platform.openai.com/settings/organization/tunnels), then configure CodeMCP with that tunnel ID.

```bash
cm transport openai configure --enabled --id tunnel_...
cm transport openai key set
cm up
```

The tunnel uses the OpenAI profile automatically. The runtime initiates outbound traffic, so the local MCP server does not need a public inbound endpoint.

Use **Tunnels Read + Use** for the runtime key. Creating/editing tunnels can require **Tunnels Read + Manage**. OpenAI Platform tunnel permissions and ChatGPT developer-mode workspace access are separate.

Reference: <https://developers.openai.com/api/docs/guides/secure-mcp-tunnels>.

### Direct HTTP with OpenAI projection

```bash
cm mcp http --profile openai
cm mcp http --profile openai --workspace ws_...
```

This changes compatibility/presentation metadata only. CodeMCP remains the authorization authority.

## Base profile

Base is the default generic MCP projection.

### stdio

```bash
cm mcp stdio
cm mcp stdio --workspace ~/projects/my-project
cm mcp stdio --workspace ws_...
```

Workspace binding requires an already registered workspace.

Example:

```json
{
  "mcpServers": {
    "CodeMCP": {
      "type": "stdio",
      "command": "cm",
      "args": ["mcp", "stdio", "--workspace", "${workspaceFolder}"]
    }
  }
}
```

### Streamable HTTP

```bash
cm mcp http
cm mcp http --workspace ws_...
cm mcp http --no-sse
```

Base is the default profile. Legacy SSE is optional compatibility.

## Authentication

- stdio uses the local child-process boundary.
- protected HTTP uses CodeMCP's HTTP MCP authentication; Cloudflare ingress uses its separate MCP credential.
- the OpenAI tunnel runtime key authenticates tunnel transport to OpenAI; it does not replace CodeMCP authorization.
- authentication/linking never bypasses workspace scope, control guards, or approvals.

## Upstream MCP servers

```bash
cm upstream server list
cm upstream server show <id>
cm upstream server status <id>
cm upstream server tools <id>
cm upstream server enable <id>
cm upstream server disable <id>
cm upstream server remove <id>
```

HTTP upstream:

```bash
cm upstream server add example \
  --transport http \
  --url https://mcp.example.com/mcp \
  --auth auto \
  --expose all
```

Managed OAuth:

```bash
cm upstream server auth login <id>
cm upstream server auth status <id>
cm upstream server auth logout <id>
```

The retired `cm mcp server ...` path is replaced by `cm upstream server ...`.

## Agent Plan Mode

Compatible agents may treat the exact standalone token `/plan` as planning-only intent. `create_plan` is the canonical plan mutation tool; later implementation uses the normal workspace, filesystem, Git, and execution tools.

Managed child agents use trusted session-bound `agent_claim` authorization,
`agent_checkpoint` for bounded recovery progress, and `agent_complete` for
canonical durable terminal reporting. After 10 minutes without a completed
tool response and with no in-flight calls, a claimed working child can be
retried under the same public AgentID in a new backend execution. See
[Managed agents and recovery](managed-agents.md) for authority, limits, and
continuation semantics.

Canonical plans are scoped to the resolved Git worktree. `project_context` uses its explicit `path` when supplied, otherwise the persisted shell cwd, and returns active plans by default. Completed plans are archived and can be inspected explicitly with `plan_view=done`; execution bindings remain limited to active plans in the current worktree.

## Slash Prompt invocation

CodeMCP exposes saved Prompts through MCP `prompts/list` and `prompts/get`, as well as `list_prompts` and `get_prompt` tools. An agent that follows CodeMCP's server instructions can interpret an exact, whitespace-delimited `/prompt-name` token in a user message as a request to run that Prompt's workflow. For example, `/commit` selects the stored Prompt named `commit` for the currently authorized workspace.

The `resolve_prompt_invocation` tool accepts `workspace_id`, the original user `message`, and optional named `arguments`. It checks the effective workspace Prompt inventory and Skill names, then returns the canonical rendered Prompt messages. The agent applies those messages to the user request; merely retrieving a Prompt does not execute it. Required Prompt arguments remain required. This read-only tool does not grant any extra tool access or bypass approvals.

Resolution is exact and case-sensitive. Built-in slash directives (such as `/plan`, `/skill`, and `/fanout`) take precedence over Skills; Skills take precedence over same-named Prompts. Workspace Prompts override same-named global Prompts. Unknown slash names and ambiguous combinations are not executed as Prompts.

**Client limitation:** MCP tools cannot intercept raw chat messages. `/prompt-name` requires a host agent that honors the server instructions (or an explicit call to `resolve_prompt_invocation`); CodeMCP cannot add a native slash-command picker to a third-party ChatGPT interface on its own.

### Run a Prompt from the CLI

Operators can run a saved Prompt using the existing managed-agent runtime:

```bash
cm prompt run commit --workspace ws_...
cm prompt run review --workspace ws_... --arg topic=security --json
```

`prompt run` requires a registered workspace and running CodeMCP agent runtime. It resolves workspace overrides over global Prompts, validates required arguments, and submits the rendered **single user message** through the same managed-agent spawn endpoint as `cm agent spawn`. Multi-message Prompt transcripts are rejected because flattening multiple conversation roles would change their meaning. Execution remains subject to the selected agent backend's capacity and normal approvals. `prompt get` remains read-only.

### Desktop and Telegram

In the Desktop OpenAI Workspace, choose the **Prompt expansion scope** from the header (global-only or a registered workspace). Workspace Prompts override global Prompts with the same name. In the **primary ChatGPT composer**, typing `/c` displays an inline autocomplete list of effective saved Prompts beginning with `c`. Typing an exact `/commit` followed by **Space**, or clicking a matching suggestion, replaces that slash token with the canonical Go-rendered Prompt text **without submitting a message or spawning an agent**. The user may inspect and edit the expanded text before sending it normally. Built-in ChatGPT/CodeMCP slash commands and effective Skills take precedence over saved Prompts; unmatched text is not intercepted. Only single-user-message text Prompts without unsatisfied required arguments can be expanded inline. When rendering fails, the slash token remains in the input and Desktop displays an error. The bridge is limited to the primary WebView and is inactive until Desktop has loaded the effective Prompt/Skill inventory; managed-agent WebViews remain untouched. `cm prompt run` remains the explicit managed-agent execution workflow.

Authorized Telegram users can send `/commit ws:ws_...` or `/review@YourBot ws:ws_... topic=security` to look up and validate a stored Prompt. Built-in Telegram commands remain higher priority, and bot mentions must match the verified bot username. This **read-only preview** never starts an agent, executes shell commands, or bypasses Telegram's restricted operation surface; use Desktop or `cm prompt run` to execute.
