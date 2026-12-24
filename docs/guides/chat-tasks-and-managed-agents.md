# Chat tasks and managed agents

**Language:** English · [Tiếng Việt](../vi/guides/chat-tasks-and-managed-agents.md).

Two different capabilities share the `agent_*` tools and this page: **chat tasks**, which you carry out by hand, and **managed agents**, opt-in autonomous agents that run on a backend the owner turned on (a provider web chat or a model API). They are never merged. Setting the backends up is in [Agent backends](agent-backends.md).

## Chat tasks (browser conversation agents)

CodeMCP lets an MCP client create **chat tasks**: a task is a conversation in a provider's own web chat, **ChatGPT Web**
(`chatgpt.com`). It is not a CLI or TUI, not `codex exec`
and not a model API; no program is ever started for a task. The engine is Rust (`crates/agents`), runs on the
workspace host through the native module and keeps one SQLite database per workspace identity in the extension's
private storage (never inside the project).

### What a task can and cannot do

- **The person sends and pastes.** Both providers' terms forbid automated use of the consumer chat (see
  [provider-terms.md](../concepts/provider-terms.md)). So a task waits (`needs_user_action`, MCP status `input_required`) until the
  person opens a private chat from the **Chat Tasks** view, sends the prompt in the provider's page and pastes the
  reply back. CodeMCP never types into the chat and never reads a reply from a page.
