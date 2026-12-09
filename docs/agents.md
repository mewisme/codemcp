# Chat tasks (browser conversation agents)

CodeMCP lets an MCP client create **chat tasks**: a task is a conversation in a provider's own web chat, **ChatGPT Web**
(`chatgpt.com`) or **Claude Chat** (`claude.ai`). It is not Claude Code on the web, not a CLI or TUI, not `codex exec`
and not a model API; no program is ever started for a task. The engine is Rust (`crates/agents`), runs on the
workspace host through the native module and keeps one SQLite database per workspace identity in the extension's
private storage (never inside the project). Decisions: ADR-0031 (browser-chat agents), ADR-0032 (provider policy).

## What a task can and cannot do

- **The person sends and pastes.** Both providers' terms forbid automated use of the consumer chat (see
  [provider-terms.md](provider-terms.md)). So a task waits (`needs_user_action`, MCP status `input_required`) until the
  person opens a private chat from the **Agent Tasks** view, sends the prompt in the provider's page and pastes the
  reply back. CodeMCP never types into the chat and never reads a reply from a page.
- **`automation: "unattended"` is refused.** The task is recorded as `provider_blocked` (error `blocked_by_terms`) and
  nothing runs. There is no flag, setting or fallback that changes this; autonomous web subagents are not available for
  either provider.
- **The chat has no authority.** A reply is untrusted text: results carry `untrusted: true` and a `resultProvenance`
  (source, provider, privacy mode, "authority: none"). It cannot run tools, edit files, commit or approve anything, and
  the browser chat has no filesystem access. Whatever it suggests goes through the normal approved tools.
- **Privacy mode before the first message.** The chat tab is opened for the person and the page is read (visibility
  facts only) to see whether Temporary Chat (ChatGPT) or Incognito (Claude) is on. "Copy prompt" is offered only once it
  is confirmed. An ordinary chat needs an explicit second confirmation and is recorded on the task (`chatMode`).
- **Sign-in is the person's.** Provider cards in **Browser & Providers** offer Log in, Done signing in, Check, Disconnect
  and Forget, with the last verified time. A task that finds a signed-out page reports `awaiting_login`. Selectors for
  the live sites are **not** verified against the real providers (real-site login is human-only), so the page checks
  report only what they can see and say `unknown` otherwise.
- **The prompt may leave the machine only if the person sends it.** `agent_spawn` needs approval and shows the provider
  and the prompt (head and tail when long); do not put secrets or code you have no right to share in a prompt.

## Tools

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
  operation. The editor user sees and can cancel every task through the **Agent Tasks** view or **CodeMCP: Show Chat Tasks…**.
- `review_assist` (see [tools.md](tools.md)) is built on these tasks: the masked diff is the prompt the person sends.

## States

`queued`, `starting`, `working`, `awaiting_login`, `needs_user_action`, `idle` (reply received, follow-ups allowed),
`completed`, `failed`, `cancelled`, `interrupted`, `provider_blocked`, `uncertain`. MCP task status: `working` for the
first three, `input_required` for the two waiting states, `completed` for `idle` and `completed`, `cancelled`, and
`failed` for the rest.

## The person's flow (Agent Tasks view)

1. **Open private chat** (a waiting task): a new tab opens in the browser backend you chose; the page is checked for the
   privacy mode; you re-check after switching it, or explicitly choose an ordinary chat.
2. **Copy prompt**: confirms and copies. You paste and send it yourself.
3. **Paste reply**: the reply is stored as untrusted text and the task becomes `idle` (or `completed`/`failed` against an
   `outputSchema`). Chat tabs of ended tasks are closed by the editor.
4. **Start again as a new conversation** for interrupted, failed and uncertain tasks.

## Tasks (MCP extension `io.modelcontextprotocol/tasks`)

Modern-era clients that declare the extension receive a `CreateTaskResult` (`resultType: "task"`, `taskId` = the task
id) from `agent_spawn` and use `tasks/get`, `tasks/update`, `tasks/cancel`; everyone else gets an ordinary result and
uses `agent_wait` / `agent_get`. Task methods without the declaration fail with `-32021`; unknown and foreign tasks fail
with `-32602`. `tasks/get` and `tasks/cancel` never prompt and go to the active window only. Clients poll;
`subscriptions/listen` is not implemented.

## Lifecycle

- Every call is bound to the workspace generation. When the lease changes or is cleared (window closed, handoff), live
  tasks are **interrupted** and their chat tabs are closed; they are never moved to another workspace.
- After an extension-host restart, tasks that were queued, starting, working or waiting become `interrupted` and are
  never replayed automatically. A temporary or incognito chat cannot be resumed once its tab is gone, so reviving is a
  new conversation.
- Interruption is asynchronous: a `tasks/get` right after a handoff may still show the old status for a moment.

## Tested

Engine behaviour (states, ownership, attempt fencing, schema validation, untrusted labelling, a static scan proving no
program is started), the gateway (negotiation, approvals, routing), the whole chain over HTTP with the real native
engine, the person's flow with a stubbed UI, a mock provider page for the chat adapter, and the VS Code 1.147, Stable and
Insiders host suites. **Not tested:** the real provider sites (login and privacy-mode selectors are unverified there) and any
unattended use, which is blocked by the providers' terms.
