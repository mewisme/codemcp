# Chat tasks and managed agents

**Language:** English · [Tiếng Việt](../vi/guides/chat-tasks-and-managed-agents.md).

Two different capabilities share this page: **chat tasks**, which you carry out by hand, and **managed agents**, an opt-in autonomous ChatGPT Web agent. They are never merged.

## Chat tasks (browser conversation agents)

CodeMCP lets an MCP client create **chat tasks**: a task is a conversation in a provider's own web chat, **ChatGPT Web**
(`chatgpt.com`) or **Claude Chat** (`claude.ai`). It is not Claude Code on the web, not a CLI or TUI, not `codex exec`
and not a model API; no program is ever started for a task. The engine is Rust (`crates/agents`), runs on the
workspace host through the native module and keeps one SQLite database per workspace identity in the extension's
private storage (never inside the project).

### What a task can and cannot do

- **The person sends and pastes.** Both providers' terms forbid automated use of the consumer chat (see
  [provider-terms.md](../concepts/provider-terms.md)). So a task waits (`needs_user_action`, MCP status `input_required`) until the
  person opens a private chat from the **Chat Tasks** view, sends the prompt in the provider's page and pastes the
  reply back. CodeMCP never types into the chat and never reads a reply from a page.
- **Chat tasks never run unattended.** `automation: "unattended"` for `claude-chat` is recorded as `provider_blocked`
  (error `blocked_by_terms`) and nothing runs. For `chatgpt-web` it selects the separate, opt-in **managed agent**
  described at the end of this page (off by default, against OpenAI's terms as written); the interactive task above
  stays person-mediated and is never shown as autonomous.
- **The chat has no authority.** A reply is untrusted text: results carry `untrusted: true` and a `resultProvenance`
  (source, provider, privacy mode, "authority: none"). It cannot run tools, edit files, commit or approve anything, and
  the browser chat has no filesystem access. Whatever it suggests goes through the normal approved tools.
- **Privacy mode before the first message.** The chat tab is opened for the person and the page is read (visibility
  facts only) to see whether Temporary Chat (ChatGPT) or Incognito (Claude) is on. "Copy prompt" is offered only once it
  is confirmed. An ordinary chat needs an explicit second confirmation and is recorded on the task (`chatMode`).
- **Sign-in is the person's.** Provider cards in the **Providers** view or Control Center page offer Log in, Done signing in, Check, Disconnect
  and Forget, with the last verified time. A task that finds a signed-out page reports `awaiting_login`. Selectors for
  the live sites are **not** verified against the real providers (real-site login is human-only), so the page checks
  report only what they can see and say `unknown` otherwise.
- **The prompt may leave the machine only if the person sends it.** `agent_spawn` needs approval and shows the provider
  and the prompt (head and tail when long); do not put secrets or code you have no right to share in a prompt.

### Tools

| Tool | Category | Approval |
| --- | --- | --- |
| `agent_spawn` (`provider`, `prompt`, `automation`, `outputSchema`, `timeoutMs`, `parentId`, `idempotencyKey`) | control | yes (shows provider and prompt; grantable per provider for the session) |
| `agent_send` | control | yes (queued for the person to send in the same chat) |
| `agent_revive` | control | yes, every time (a NEW conversation; the old prompt is not resubmitted) |
| `agent_cancel` | control | no (it only stops waiting; the editor closes the chat tab) |
| `agent_list`, `agent_get`, `agent_wait` | read | no |

- `agent_spawn` returns promptly. `agent_wait` returns as soon as the task has a reply or ends, and returns a task that
  waits for the person at once with `waitingForPerson: true` (a human is not waited out inside a tool call).
- `outputSchema` (JSON Schema): the person is shown that the reply must be only a JSON value; a wrong reply fails the
  task and keeps the raw text, a valid one is returned as `resultJson`.
- Limits: 2 tasks running at once (1 per provider), 16 queued, one child level (`parentId`), 30 minutes per turn by
  default, 100 finished tasks kept. `idempotencyKey` makes a retried spawn return the same task.
- Ownership: a task belongs to the principal that created it. Other principals get "unknown agent" for every
  operation. The editor user sees and can cancel every task through the **Chat Tasks** view or **CodeMCP: Show Chat Tasks…**.
- `review_assist` (see [tools.md](../reference/tools.md)) is built on these tasks: the masked diff is the prompt the person sends.

### States

`queued`, `starting`, `working`, `awaiting_login`, `needs_user_action`, `idle` (reply received, follow-ups allowed),
`completed`, `failed`, `cancelled`, `interrupted`, `provider_blocked`, `uncertain`. MCP task status: `working` for the
first three, `input_required` for the two waiting states, `completed` for `idle` and `completed`, `cancelled`, and
`failed` for the rest.

### The person's flow (Chat Tasks view)

1. **Open private chat** (a waiting task): a new tab opens in the browser backend you chose; the page is checked for the
   privacy mode; you re-check after switching it, or explicitly choose an ordinary chat.
2. **Copy prompt**: confirms and copies. You paste and send it yourself.
3. **Paste reply**: the reply is stored as untrusted text and the task becomes `idle` (or `completed`/`failed` against an
   `outputSchema`). Chat tabs of ended tasks are closed by the editor.
4. **Start again as a new conversation** for interrupted, failed and uncertain tasks.

### Tasks (MCP extension `io.modelcontextprotocol/tasks`)

Modern-era clients that declare the extension receive a `CreateTaskResult` (`resultType: "task"`, `taskId` = the task
id) from `agent_spawn` and use `tasks/get`, `tasks/update`, `tasks/cancel`; everyone else gets an ordinary result and
uses `agent_wait` / `agent_get`. Task methods without the declaration fail with `-32021`; unknown and foreign tasks fail
with `-32602`. `tasks/get` and `tasks/cancel` never prompt and go to the active window only. Clients poll;
`subscriptions/listen` is not implemented.

### Lifecycle

- Every call is bound to the workspace generation. When the lease changes or is cleared (window closed, handoff), live
  tasks are **interrupted** and their chat tabs are closed; they are never moved to another workspace.
- After an extension-host restart, tasks that were queued, starting, working or waiting become `interrupted` and are
  never replayed automatically. A temporary or incognito chat cannot be resumed once its tab is gone, so reviving is a
  new conversation.
- Interruption is asynchronous: a `tasks/get` right after a handoff may still show the old status for a moment.

### Tested

Engine behaviour (states, ownership, attempt fencing, schema validation, untrusted labelling, a static scan proving no
program is started), the gateway (negotiation, approvals, routing), the whole chain over HTTP with the real native
engine, the person's flow with a stubbed UI, a mock provider page for the chat adapter, and the VS Code 1.147, Stable and
Insiders host suites. **Not tested:** the real provider sites (login and privacy-mode selectors are unverified there) and any
unattended use, which is blocked by the providers' terms.

## Managed ChatGPT Web agents (autonomous, opt-in)

A **managed agent** is a *different* capability from the chat tasks above. It is a real
ChatGPT **Temporary Chat** in a managed browser tab, typed into by script, whose model then calls CodeMCP tools through
**your own ChatGPT connector**. Nothing waits for a person. It only exists when you turned it on.

### Risk statement and opt-in

Driving the consumer ChatGPT page by script is **against OpenAI's Terms of Use as written** (see
[provider-terms.md](../concepts/provider-terms.md)): it may stop working, may get the account restricted, and breaks whenever
ChatGPT's page changes. It is **off by default**. Turning it on (`managed.configure` with `enabled: true`) requires
`acknowledgeTerms: true`; the acknowledgement time is stored. Claude Chat is not a managed backend (an unattended
`claude-chat` spawn is still recorded `provider_blocked` by the chat-task engine). No CLI agent is ever started.

