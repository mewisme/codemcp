# Managed agents and recovery

Managed agents are owned by the Go AgentManager, not by a ChatGPT browser tab,
Desktop WebSurface, or launcher UI. A delegated task has one stable public
AgentID. Each backend execution of that task has an internal attempt generation
starting at 1. The original delegation, workspace, model selection, and
parent-agent relationship remain unchanged across recovery attempts.

## Delegated child workflow

Before any workspace-scoped tool call, a child must call `agent_claim` with the
exact delegated AgentID and single-use token. A rejected claim ends that
attempt's workspace work. Prompt-supplied IDs are not workspace authority.
After a successful claim, call `project_context` with memory enabled for the
bound workspace and load applicable path rules before editing. Do not request
`plan_execution=true` unless the task explicitly delegates a plan binding.
If the tools are exposed, fetch mandatory rules with `load_rules`, read them,
then call `ack_rules` before substantial work; summaries do not satisfy this
handshake. Skill catalog entries are discovery metadata, not activated
instructions: load only applicable Skill bodies through native `skills/get`
(after `skills/list`) or `load_skill` (after `list_skills`), not both.

For meaningful steps, publish substantive, non-sensitive updates via
`agent_reasoning({"content":"..."})`. This is user-facing progress, not hidden
reasoning or a substitute for performing work. Use `agent_checkpoint` for a
short private recovery summary; never put claim tokens, secrets, transcripts,
or raw tool arguments in either channel. A retry must inspect actual project
and Git state, not treat checkpoint hints as proof of completed mutations.

Verify changes and run relevant checks before `agent_complete`. Send the full
intended Markdown answer as `result_markdown`, a short metadata `summary`, and
an accurate `completed`, `partial`, `blocked`, or `cancelled` status.
`agent_complete` must be the final CodeMCP tool call. Do not mark incomplete
work completed. For follow-up, `agent_send` only accepts a live idle child;
`agent_wait` is a bounded state observation, not proof of completion by itself.

