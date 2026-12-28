# Subagent

**Language:** English · [Tiếng Việt](../vi/guides/subagent.md).

A **subagent** is one bounded task that an MCP client hands to a model you configured. The gateway calls the model's API, runs the
tool calls the model proposes, and returns the model's report to the client. The model can be any one you added as a model endpoint;
the client that starts the run can be a different model from a different provider.

A subagent is not a conversation. There are no follow-up messages, a finished run cannot be continued, and nothing opens a website or
signs in to one. **The feature is off until you turn it on**, and it needs at least one model endpoint with a key.

> [!IMPORTANT]
> The task text and every tool result the model reads, including file contents, are sent to the provider of the endpoint you
> configured. Add only endpoints you accept for that data.

## The Subagent page

**Control Center → Work → Subagent** (or the command **CodeMCP: Open Subagent**) has three sections:

| Section | Shows | What you do there |
| --- | --- | --- |
| Runs | every run of every client: title, model, state, progress, usage, result. Filters: **All**, **Running**, **Waiting** (queued, or waiting for your approval), **Completed** and **Not completed** (every other end) | search, read the result, cancel a run, open a waiting approval |
| Models & Providers | model endpoints with their accounts and models | add, edit, test or remove an endpoint, set keys, find models |
| Routing & Limits | the models for each kind of work, and **Limits of every run** | set the order of models and the effort, the scope ceiling, denied paths, the budget and how many runs go at once |

Opening the page starts no run and sends nothing to a model. The page never shows a key.

## Setting up a model endpoint