- **Chat tasks never run unattended.** `automation: "unattended"` does not turn a chat task into an autonomous one: it selects the
  separate, opt-in **managed agent** described below, on a backend the owner enabled (off by default; the web backends are against
  the providers' terms as written). When the requested backend is off or not ready the spawn is refused with the reason and nothing
  runs. The interactive task stays person-mediated and is never shown as autonomous.
- **The chat has no authority.** A reply is untrusted text: results carry `untrusted: true` and a `resultProvenance`
  (source, provider, privacy mode, "authority: none"). It cannot run tools, edit files, commit or approve anything, and
  the browser chat has no filesystem access. Whatever it suggests goes through the normal approved tools.
- **Privacy mode before the first message.** The chat tab is opened for the person and the page is read (visibility
  facts only) to see whether Temporary Chat (ChatGPT) is on. "Copy prompt" is offered only once it
  is confirmed. An ordinary chat needs an explicit second confirmation and is recorded on the task (`chatMode`).
- **Sign-in is the person's.** The **account** on a web backend's card (Control Center **Backends** page, or the **Accounts** view) offers Sign in, Done signing in, Check sign-in, Disconnect
  and Forget sign-in data, with the last verified time (see [agent backends](agent-backends.md#the-account-of-a-web-backend)). A task that finds a signed-out page reports `awaiting_login`. Selectors for
  the live sites are **not** verified against the real providers (real-site login is human-only), so the page checks
  report only what they can see and say `unknown` otherwise.
- **The prompt may leave the machine only if the person sends it.** `agent_spawn` needs approval and shows the provider
  and the prompt (head and tail when long); do not put secrets or code you have no right to share in a prompt.

### Tools

| Tool | Category | Approval |
| --- | --- | --- |
| `agent_spawn` (`backend`, `prompt`, `automation`, `outputSchema`, `timeoutMs`, `parentId`, `idempotencyKey`; managed agents add `scopes`, `policy`, `model`, `effort`, `workload`, `budget`) | control | yes (shows provider and prompt; grantable per backend for the session for a chat task, never for a managed agent) |
| `agent_send` | control | yes (queued for the person to send in the same chat) |
| `agent_revive` | control | yes, every time (a NEW conversation; the old prompt is not resubmitted) |
| `agent_cancel` | control | no (it only stops waiting; the editor closes the chat tab) |
| `agent_list`, `agent_get`, `agent_poll` | read | no |

- `agent_spawn` returns promptly. `agent_poll {agentIds}` returns as soon as every listed task is over or one that was
  going ends, and returns a task that waits for the person at once with `waitingForPerson: true` (a human is not waited
  out inside a tool call).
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
uses `agent_poll` / `agent_get`. Task methods without the declaration fail with `-32021`; unknown and foreign tasks fail
with `-32602`. `tasks/get` and `tasks/cancel` never prompt and go to the active window only. Clients poll;
`subscriptions/listen` is not implemented.

### Lifecycle

- Every call is bound to the workspace generation. When the lease changes or is cleared (window closed, handoff), live
  tasks are **interrupted** and their chat tabs are closed; they are never moved to another workspace.
- After an extension-host restart, tasks that were queued, starting, working or waiting become `interrupted` and are
  never replayed automatically. A temporary chat cannot be resumed once its tab is gone, so reviving is a
  new conversation.
- Interruption is asynchronous: a `tasks/get` right after a handoff may still show the old status for a moment.

### Tested

Engine behaviour (states, ownership, attempt fencing, schema validation, untrusted labelling, a static scan proving no
program is started), the gateway (negotiation, approvals, routing), the whole chain over HTTP with the real native
engine, the person's flow with a stubbed UI, a mock provider page for the chat adapter, and the VS Code 1.82, Stable and
Insiders host suites. **Not tested:** the real provider sites (login and privacy-mode selectors are unverified there).

## Managed agents (autonomous, opt-in)

A **managed agent** is a *different* capability from the chat tasks above: it works on its own, with nobody at the keyboard,
on a **backend** the owner turned on. Every backend is optional and **off by default**. With none on, the rest of CodeMCP works as
before and an unattended `agent_spawn` is refused with the reason. No CLI or program is ever started for an agent.

### Backends

| Backend | What runs the agent | Scope ceiling | Terms |
| --- | --- | --- | --- |
| `chatgpt-web` | a ChatGPT **Temporary Chat** in a managed browser tab, typed into by script; its model calls CodeMCP through the owner's own ChatGPT connector | `read`, `write`, `execute`, `network` | against OpenAI's terms as written; opt-in with an acknowledgement |
| `gemini-web` | a Gemini chat in a managed browser tab, through the owner's own custom app | `read` only | against Google's terms for automated access; opt-in with an acknowledgement |
| `model-api` | CodeMCP itself, calling the **model endpoints** the owner configured (OpenAI Chat Completions, OpenAI Responses, Anthropic Messages); the agent loop runs in the gateway | `read` by default; the owner may raise it, never to `control` | the supported way: no acknowledgement |

The backends are set up on the Control Center page **Agent backends** ([guide](agent-backends.md)): turn each on, run **Check
readiness** (nothing is sent to a model), order them and add model endpoints. The same settings exist as the owner-only gateway
requests `managed.configure` and `managed.check`, plus `managed.endpoint.*` and `managed.routing.set` for model endpoints; none of
them is an MCP tool.

The three web backends repeat the provider's terms and need `acknowledgeTerms: true` when they are turned on; the acknowledgement
time is stored and a stored `enabled` without it is not trusted. See [provider terms](../concepts/provider-terms.md). Driving a
consumer chat page by script can stop working whenever the page changes, can get the account restricted, and is your decision and
your risk. CodeMCP never signs in for you and never solves a challenge, and it never presses a provider's own approval or
confirmation button.

### Routing and failover

The owner keeps an ordered list of backends (`routingOrder`, the **Failover order** on the page; backends that are not listed follow
in the order they are registered). An unattended `agent_spawn`:

- **without `backend`** runs on the first *enabled* backend of that order whose scope ceiling covers the requested `scopes`
  (`gemini-web` can only read: Google asks for a manual confirmation of write actions and CodeMCP never presses it). If none can
  take the scopes the spawn is refused: `no enabled managed agent backend can take the requested scopes`.
- **with `backend`** runs on that backend only, unless the owner turned on `routingSpillover` ("Agents that name a backend may fall back");
  then it may move on like an unnamed spawn.
- When an attempt fails in a way that may be retried, the same task is retried on the next backend that has room: **one attempt per
  backend** (its own session, tab or model request loop, and its own claim). An attempt whose prompt may already have been accepted
  (`submission_ambiguous`) is never retried on another backend or on the same one.
- Capacity is read live: a backend that was turned off, has no usable key or is at its limit stops taking agents at once, also for
  agents that are already queued.

`agent_fanout` shows, for each task you give it, the backend an unattended spawn of that task would run on and where a failed attempt
would go next (`routes`).

An unattended spawn on a backend that is off, not ready or unknown is refused with the reason; an unknown backend is never given the
weaker chat-task prompt.

### Model API agents (`model-api`)

The owner adds **model endpoints** (an address, a protocol, accounts and optional extra headers) and the gateway runs the agent loop
itself: it calls the model, validates the model's tool arguments, and runs each tool call through the same pipeline as a call from an
MCP client (limits, delegation table, policy, review, approval, audit, fencing). The model's tool calls therefore ask the owner like
yours do. Facts to know:

- **Keys stay out of the project and the settings.** API keys and secret header values are kept in the editor's secret storage and
  sent to the gateway's memory only (a gateway restart forgets them; the editor sends them again when it links). They are never
  written to disk, logs or views. `managed/endpoints.json` holds only the non-secret description: ids, labels, protocol, base URL,
  header *names*, account labels and limits, manually entered models and the default models per kind of work.
- **A key pool.** An endpoint may have several accounts; a request goes to the first healthy one with room. A rate limit puts an
  account on a cooldown (it doubles up to five minutes and obeys `Retry-After`); a request that failed before any answer may be
  retried (with backoff, honoring `Retry-After`) and, when the owner listed more models, moved to the next route, because a request is
  a pure generation (a dispatched tool call is never run twice). The page shows every account as Healthy, Cooling down or Unusable
  without a key.
- **Models are never assumed.** Models come from the provider (**Find models**) or from the owner (**Add a model**), with capabilities
  (tools, images, thinking) the provider reports or the owner states. A model known not to support tools is skipped.
- **Defaults per kind of work.** The owner orders models for `light`, `coding`, `reasoning` and `multimodal` work (`managed.routing.set`);
  a spawn's `workload` picks the list, `model` and `effort` pick one model directly, `budget` changes the limits.
- **Budgets are mandatory.** Every agent runs under a budget of model requests, tool calls, tokens and wall time (defaults 30, 100,
  1 000 000 tokens and 20 minutes, hard limits above them); a spawn may ask for other values up to the hard limits, and the approval
  shows them.
- **Endpoints.** `https` only (plain `http` is accepted for this computer's loopback addresses), no user name or password in the
  address, redirects are refused. A scope ceiling per backend (default `read`) applies on top of what the spawn asks for.
- **Data leaves the machine.** The task and every tool result the agent reads (including file contents) are sent to the endpoint's host.
  The approval names the hosts and the models in the order they are tried.
- **A turn ends only with `agent_complete`.** If the model ends its turn without it, it is asked once to continue, then the attempt
  ends as `no_completion`. Transcripts are kept in memory only: what is stored are the events, the usage, the checkpoint and the
  journal.

### Gemini Web

`gemini-web` works like `chatgpt-web`: a managed browser tab, the owner's connector, the same claim, the same limits.
Two things differ:

- **`gemini-web` is read-only.** Gemini asks for a manual confirmation of every write action and CodeMCP never presses it, so the
  backend's scope ceiling is `read`.
- **Provider approvals stay with the provider.** If the page waits for the owner to approve a tool call, the attempt reports
  `provider_approval_pending` instead of a plain no completion and waits for you; nothing is clicked for you. Setting the connector's
  tools to always allowed (see below) avoids it.

How it finds your connector:

- **Gemini Web**: you add a custom app (MCP) to your Gemini account; the page's `@` list finds it. The adapter documents that Gemini's
  custom apps need a personal account (18+, US, English) with chat history on; that is Google's rule and can change, and the
  readiness check reports only what the page shows.

This backend was added without a live run against the real site. Its adapter says what was read on the live page (only the
signed-out page of Gemini) and fails closed on everything else:
**selectors and connector behavior are not verified**, and whether an agent can run end to end depends on your own connector setup in
each provider. Treat them as experimental; the readiness check says what it can and cannot see.

### Setting up a web backend: one connector for everything

CodeMCP offers one connector for everything: control lives in the gateway, not in a second, agent-only connector. Setup therefore
needs, in each provider you use:

1. the connector added in that provider (your tunnel, OAuth or bearer connection, see [connections](../connections/overview.md)),
   with its name entered in the backend's settings (`connectorName`: `CodeMCP` for `gemini-web`, none for
   `chatgpt-web`);
2. the connector enabled for the chat and **all of its tools allowed** ("Always allow" or the equivalent in ChatGPT
   and Gemini). A provider that asks for approval on every call stalls the agent (`provider_approval_pending`);
3. sign-in done by you in Camoufox (the account's own headed profile).

The readiness check (cached 60 s, forced by **Check readiness** or `managed.check {backend}`) reports, without sending a message:

| Id | Meaning |
| --- | --- |
| `enabled` | The owner opted in. |
| `storage` | `state_dir/managed-agents.db` opened (a damaged file is moved aside as `*.corrupt-<stamp>`; a newer schema leaves it untouched and managed agents off). |
| `browser` | A Camoufox tab can be opened (Camoufox is installed and starts). |
| `signedIn` | The site is signed in, proven by the page's own session check plus the composer (never by a cookie read). A challenge is reported, never solved. |
| `connector` | The non-sending **preflight**: a fresh private chat and the connector found in it, nothing sent (ChatGPT: the connector's name typed and a structured mention recognised; Gemini: the `@` app list), the composer cleared. `connectorName` is configuration (empty means not ready). |

Each failure names the missing prerequisite (not signed in, connector "X" not found, challenge, browser unavailable, `profile_in_use`).
Nothing is silently substituted.

### Policy: what an agent may do beyond its scopes

`agent_spawn` takes an optional `policy`, fixed for the agent's whole life, enforced by CodeMCP on every call the agent makes and
never readable or changeable by the agent:

```json
{"tools": {"allow": ["read_file", "search_text"], "deny": ["run_command"]},
 "paths": {"read": ["src/**"], "write": ["src/**/*.ts"], "deny": ["**/*.pem"]}}
```

- `tools.allow` limits the agent to those tools, `tools.deny` removes tools; deny wins.
- `paths.*` are gitignore-style globs relative to the workspace root (with several roots, prefixed by the root); `deny` always wins. No
  `paths` means the whole workspace, as before.
- **Enforcement is at the file boundary.** The gateway classifies every tool; the host then checks the canonical path (symlinks
  resolved, `..` refused) of every file the tool reads or writes. A rename needs write on both ends; `lsp_rename`, `edit_apply` and
  `ast_rewrite` compute the whole edit first and refuse all of it if one target is outside; search and listing tools never walk files
  outside the policy.
- **Tools that cannot be confined are refused** once `paths` is set: commands and processes (`run_command`, `execute`, `process_*`,
  `test_*`, `debug_*`), the browser, and tools that read the repository without a path filter. The owner may still grant `execute`
  to such an agent without `paths`.
- A child agent's policy is its own narrowed by its parent's: never wider. The approval shows the effective policy in full.
- The owner has a list of patterns **no agent may ever touch**, whatever its policy (`pathDeny`, **Paths agents may never touch** on
  the page).

**Limits, stated plainly.** The path policy covers CodeMCP's file tools. There is **no OS sandbox**: a command an agent is allowed to
run is not confined to the paths (see [security](../concepts/security.md)).

### Flow

1. The parent calls `agent_spawn {automation: "unattended", prompt, backend?, scopes?, policy?, model?, effort?, workload?, budget?,
   parentId?, idempotencyKey?, timeoutMs?}` (`backend` omitted: the owner's order picks the backend). It needs the usual approval,
   which shows the word **AUTONOMOUS**, the backend, the **effective** scopes, the restrictions, the failover list and the **whole
   task** (prompts over 4000 characters are refused because they cannot be shown completely), plus lines of the backend itself (the
   hosts and models for `model-api`; that a chat page is typed into for a web backend). It is never covered by a session grant.
   `scopes` is a subset of the caller's own categories (`read`, `write`, `execute`, `network`; **default `read` only**; `control` is
   never delegated). `execute` and `network` hand the agent the owner's own rights for commands, processes, tests and web access: the
   approval text says so. `timeoutMs` bounds the agent's total running time; the absolute ceiling (30 minutes by default) runs from the
   claim or the start of the turn and is not moved by anything the child does.
2. The manager persists the agent and issues a one-time 256-bit **claim secret** (only its hash is stored). The backend starts one
   attempt: a web backend opens one isolated tab (owner `managed-agents`, bound to the workspace generation), opens a private chat,
   verifies the connector, types the **bootstrap** (agent id, workspace, claim token, rules, recovery text on a retry) plus the task and
   presses Send exactly once; `model-api` starts its loop in the gateway and claims in-process with a session of its own, so the model
   cannot skip the claim.
3. A web agent's model calls **`agent_claim {agentId, claimToken}`** through your connector. It needs an MCP session: the claim binds
   `(principal, session)` to the attempt in one atomic compare-and-consume. Every failure (forged, expired, replayed, from the
   parent's own session, wrong attempt, fenced, stateless, session already bound) returns the same `claim rejected`; the private reason
   is only in the audit trail. The owner view shows how the child connected (`claimedVia`).
4. A bound session is a *child*. On every call its authority is re-derived from stored state: the session must be bound to the current
   claimed attempt, the agent `working`, the workspace and generation unchanged, and the tool delegable, within the scopes and the
   policy (`docs/reference/tools.md`, "Managed child tools"). A fenced, finished or replaced child can call nothing, and never reverts
   to the connector owner's rights. Full Control and session grants skip prompts, never the claim, the scopes or the policy; effectful
   calls still ask the owner and the prompt carries `agentId` and `attempt`.
   The binding outlives the agent: a session tombstone (`session_tombstones` in the managed database, kept at least 30 days after the
   agent is pruned and bounded) keeps a pruned child's session a child. While the managed store is unavailable, or a binding lookup
   fails, every call is refused: the gateway cannot tell an owner session from a child's. MCP Tasks (`tasks/get|update|cancel`) are the
   owner's: a session that is or was a child gets "unknown task". Child calls are attributed in the audit trail (`agentId`, `attempt`).
5. The child reports with `agent_reasoning` (progress line), `agent_checkpoint` (recovery note) and ends the turn with
   **`agent_complete {status, summary, resultMarkdown}`**. This is the only result: it is stored as **child-attested**, never
   "verified". An identical repeat is idempotent, a different one is refused. An empty report is not an outcome: a blank `summary` is
   refused, and so is `status: "completed"` without a `resultMarkdown` (a `partial`, `blocked` or `cancelled` outcome may be the summary
   alone); a refused call changes nothing and the agent keeps working. The text on a chat page is never the result; it is kept as a
   bounded, untrusted diagnostic (`lastVisibleReply`, owner view and `agent_get`).
6. The parent reads it with `agent_get` or `agent_poll` (`agentIds` of one or many agents, long poll, `timeoutMs` 1-30 s; `working` is
   never completion), continues with
   `agent_send` (a follow-up into the **same chat**, or the same model loop: same attempt, same session, no new claim) and stops it
   with `agent_cancel` (fence first, then stop generation and close the tab; the answer says whether the tab was confirmed closed).
   `agent_list` appends a `managedAgents` array. `agent_revive` is refused for a managed id. MCP Tasks map managed agents to the same
   state (below).

Every attempt shows its **backend**, its **route** (for `model-api`: endpoint, account, model and effort) and its **usage** (requests,
tokens, tool calls, time), in `agent_get`, in the owner view and on the Agent backends and Managed Agents pages. Prices are never
computed.

### Residual risk: delegation is a ceiling, not a sandbox

CodeMCP offers **one connector for everything**; there is no agent-only principal. Until a web session claims its agent
(`agent_claim`), the gateway cannot know that the chat is a child: that session has exactly the connector principal's normal rights,
the owner's own connector. The delegation scopes and the policy are a ceiling for **claimed** sessions only; they never confine a model
that skips the claim (a prompt-injected model, or a file or tool output that says "don't claim"). Nothing in CodeMCP can bind a
private chat to its agent before the first call. (A `model-api` agent claims in-process, so this gap does not exist for it.) The real
boundary is therefore the connector's own scopes plus the owner's approvals. For managed work:

- keep the **claim guard** on (`claimGuard`, on by default): while an agent waits for its claim (up to 2 minutes), effectful calls of
  sessions that are bound to no agent ask for the owner's approval **in Auto Execute and Trusted Workspace** (Full Control asks
  nothing, as that mode means). Turn it off only if you accept that risk;
- use the `ask` permission mode, so every effectful call by any session of that connector still asks the owner (Full Control skips
  prompts for claimed children and unclaimed sessions alike), and
- give the connector read-only scopes (the OAuth `scopes` setting, or a separate read-only connector) whenever the task needs nothing
  else.

If the managed-agent database is damaged and reset, the session tombstones are lost with it: a still-open child chat that had claimed
before the reset is again an unclaimed session with the connector's normal rights until the owner closes it.

### Fan-out advice, the parent-child graph and Tasks

**`agent_fanout {mode?, tasks?}`** (read category, no approval, never starts anything). It answers with the mode in
force, the effective capacity for managed children and, when `tasks: [{id, title?, reads?[], writes?[], workload?}]` are given, the
advice: `batches` that may run in parallel (batches run one after another), the write `conflicts` that forced tasks into
different batches (two paths conflict when one contains the other), plain-words `reasons` and `routes` (for each task the backend an
unattended spawn would run on, by the owner's order and the backends' scope ceilings, and where a failed attempt would go next).
It never spawns an agent,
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
3. `agent_poll` with both ids, again and again until `allDone` (see below). The result is each child's own attested report
   (`provenance: "child-attested"`); a `working` agent has no result, and the page text is not one.
4. The parent opens the cited files itself to verify what it will rely on, then writes the summary in its own words.
5. Nothing writes automatically: tasks that write overlapping paths are serialised by the advice, and a fix is made by
   the parent (or a later, separately approved agent), never by two reviewers at once.

### Waiting for agents: `agent_poll`

A tool call ends when the client's timeout does, and the model's answer to the user ends the session, so a parent that
calls one long wait and answers has lost every agent still working. `agent_poll {agentIds, timeoutMs?}` is built for a
loop: one call covers up to 16 agents (managed or chat tasks, in separate calls), waits at most 30 s (default 25 s, kept
under the client's limit) and returns the state and latest progress of each agent, the result of each finished one,
`allDone`, `pending`, `pendingIds` and a `next` sentence. While `allDone` is false the parent calls it again with
`pendingIds`; the text of the answer says so too. It returns early when an agent that was still going ends; one that was
over before the call is reported but does not cut the wait short. A session may run several rounds of spawn, poll and
summarize.

For a heavy job (an audit of a whole project, a review of many crates) the guide `codemcp://help/agents/managed` tells the
parent to split it into independent scopes (a crate, a directory or a concern such as security or tests), ask
`agent_fanout` for the batches, spawn one agent per scope and poll them all. Queued agents (more scopes than `maxAgents`)
are part of the same poll.

### Starting agents from code (`execute`)

A cell of [`execute`](../reference/eval.md#managed-agents-wait-and-workpool) can start managed agents with `agent(...)`, wait for
several with `wait([...])` and run them in a bounded `workpool(...)`. Each start is an ordinary `agent_spawn` of the caller (same
opt-in, readiness, approval, scope ceiling and limits), at most 8 per `execute` call and 4 working at once, and an agent a cell started
is cancelled when that `execute` call ends. An agent's own code cannot start agents. Without a `backend` the owner's routing order
picks the backend.

### Recovery semantics

- **No completion.** A final answer without an accepted `agent_complete` (on a chat page: the grace `noCompletionGraceMs`,
  default 30 s, for a late call; on `model-api` the model is asked once to continue) ends the attempt as `no_completion` and
  follows the normal retry policy, which may move to the next backend. After the retries the agent is `failed`; it is never
  completed from page text.
- **Retry** starts a NEW attempt with the original task, the checkpoint and the server-observed journal (changed
  paths, operation ids and outcomes: advisory hints, never proof) and a notice that earlier effects are unknown: a new private
  chat on a web backend, a new loop on `model-api`. The old attempt is fenced first and its session can never act again. Commands
  are never replayed, and the transcript of a model API agent lives in memory only, so a retry never continues it.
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

Up to `maxAgents` (1-4, in the backend-neutral settings; each web backend has its own `maxAgents`, default 2, and a model API
endpoint its accounts' limits) at once, 16 queued, one child level, 16 live per principal, 7 days / 200 finished agents kept. IPC
(owner only, never an MCP tool): `managed.status`, `managed.configure`, `managed.check`, `managed.endpoint.*`,
`managed.routing.set`, `agents.managed.list|get|cancel|delete`. The owner view never contains a secret, a hash, a prompt or a claim
token.

Settings files (non-secret, in the gateway's state folder under `managed/`): `config.json` (version 2: `fanoutMode`, `maxAgents`,
`claimGuard`, `routingOrder`, `routingSpillover`, `pathDeny`), `backends/<id>.json` (one per backend: for a web backend `enabled`,
`termsAcknowledgedMs`, `connectorName`, `maxAgents`, `responseGraceMs`, `noCompletionGraceMs`; for `model-api` `enabled`, `scopeCeiling` and `budget`) and `endpoints.json` (model endpoints and the
default models per kind of work). The single-backend layout of earlier releases is migrated once, forward only, into
`backends/chatgpt-web.json`, and the original is kept as `config.json.v1`. See [configuration](../reference/configuration.md).

### The browser and the persistent profile (web backends)

Every web backend runs on Camoufox; there is no browser to choose. Each account has one durable `managed-agent` profile under the gateway's
browser-profile folder, and every attempt of that account is one more window of the ONE Camoufox that owns the profile. Closing an attempt
closes only its window; the browser stops with the last attempt, and the profile is never deleted by a backend. A profile that is in use by
something else is reported as `profile_in_use` and left alone. Files from earlier releases that name an `adapter`, `userDataDir`,
`chromePath` or `connectorAppId` still load; those keys are ignored (nothing is copied from a Chrome profile).

### Tested

Gateway end to end with the real driver and Camoufox against a local fixture page (a labelled test double
of the ChatGPT DOM): spawn, preflight, one Send, claim through a second ingress, tools reaching the host with agent and
attempt, completion, follow-up, cancel and tab release; missing sign-in and connector; ambiguous Send; page answer without
completion. Logic cases (claims, scopes, handoff, retry, recovery, restart, isolation, deactivation, revocation, ordered
failover, policy) run the real gateway with a scripted "driver + tab" double; the model API backend runs against a local HTTP
test server that replays the documented shapes of the three protocols. **Not verified:** the live ChatGPT and Gemini
sites, a real connector over a real tunnel or OAuth, and real model API endpoints
(see [support-matrix.md](../development/compatibility.md)).
