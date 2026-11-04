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

For agent tools, use `upstream_servers` to inspect configured servers and
`upstream_tools(server_id)` to inspect available names and schemas before
`upstream_call`. An upstream tool executes under its external server's trust
and permission boundary: CodeMCP workspace paths and approval guards do **not**
enforce its effects. Verify the destination and data sensitivity before
sending workspace content or credentials. Tool availability is profile-specific;
use the negotiated schema instead of assuming every profile exposes each tool.

## Agent Plan Mode

The exact standalone tokens `/plan` and `/create-plan` select **Plan Mode**:
read workspace context and rules, audit relevant source and plans, then persist
through `create_plan`. Do not edit implementation files or start execution in
the same request, even when the prompt also asks to implement. The host agent
interprets slash tokens; an MCP tool call alone cannot inspect the raw prompt.

Plan authoring and execution use a single canonical format: `schema_version: 2`
is inserted by the server when omitted in tool input. Each phase, task and
acceptance gate has an immutable ID and an explicit YAML `title`. Markdown
details are resolved by headings such as `## Phase 1: Audit`,
`### Task 1.1: Inspect source`, and `### Acceptance A1: Confirm readiness`
under the owning phase or `## Final Acceptance`. IDs and titles must agree
between YAML and Markdown; no authored `content_ref`, external implementation
order or duplicated checkbox progress is needed. Old persisted plans are
converted automatically when their state can be preserved and no execution
lease owns the file. Immutable historical records preserve the verbatim source
when individual task checkpoint mapping is ambiguous.

Implementation is a separate workflow. Select the exact `plan_name` and resolve
its worktree with `project_context(plan_execution=true)`. Only the bound phase
can be implemented. Record checkpoints with `update_plan_tasks` and close
canonical phases through `create_plan` using the current `expected_content_id`.
The default `phase_by_phase` mode stops at one phase. Explicit `until_timeout`
can continue only after verified acceptance, tests, persisted closure, a commit
when tracked implementation files changed, an authenticated closure receipt,
and fresh `project_context(plan_execution=true, continue_next_phase=true)`
scheduler readmission. Never edit plan progress with generic filesystem tools.
Once all phases are complete, pending final acceptance gates remain actionable.
`project_context(plan_execution=true)` creates a distinct final acceptance
binding under the same lease/priority rules. Checkpoint its gates with
`create_plan(mode=update, expected_content_id=...)`; successful completion
archives the plan and permits `agent_complete(status=completed)`.
`update_plan_tasks` cannot update final acceptance gates.

On `plan_execution_conflict` or `plan_execution_recovery_required`, inspect
`project_context(plan_execution=false)` and `preview_plan_queue`. Never take a
live owner's lease. Only a trusted local operator may approve
`recover_plan_execution_lease`, after confirming the old session or managed
attempt has ended and its work has drained, or its runtime has stopped. Then
request fresh context and verify queue admission before resuming.

When a server-issued MCP session closes, its plan execution authority is retired
after outstanding mutations drain. The durable lease is preserved: disconnecting
does not complete a phase or authorize a new owner. A trusted local operator can
then approve recovery in the same server runtime. An HTTP request or SSE stream
ending alone does not close a resumable MCP session; explicit session termination
or transport session expiry must occur first.

Managed-agent cancellation and retry cleanup also retire the exact old attempt's
plan execution sessions after its resources and outstanding plan mutations drain.
HTTP transport shutdown cancels admitted requests and closes its SDK sessions;
execution authority retires after those calls drain. Neither path marks plan work
as completed or removes the durable lease marker; local approval and fresh queue
admission remain required before a replacement session can resume execution.

Managed child agents use trusted session-bound `agent_claim` authorization,
`agent_checkpoint` for bounded recovery progress, and `agent_complete` for
canonical durable terminal reporting. After 10 minutes without a completed
tool response and with no in-flight calls, a claimed working child can be
retried under the same public AgentID in a new backend execution. See
[Managed agents and recovery](managed-agents.md) for authority, limits, and
continuation semantics.

## Shared tool lifecycle

Read `project_context` with memory enabled before workspace work. The returned
tool capabilities are discovery hints; the currently negotiated tool schema
and description govern invocation. Inspect files and `load_path_rules` before
mutations. Check actual tool results rather than assuming parity or success.

If both `load_rules` and `ack_rules` are available, call `load_rules` after
workspace context and read every returned rule before `ack_rules`. If the rules
corpus is paginated (`complete=false`), follow `next_cursor` sequentially,
reconstruct the `json-utf8` chunks and verify the same revision through
`complete=true` before acknowledging it. An incomplete or stale load cannot
authorize mutation. Reading rules anonymously is allowed but cannot create an
acknowledgment receipt. Without these tools, follow the rules returned by
`project_context` and load relevant `load_path_rules` before edits.

When the negotiated tool profile exposes both `load_rules` and `ack_rules`,
`project_context` defaults to `lazy_rules`: it returns rule hashes and metadata
without rule bodies, and workspace mutations require a trusted-session
`load_rules` → `ack_rules` handshake. Older profiles lacking these tools retain
`full` as the compatible default. An explicit `response_mode=full` remains
available but does not disable the negotiated mutation gate. `manifest` and
`delta` support verified instruction-block caching; `delta` requires previously
verified cached blocks.
The native rules tool returns the full corpus; a missing or stale receipt must
not be bypassed through shell or Git operations.

The Skills catalog contains discovery metadata (names and descriptions), not
activated Skill instructions. When a Skill matches the request, load its full
body using native `skills/list` + `skills/get` when negotiated, or
`list_skills` + `load_skill` when using Tool fallback. For opt-in versioned
loading, use `skill_catalog` and `load_skill_revision` with `if_changed`, then
continue via `next_offset` and `expected_revision` until complete; a truncated
chunk is not a complete cached Skill. Do not eagerly load all Skill bodies or
fetch the same Skill through both native and fallback paths.

Before Git mutations, inspect `git_status` and `git_diff`. When a commit is
requested, stage only owned files, review `git_diff(staged=true)`, and leave
unrelated changes untouched. Claimed managed children must use
`git_add(all=false, files=[...])` followed by
`git_commit(stage_all=false)`; managed Git commits disable repository hooks.
Never commit or push without authorization.

For `approval_required`, repeat the **same** guarded tool with unchanged
business arguments plus `_approval` containing its `challenge_id` and a
concise, non-sensitive action title. The local operator reviews in Desktop or
through `cm request`; the challenge itself is not approval. Honor the tool's
pending/approved/denied/expired result. Do not retry denied actions; timeouts
allow at most three total approval attempts for the same guarded action. Never
switch to another tool to evade a guard.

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