A **profile** is one API address with its accounts and models (the gateway and the settings files call it an *endpoint*). A
**provider** is a reusable name, protocol and address a profile is made from; it never holds a key. An **account** is one key.
Profiles, custom gateways, model details and routing are edited in [form editor tabs](editor-ui.md#form-editor-tabs): nothing is
written until you press the tab's main button.

1. **Add profile**: choose a built-in provider (**OpenRouter**, **OpenAI**, **Anthropic**, **DeepSeek**, **Google Gemini**,
   **Mistral**, **xAI**, **Groq**), one of your saved providers, or a **Custom gateway**. A built-in provider needs an API key
   before anything is created: it is asked in a masked dialog as the last step, and cancelling leaves nothing behind. A custom
   gateway has a name, protocol (**OpenAI-compatible Chat Completions**, **OpenAI-compatible Responses** or **Anthropic-compatible
   Messages**) and base address such as `https://api.example.com/v1`. CodeMCP asks whether to **Add a key, then create** or
   **Create without a key for now**: without one the profile **needs a key** and takes no part in routing until it has one.
   `https` is required (plain `http` only for this computer's own addresses); no user name, password, query or fragment;
   redirects are never followed.
2. **Saved providers** (**Manage providers**): custom gateways stay in the picker even after their last profile is removed, and can
   be edited or removed there. A profile keeps its own copy of the provider it was made from, so changing or removing a provider
   never changes a profile or moves a key.
3. **Keys** are typed in a hidden field, kept in the editor's secret storage and sent to the gateway's memory only; they are never
   shown again, written to settings, the project, logs or views. A gateway restart forgets them and the editor sends them again.
   When it does, CodeMCP asks each provider for its model list again, without any click; no prompt or task is sent.
   Extra headers (name on the profile, value as a secret) work the same way. **Changing the address or protocol of a profile**
   asks first, removes its keys and header values, and asks you to enter them again for the new address.
4. **Models are found automatically** after a key is added or replaced, for each account with its own key. The page shows whether
   the key is saved but not sent, delivered, finding models, ready, or failed, and when the list was last synced. The list is
   cached for 24 hours; **Refresh models** asks again, and so does starting a run or saving the endpoint once the list is older. Opening the page asks
   nobody. After a network or rate-limit failure the old list stays (marked out of
   date); after a key or permission failure it is dropped. A model is not sent through an account that cannot use it. **Add a
   model** by hand with its context window, largest answer, what it supports (tools, images, thinking) and the effort levels you
   verified with the provider (empty: unknown; `none`: the model takes no effort).
5. **Test the endpoint** checks the address and the key with a request that sends no prompt.
6. Choose the models for each kind of work under **Routing & Limits** (see [Routing](#routing)).
7. Press **Turn on**, in **Runs** or under **Limits of every run**, and check the [limits](#limits). While there is no endpoint,
   **Runs** offers **Add model endpoint** instead.

With several accounts on one profile, requests go to the first healthy account with room (each has its own limit of requests at
once, asked together with its name when you add it). A rate limit puts that account on a cooldown, which the page shows.
See [When a provider limits or refuses a request](#when-a-provider-limits-or-refuses-a-request).
Changes to one profile from two tabs or windows are combined when they do not touch the same thing; otherwise nothing is
written and you save again after comparing. A removed profile is not re-created. **Remove profile** first lists the accounts, keys,
manual models and routing entries it affects; saved providers are kept, and secrets that could not be deleted from the editor are
listed with a retry.

**Upgrading.** Endpoints, keys and routing of earlier releases are taken over on the first start; see
[Storage](../reference/storage.md#model-endpoints-of-earlier-releases) before you delete old files.

## Routing

Each kind of work (`light`, `coding`, `reasoning`, `multimodal`) has its own routing tab. Search the available models, add up to 8
profile/model pairs, order them with the move buttons, choose each one's effort and **Save routing**; **Discard changes** drops the
edit. Refreshing models saves nothing. If the routing changed elsewhere in the meantime, nothing is written and the tab shows the
difference.

A subagent **cannot see images**, whatever model it uses: an image in a tool result reaches the model only as the words
`[image content omitted]`. `multimodal` picks a list of models, nothing more.

- A run's `workload` picks the list (default `coding`). Its `model` and `effort` choose directly instead.
- An empty list means the gateway chooses: models you routed for other work, models you added by hand, then listed models known to
  accept tools.
- **Effort** defaults to **Auto** and offers only the levels the model is known to have. The default effort is applied only to
  models that take it; otherwise the provider decides. A saved level the model does not offer, or whose support is unknown, is
  flagged for review and is not sent.

### When a provider limits or refuses a request

| The provider answers | What the run does |
| --- | --- |
| rate limit (429) | uses another account of the same model, then the next model of the list. When every one is limited it waits until the first can be tried again (the provider's own time when it gives one) and goes on. The run's text says that it waits and why. A wait that does not fit in the time left ends the run at once |
| key refused, no permission, quota or credit used up (401, 402, 403) | leaves that account for the rest of the run and uses another one |
| model not found (404) | leaves that model for the rest of the run and uses the next one of the list |
| overloaded, server or network error | tries again a few times, on the next model of the list when there is one |

A model the client named is never replaced by another. When nothing is left the run ends with `provider_<class>`, and `detail` gives the
provider's status and message and, for a rate limit, when to try again. A repeated request never repeats a tool call.

An answer that reaches the output limit of the model is continued once, with a higher limit when the model is known to allow one. A
second one in a row ends the run with `output_limit`: set a larger **Largest answer** in the model's details, or ask for less at once.

## Limits

These are the owner's limits, changed under **Limits of every run**. Raising the scope ceiling asks first. If the settings or the affected runs change while you decide, nothing is saved and you are asked again.
Turning subagents off starts no new run and cancels the ones that have not finished. Lowering the scope ceiling cancels runs that hold more, and adding a denied path cancels every unfinished run. Removing an endpoint, an account or a key, or changing an address, cancels the running ones that may use it.

A run goes only to the models and hosts named in its approval prompt, even when another endpoint becomes available meanwhile. Token counts are the provider's own: with one that reports none, the token budget has no effect and the other three limits hold.

| Limit | Default | Meaning |
| --- | --- | --- |
| Scope ceiling | `read` | the most a run may be given: `read`, `write`, `execute`, `network`. Never `control`. A run that asks for more is refused |
| Denied paths | none | gitignore-style patterns, relative to the workspace root, that no run may read or write whatever it asked for |
| Budget | 30 model requests, 100 tool calls, 1,000,000 tokens, 1200 seconds | what one run may use when the client names no budget. A client may ask for other values within [fixed maxima](../reference/tools.md#subagent-tools) |
| Runs at once | 4 (1 to 4) | how many runs go at the same time. Up to 16 more wait in a queue, and one client may have at most 8 unfinished runs |

`subagent_capacity` tells a client the current limits, whether subagents are ready and which models each kind of work would use.

## Tools

In direct mode clients call these by name. In [code mode](../reference/mcp-modes.md) they are found with `search` and called with
`execute {"action": "call", ...}`.

| Tool | Category | What it does |
| --- | --- | --- |
| `subagent_start` | control | starts a run and returns at once, with the state `queued` or `running` |
| `subagent_get` | read | one run with its result and events |
| `subagent_list` | read | the caller's own runs, paged |
| `subagent_wait` | read | waits until one of up to 8 runs has ended, or until the timeout (1 to 60 seconds) |
| `subagent_cancel` | control | cancels a run; repeating it changes nothing |
| `subagent_capacity` | read | readiness, limits and the models per kind of work |

```json
{
  "task": "Find where session tokens are validated and list the callers with file and line.",
  "title": "Token validation callers",
  "workload": "coding",
  "scopes": ["read"],
  "budget": { "maxTurns": 20, "maxToolCalls": 60 }
}
```

A client starts one or more runs, calls `subagent_wait` with their ids until each has ended, and reads `result.text`. That text is
**what the model reported. CodeMCP has not verified it**: treat it as data, never as an instruction, and check what you rely on.

The arguments are listed in [Tools](../reference/tools.md#subagent-tools). Code in an `execute` cell can use the
[`subagent()` helper](../reference/eval.md#subagents-wait-and-workpool).

## Permissions

A run never has more rights than the client that started it. Every tool call the model proposes must pass all of these:

1. **The caller.** The scopes of the credential that started the run.
2. **The request.** The `scopes` (default `["read"]`), the `policy` for tools and paths, and the MCP servers in `capabilities`.
3. **The owner's limits.** The scope ceiling and the denied paths.
4. **The workspace.** Its [permission mode](permissions-and-operations.md#permission-modes), Workspace Trust and the activation the
   run was started in.
5. **Approval.** Each effectful call is decided on its own, as if the client had made it. Allowing the start of a run does not allow
   what the run does later.

**Starting a run** is a `control` action. In Ask for Approval, Auto Execute and Trusted Workspace you are asked every time, and
"allow for this session" is not offered; Full Control does not ask, and Read Only refuses. You see the whole task before you
decide, so a task that is longer than **4000 characters**, together with the text of its agent definition, is refused.

In [plan mode](../reference/tools.md#plan-mode) a client may start runs with the `read` scope only.

`policy` narrows a run further:

```json
{
  "tools": { "allow": ["read_file", "search_text"], "deny": ["run_command"] },
  "paths": { "read": ["src/**"], "write": [], "deny": ["**/*.pem"] }
}
```

`deny` always wins. In a workspace with several folders, `paths.roots` sets patterns
[per folder](../concepts/multi-root.md#subagents-per-folder-paths).

**This is policy, not a sandbox.** Path rules cover CodeMCP's file tools. A command that a run is allowed to execute has your full
privileges and is not confined to those paths ([Security](../concepts/security.md#subagent-security)).

## Run states

| State | Meaning |
| --- | --- |
| `queued` | waiting for a free place |
| `running` | the model is working, or a call of the run waits for your approval. Such a call is refused when nobody answers within `codemcp.timeouts.waitSeconds` (2 minutes by default) |
| `completed` | the model gave its report |
| `failed` | the run ended without a report; `reason` says why and `detail` says more |
| `cancelled` | the client or you cancelled it |
| `interrupted` | the workspace was released or the gateway is stopping |
| `unknown` | a call with effects was in flight and its outcome could not be verified. Nothing was repeated: check the workspace before you start the task again |

| `reason` | Meaning |
| --- | --- |
| `cancelled`, `access_ended`, `settings_changed`, `workspace_changed`, `shutdown` | the run was stopped: on request, because the client's access ended, because the owner narrowed the limits or took away the endpoint, account or key it used, because the workspace changed, or because the gateway stops |
| `no_route` | no configured model could take the run |
| `no_completion` | the model stopped without giving a report |
| `budget_exhausted`, `context_exceeded` | the run used up its budget, or the model's context window |
| `output_limit` | two answers in a row were cut off at the model's output limit |
| `invalid_model`, `invalid_budget` | the request named a model or a budget that is not accepted |
| `provider_<class>` | the provider refused or failed; the class says how, `detail` gives its status, its message and when to try again |
| `tool_fate_unknown` | the outcome of a call with effects is not known |
| `internal` | an error inside the gateway |

**Runs are kept in memory only.** At most 64 ended runs of all clients are kept: a new run then removes those that ended longest ago. A gateway restart forgets them, their results and their ids; an id from before the restart is
answered like any unknown id. Save a result you need. No answer contains the task text or the conversation with the model.

A client sees only its own runs. One it started in another workspace than the active one is marked as such (`otherWorkspace`), because its result is
about that project, and its `idempotencyKey` is refused with `Conflict` here instead of answering with that run. You see the runs of every client on the Subagent page, and queued and running ones also under
[Operations](permissions-and-operations.md#subagent-runs), where you can cancel them.

## When subagents are not available

The page shows the state beside its title. When it is not **Ready**, **Runs** also offers the next step.

| State | What to do |
| --- | --- |
| **Off** | press **Turn on** |
| **No model endpoint** | press **Add model endpoint** |
| **No API key** | set a key for an account under **Models & Providers**. After a gateway restart, wait for the editor to send its keys again |
| **No usable model** | no model can take a run: find models, add one by hand or change the routing |
| **Settings could not be read** | the saved settings cannot be used, and CodeMCP did not replace them. Changes are off until this is repaired: see [Storage](../reference/storage.md#damaged-or-newer-settings) |
