# MCP profiles and transports

CodeMCP has one canonical runtime authority. A profile only changes the client-facing MCP projection; it does not change tool effects, schemas, authentication requirements, workspace scope, control guards, or approval authority.

## OpenAI profile

The OpenAI profile comes first because it is the normal ChatGPT path.

### Secure MCP Tunnel

Create or manage the tunnel directly in [OpenAI Platform → Tunnels](https://platform.openai.com/settings/organization/tunnels), then configure CodeMCP with that tunnel ID.

```bash
cm tunnel configure --enabled --id tunnel_...
cm tunnel key set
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
- protected HTTP uses CodeMCP MCP authentication.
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