### Prerequisites (checked, cached 60 s, forced by `managed.check`)

| Id | Meaning |
| --- | --- |
| `enabled` | The owner opted in. |
| `storage` | `state_dir/managed-agents.db` opened (a damaged file is moved aside as `*.corrupt-<stamp>`; a newer schema leaves it untouched and managed agents off). |
| `browser` | A browser tab can be opened: the Integrated Browser (default) or an installed Chrome (`adapter: "installed"`, optional `chromePath`, optional `userDataDir`). |
| `signedIn` | ChatGPT is signed in, proven by the page's own session check plus the composer (never by a cookie read). A challenge is reported, never solved. |
| `connector` | The non-sending **preflight**: a fresh Temporary Chat, the connector's `@name` typed (not sent), a structured mention recognised, the composer cleared. `connectorName` is configuration (no default; empty means not ready); `connectorAppId` is optional. |

Each failure is an error naming the missing prerequisite (not signed in, connector "X" not found, challenge, browser
unavailable, `profile_in_use`). Nothing is silently substituted.

### Flow

1. The parent calls `agent_spawn {provider: "chatgpt-web", automation: "unattended", prompt, scopes?, parentId?,
   idempotencyKey?, timeoutMs?}`. It needs the usual approval, which shows the **whole task** (prompts over 4000
   characters are refused because they cannot be shown completely), the **effective** scopes and the word
   "AUTONOMOUS"; it is never covered by a session grant. `scopes` is a subset of the caller's own categories (`read`,
   `write`, `execute`, `network`; **default `read` only**; `control` is never delegated). `execute` and `network` hand
   the agent the owner's own rights for commands, processes, tests and web access: the approval text says so. `timeoutMs`
   bounds the agent's total running time; at the deadline it is cancelled. The absolute ceiling (30 minutes by
   default) runs from the claim or the start of the turn and is not moved by anything the child does.