Managed children must stage explicit owned files using
`git_add(all=false, files=[...])` and, only when a commit is requested, use
`git_commit(stage_all=false)` after inspecting the staged diff. This prevents
accidental staging of unrelated concurrent work. Managed Git commits bypass
repository hooks; do not bypass CodeMCP approval guards with shell commands.
If a tool returns `approval_required`, preserve its business arguments and
follow the local operator challenge flow described in [MCP tool lifecycle](mcp.md#shared-tool-lifecycle).

## Claim, activity, and inactivity

Each backend attempt receives a fresh single-use `agent_claim` token. After
claiming, the child may use only its bound workspace; authorization comes from
the trusted MCP session, never from a supplied AgentID or workspace string.
Successful claims initialize the inactivity clock.

`last_activity_at` is refreshed **when a tool response completes**, not when
the tool is invoked. In-flight tools are counted independently. The watchdog
checks every 5 seconds by default. There are two separate deadlines:

- **Before claim:** A generation which has not completed `agent_claim`
  within its claim deadline (2 minutes by default, matching the initial
  one-time token TTL) is fenced and retried. This also applies when the model
  has finished its browser turn without claiming and the agent appears
  `idle`; neither an idle browser nor a visible spinner extends claim authority.
- **After claim:** Without an in-flight tool response, the normal inactivity
  threshold is **10 minutes** since the last completed MCP response.
  However, recent **verified provider-generating/tool-active DOM observations**
  can defer recovery for a genuinely running model turn, up to an **absolute
  30-minute ceiling** without a completed MCP response. Observations must be
  fresh (30 seconds by default) and come from the current trusted backend
  generation. An unchanged generating indicator is not proof of progress and
  cannot extend the ceiling indefinitely. If the provider stops reporting
  activity, the 10-minute MCP timeout applies again.

Provider observations update separate `provider_active`,
`provider_observed_at`, and `provider_progress_at` diagnostics. They **never
refresh `last_activity_at`**, and a browser tab existing or being polled is
not sufficient evidence of a running model turn. Unsupported/custom backends
without verified busy observations continue using the completed-MCP-response
timeout. An accepted completion in `completion_pending` is never retried.

When a generation is fenced, its claim/session authority is revoked atomically
before any replacement is authorized. Old MCP sessions cannot access the
workspace, call further tools, write checkpoints, or persist `agent_complete`.
Late provider snapshots and tool responses cannot mutate the new generation.

## Retry and continuation

Recovery is automatic while the Go runtime remains active. The retry worker
retains the same public AgentID and increments `attempt_generation`. It opens
a new browser tab or Desktop WebSurface rather than reusing the old model
conversation. The default policy allows up to **3 generations**, with capped
exponential backoff (starting at 2 seconds, maximum 30 seconds). Exhausted
attempts fail terminally and require a new delegated task.

A claimed child can save progress with `agent_checkpoint`. Its current
checkpoint is limited to **8 KiB**. CodeMCP also keeps a compact private
journal of up to **32** server-observed tool facts (up to **512 bytes** each).
The journal records allowlisted changed-file metadata, process IDs/status,
validation exit status, and safe operation categories, never arbitrary tool
output, command text, patch bodies, raw credentials, or hidden reasoning.
Repeated identical adjacent facts are compacted. The replacement prompt
includes the original delegated task plus this bounded information and
requires a fresh `project_context` read.

**Continuation is a recovery hint, not an execution replay or proof of
persisted state.** The new child must inspect the current filesystem, Git
worktree, processes, and runtime state before repeating mutations. CodeMCP
does not transfer hidden model reasoning or the complete prior conversation,
and it does not roll back already completed workspace mutations.

The parent may continue to use agent list/detail/wait and the existing stable
AgentID throughout retries. `agent_send` is intentionally unavailable while
recovering; a healthy idle agent still follows up in its existing conversation.
`agent_complete` remains the canonical persisted completion boundary, with
generation checks preventing stale acceptance.

## Provider resources, shutdown, and limits

The browser and Desktop host use **attempt-specific physical resource keys**.
Cleanup of a fenced tab/surface is asynchronous: slow driver cancellation or
surface close must not block the replacement's logical work. Failed cleanup
is reaped on a separate bounded schedule. The default orphan safety ceiling
is **8** outstanding resources; when full, the manager delays additional
replacement allocation instead of growing orphaned resources indefinitely.
The cleanup deadline is 5 seconds per provider operation and failed cleanup is
retried after 30 seconds by default. Provider cleanup failures are not proof
that stale model processes have exited, but their CodeMCP tool authority is
already revoked.

Runtime cancellation and shutdown revoke managed-agent authority and attempt
bounded cleanup of current and orphaned resources. A provider that refuses to
close may cause shutdown to report a cleanup error instead of waiting forever.
On runtime restart, in-memory managed-agent claims, retry workers, and
generation authority are **not resumed automatically**. Workspace mutations
and canonical persisted agent completions remain separate durable concerns.
The launcher displays canonical Go-owned state; it must not run its own
watchdog, retry policy, or generation authorization.

## Diagnosis

The `agent_claim` tool emits a token-free structured diagnostic in the
**finish** tool-call activity event at `raw.claim_diagnostic`. It contains
`origin: "server"`, `agent_id`, `reason_code`, and (when known)
`attempt_generation`. Successful claims have `reason_code: "claimed"`.
Failures retain a generic public claim-rejected message; privileged activity
can distinguish `invalid_token`, `expired_token`,
`generation_mismatch`, `no_pending_claim`, `claim_timeout`,
`session_bound`, `session_reused`, `recovery_pending`,
`missing_identity`, and other validation/lifecycle errors. No raw claim
token, token digest, or MCP session identity is stored in that diagnostic.
The `attempt_generation` on a failed request represents the server's current
generation, **not** proof of which generation a submitted token came from.

If **no** `agent_claim` start/finish event exists for that attempt, the
request was not observed by the tool runtime: a ChatGPT client-side security
block, transport rejection, or an attempt that never called the tool are all
possible. Do **not** label that absence as confirmed `client_blocked`
without an explicit client-side rejection event. Claims rejected before
the tool runtime may also lack these diagnostics. Correlate the AgentID and
attempt generation with the browser/provider activity before investigating
client security checks. A model-generated claim of being "blocked" is not
itself evidence that `ConsumeClaim` rejected a token.

Use `cm status`, `cm doctor`, and `cm logs -f` to inspect runtime/provider
availability, then inspect the managed agent's state, attempt generation,
claim/response timestamps, provider activity evidence, and recovery reason
in the operator interface or agent tools. If an attempt is
`fencing`, `backoff`, or `spawning`, avoid assuming a new tab has already
claimed. If retries are exhausted, inspect the workspace for existing
changes before delegating again. If cleanup is delayed, verify browser/Desktop
host health rather than attempting to reuse a stale session.

Historical log query and per-agent log filtering are independent of this
recovery lifecycle; neither log content nor log cursors establish claim
authority or the continuation journal.