2. The manager persists the agent and issues a one-time 256-bit **claim secret** (only its hash is stored). The runtime
   opens one isolated tab per attempt (owner `managed-agents`, bound to the workspace generation), opens a Temporary
   Chat, verifies the connector and types the **bootstrap** (agent id, workspace, claim token, rules, recovery text on
   a retry) plus the task, and presses Send exactly once.
3. The model calls **`agent_claim {agentId, claimToken}`** through your connector (tunnel, OAuth or bearer). It needs an
   MCP session: the claim binds `(principal, session)` to the attempt in one atomic compare-and-consume. Every failure
   (forged, expired, replayed, from the parent's own session, wrong attempt, fenced, stateless, session already bound)
   returns the same `claim rejected`; the private reason is only in the audit trail. The owner view shows how the child
   connected (`claimedVia`).
4. A bound session is a *child*. On every call its authority is re-derived from stored state: the session must be bound to
   the current claimed attempt, the agent `working`, the workspace and generation unchanged and the tool delegable and
   in scope (`docs/reference/tools.md`, "Managed child tools"). A fenced, finished or replaced child can call nothing, and never
   reverts to the connector owner's rights. Full Control and session grants skip prompts, never the claim or the scopes;
   effectful calls still ask the owner and the prompt carries `agentId` and `attempt`.
   The binding outlives the agent: a session tombstone (`session_tombstones` in the managed database, kept at least 30
   days after the agent is pruned and bounded) keeps a pruned child's session a child. While the managed store is
   unavailable, or a binding lookup fails, every call is refused: the gateway cannot tell an owner session from a
   child's. MCP Tasks (`tasks/get|update|cancel`) are the owner's: a session that is or was a child gets "unknown task".
   Child calls are attributed in the audit trail (`agentId`, `attempt`).
5. The child reports with `agent_reasoning` (progress line), `agent_checkpoint` (recovery note) and ends the turn with
   **`agent_complete {status, summary, resultMarkdown}`**. This is the only result: it is stored as **child-attested**,
   never "verified". An identical repeat is idempotent, a different one is refused. An empty report is not an outcome:
   a blank `summary` is refused, and so is `status: "completed"` without a `resultMarkdown` (a `partial`, `blocked` or
   `cancelled` outcome may be the summary alone); a refused call changes nothing and the agent keeps working. The text on
   the page is never the result; it is kept as a bounded, untrusted diagnostic (`lastVisibleReply`, owner view and
   `agent_get`).
6. The parent reads it with `agent_get` / `agent_wait` (long poll, `timeoutMs` 1-60 s; `working` is never completion),
   continues with `agent_send` (a follow-up typed into the **same chat**: same attempt, same session, no new claim) and
   stops it with `agent_cancel` (fence first, then stop generation and close the tab; the answer says whether the tab was
   confirmed closed). `agent_list` appends a `managedAgents` array. `agent_revive` is refused for a managed id. MCP Tasks
   map managed agents to the same state (below).

### Residual risk: delegation is a ceiling, not a sandbox

Until a session claims its agent (`agent_claim`), the gateway cannot know that the chat is a child: that session has
exactly the connector principal's normal rights, the owner's own connector. The delegation scopes are a ceiling for
**claimed** sessions only; they never confine a model that skips the claim (a prompt-injected model, or a file or tool
output that says "don't claim"). Nothing in CodeMCP can bind a Temporary Chat to its agent before the first call. The real
boundary is therefore the connector's own scopes plus the owner's approvals. For managed work:

- give the connector read-only scopes (the OAuth `scopes` setting, or a separate read-only connector) whenever the task
  needs nothing else, and
- use the `ask` permission mode, so every effectful call by any session of that connector still asks the owner (Full Control
  and Auto skip prompts for claimed children and unclaimed sessions alike).

If the managed-agent database is damaged and reset, the session tombstones are lost with it: a still-open child chat that
had claimed before the reset is again an unclaimed session with the connector's normal rights until the owner closes it.

### Fan-out advice, the parent-child graph and Tasks

**`agent_fanout {mode?, tasks?}`** (read category, no approval, never starts anything). It answers with the mode in
force, the effective capacity for managed children and, when `tasks: [{id, title?, reads?[], writes?[]}]` are given, the
advice: `batches` that may run in parallel (batches run one after another), the write `conflicts` that forced tasks into
different batches (two paths conflict when one contains the other) and plain-words `reasons`. It never spawns an agent,
never widens a scope and never allows a grandchild; the caller still decides, and each child still needs its own
`agent_spawn` and approval.

| Mode | Advice |
| --- | --- |
| `auto` (default) | up to `min(capacity, 4)` children, writers on disjoint paths |
| `conservative` | at most 2 children, read/review tasks only |
| `aggressive` | up to the full capacity |
| `off` | no split is advised and proactive guidance is silent; every `agent_*` tool stays registered and usable |

The mode is stored in the managed config (`fanoutMode`, non-secret, changed in place with `managed.configure`). `mode`
in the tool call sets a **transient override for the calling principal in the active workspace**: it is never written to
disk, other principals and other workspaces do not see it, and a gateway restart forgets it; `mode: "reset"` removes it.
`capacity` reports `backend` (id, enabled, `readiness` from the last check: `ready`, `not_ready` or `unchecked`, and
`maxAgents`), `global` (limit, running, queued), `perParent`, `depth` (children allowed, grandchildren never) and the
resulting `effectiveParallel` and `freeNow`; managed children that cannot run (off, no connector, failed check) give
capacity 0 with the reasons. The server instructions and the `agent_spawn`/`agent_list` descriptions each carry one short
sentence pointing at it (the instruction sentence is left out when the configured mode is `off`).

**The graph.** `agent_spawn {parentId}` makes a child of one of your managed agents (one level: a grandchild is refused,
a child can start nothing, and a `parentId` of somebody else's agent is indistinguishable from an unknown one).
`agent_list {tree: true}` adds `managedTree` next to the flat `managedAgents`: each node has `id`, `parentId`, `depth`,
`backend`, `attempt`, `turn`, `lifecycle`, `revision`, `progress` and `result` (`status`, `summary`, `provenance`,
`turn`, `attempt`; never the report itself) and its `children`. `agent_get` adds `parent` and a `children` summary for the
agent. Only the controlling principal sees any of it. Cancelling an agent (`agent_cancel`, a Tasks cancel, the deadline,
an OAuth revocation) fences and cancels its live children in the same step (`cancelled_with_parent`), and a child whose
parent ended some other way is fenced on the next timer pass (`parent_ended`): no child keeps authority without a parent.

**Tasks.** A client that declared the MCP Tasks extension gets a handle in the `agent_spawn` and `agent_send` replies
(everyone else gets the ordinary result). The handle exists before the reply because the agent is persisted first. The
task id is `<agentId>.<turn>`: a task is one turn of an agent. `tasks/get` returns the manager state (`working`,
`completed` with the child-attested result, `cancelled`, `failed`); `tasks/cancel` is the same fence-first cancel as
`agent_cancel`, checked against the turn inside the manager's transaction; `tasks/update` only acknowledges. A handle of
an earlier turn (a stale snapshot) still reads as the outcome recorded for that turn, but can neither update nor cancel
the newer turn; a handle with a future turn, a foreign or unknown agent, another workspace's agent or a malformed id is
one and the same "unknown task". A bare agent id is accepted and means the current turn. A retry inside a turn is the
same task: the agent, not the attempt, is what the parent holds.

**Vetted workflow: two independent reviews.**

1. `agent_fanout {tasks: [{id: "api", reads: ["src/api"]}, {id: "ui", reads: ["src/ui"]}]}`: both read-only, so one batch
   of two.
2. Two `agent_spawn` calls (`scopes: ["read"]`, a prompt that asks for findings with file and line, each approved by the
   owner). Each child gets its own Temporary Chat and claims with its own MCP session; neither can see or complete the
   other.
3. `agent_wait` on each. The result is that child's own attested report (`provenance: "child-attested"`); a `working`
   agent has no result, and the page text is not one.
4. The parent opens the cited files itself to verify what it will rely on, then writes the summary in its own words.
5. Nothing writes automatically: tasks that write overlapping paths are serialised by the advice, and a fix is made by
   the parent (or a later, separately approved agent), never by two reviewers at once.

### Starting agents from code (`eval`)

A cell of [`eval`](../reference/eval.md#managed-agents-wait-and-workpool) can start managed agents with `agent(...)`, wait for
several with `wait([...])` and run them in a bounded `workpool(...)`. Each start is an ordinary `agent_spawn` of the caller (same
opt-in, readiness, approval, scope ceiling and limits), at most 8 per `eval` call and 4 working at once, and an agent a cell started
is cancelled when that `eval` call ends. An agent's own code cannot start agents.

### Recovery semantics

- **No completion.** A final answer on the page without an accepted `agent_complete` waits the grace
  (`noCompletionGraceMs`, default 30 s) for a late call, then ends the attempt as `no_completion` and follows the normal
  retry policy. After the retries the agent is `failed`; it is never completed from page text.
- **Retry** opens a NEW Temporary Chat with the original task, the checkpoint and the server-observed journal (changed
  paths, operation ids and outcomes: advisory hints, never proof) and a notice that earlier effects are unknown. The old
  attempt is fenced first and its session can never act again. Commands are never replayed.
- **Ambiguous Send** (`submission_ambiguous`) is never resent: the agent fails. Authentication, connector mismatch,
  challenge, model/effort mismatch, UI contract and rate-limit errors fail without a retry (the reason is the code);
  upstream errors and an unprovable completion retry.
- **Timers** (policy defaults): claim deadline 2 min, inactivity 10 min since the last *completed* child response,
  absolute ceiling 30 min, 3 attempts per turn with 2-30 s backoff, idle TTL 10 min, 15 s to confirm a killed tab
  (otherwise the agent is `unknown`). The tab of a finished turn stays for follow-ups until the idle TTL, then closes
  after `responseGraceMs` (default 8 s).
- **Workspace change, deactivation, restart.** A generation change interrupts every managed agent and closes its tab;
  they are blockers for deactivation (`managed_agent` operations, Stop-eligible); a gateway restart marks live agents
  `interrupted` (never resumed; committed results stay readable); OAuth revocation cancels that principal's agents and
  the agents whose child connected through it.

### Limits and owner surface

Up to `maxAgents` (1-4, default 2) at once, 16 queued, one child level, 16 live per principal, 7 days / 200 finished
agents kept. IPC (owner only, never an MCP tool): `managed.status`, `managed.configure`, `managed.check`,
`agents.managed.list|get|cancel`. The owner view never contains a secret, a hash, a prompt or a claim token.

### Browser choice and the persistent profile

`adapter: "integrated"` (default) uses the editor's Integrated Browser. `adapter: "installed"` uses Google Chrome:
without `userDataDir` every attempt gets a throw-away browser (useful only against local fixtures); with `userDataDir` (an
absolute path, never your personal Chrome profile, no `..`) every attempt is one more tab of the ONE Chrome that owns that
profile. That Chrome is reused or attached to when it already runs with CodeMCP's debugging port, started visibly (no
`--headless`, no automation flag) on a reserved loopback port otherwise, and never competes with another owner: a Chrome
that holds the profile without a reachable endpoint (for example one opened for sign-in with no debugging flag) is reported
as `profile_in_use` and left alone. Closing an attempt closes only its tab; the browser stops only when the gateway that
started it shuts down.

### Tested

Gateway end to end with the real driver and a real headless browser against a local fixture page (a labelled test double
of the ChatGPT DOM): spawn, preflight, one Send, claim through a second ingress, tools reaching the host with agent and
attempt, completion, follow-up, cancel and tab release; missing sign-in and connector; ambiguous Send; page answer without
completion. Logic cases (claims, scopes, handoff, retry, recovery, restart, isolation, deactivation, revocation) run the
real gateway with a scripted "driver + tab" double. **Not verified:** the live ChatGPT site, a real connector over a real
tunnel or OAuth, and the Integrated Browser for managed tabs (see [support-matrix.md](../development/compatibility.md)).
