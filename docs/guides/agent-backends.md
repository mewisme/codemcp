# Agent backends

**Language:** English · [Tiếng Việt](../vi/guides/agent-backends.md).

![The Backends tab of the Agent backends page: the browser chat and model API backends, their accounts and readiness](../images/agent-backends-dark.png)

The **Agent backends** page of the [Control Center](editor-ui.md) (Integrations → Agent backends) is where the owner decides **where
managed agents run**. A managed agent is an autonomous agent that an MCP client starts with `agent_spawn {automation: "unattended"}`
(see [Chat tasks and managed agents](chat-tasks-and-managed-agents.md)); the page does not start agents, it prepares the places they
may run.

**Every backend is optional and off by default. With none on, the rest of CodeMCP works as before and managed agents simply cannot
start.** Nothing on the page sends a prompt to a model: **Check readiness** reads the page or the endpoint and sends nothing, and
opening the page starts no browser, sign-in or network request.

![The same page in the light theme](../images/agent-backends-light.png)

## The backends

| Backend | Runs the agent in | Needs |
| --- | --- | --- |
| `chatgpt-web` | a ChatGPT Temporary Chat in a managed browser tab, through your ChatGPT connector | your sign-in, your connector, an acknowledgement of the terms risk |
| `gemini-web` | a Gemini chat in a managed browser tab, through your Gemini connector (read-only) | the same |
| `model-api` | the gateway itself, calling the **model endpoints** you add (OpenAI Chat Completions, OpenAI Responses, Anthropic Messages) | at least one endpoint with a usable account |

The three web backends automate a consumer chat page. The providers' terms forbid or restrict that (see
[provider terms](../concepts/provider-terms.md)); it is **your decision and your risk**, it can stop working whenever the site
changes, and it is off until you turn it on and acknowledge it. The `model-api` backend uses the providers' APIs, the supported way,
and needs no acknowledgement; its price is that the task and everything the agent reads are sent to the endpoint's host.

## What the page shows

The page has four tabs. **Backends** lists one row per backend; opening a row shows its card, account and readiness checklist.
**Routing** holds the models for each kind of work, the failover order, how agents are placed and the denied paths.
**Model endpoints** holds the endpoints of `model-api`, and **Account settings** the sign-in and privacy settings.

| Section | Shows | Actions |
| --- | --- | --- |
| Backends | one row and card per backend: its state (**Not enabled**, **Not ready**, **Ready**), running of capacity, queued agents, the **scope limit** (the most an agent on it may be given, never `control`), its terms grade and when it was last checked | Enable / Disable, Check readiness, Set scope limit, Set budget (`model-api`) |
| Account (on a web backend's card) | the sign-in of that backend: **Connected**, **Not connected** and so on, when it was last verified and, for ChatGPT Web, the privacy mode its chats use | Sign in, Done signing in, Check sign-in, Disconnect, Forget sign-in data… |
| Readiness table | the last result of every check: a web backend's `enabled`, `storage`, `browser`, `signedIn`, `connector`; `model-api`'s accounts | none |
| Failover order | the order in which backends are tried and each one's state | Move up, Move down (a backend that is not in the order is added at the end first) |
| How agents are placed | **Agents running at once** (1-4), **Helper agents** (the advice mode of `agent_fanout`: Automatic, Conservative, Aggressive, Off), **Agents that name a backend may fall back**, **Guard unclaimed sessions** | Set agents at once, Set helper agents, toggle each |
| Paths agents may never touch | the owner's list of gitignore-style patterns (for example `secrets/**`, `**/*.pem`) that no agent may read or write whatever its policy says | Deny a path, Stop denying a path |
| Model endpoints | per endpoint: provider, protocol, address, timeout, **accounts** (health: Healthy, Cooling down, no key), **models** (found at the provider or added by you, with context size, largest answer and what they support: tools, images, thinking) | Test, Find models, Add a model, Add an account, Edit, Remove; per account Set key, Remove key, Remove account |
| Default models by kind of work | for `light`, `coding`, `reasoning` and `multimodal` work, the models tried in order, and the default effort | Routing tab: the model editor (search, order, effort, Save routing), Set default effort |
| Budget per agent | the defaults of a `model-api` agent: model requests, tool calls, tokens, seconds of run time | Set budget |

Confirmations, text inputs and choices are asked as dialogs on the page when you start them there, and as the editor's own Quick Pick or
Input Box from the Command Palette (**CodeMCP: Enable Agent Backend** and so on; **Add Model Endpoint** opens a profile tab). Everything that removes
something asks first.

### The order

**Failover order** is the owner's routing list. A spawn without a `backend` runs on the first enabled backend of the list whose scope
limit covers the scopes it asks for; if an attempt fails, the same task gets its own attempt on the next backend, one attempt per
backend. A prompt that may already have been accepted is never sent again. A spawn that names a backend runs on that backend only,
unless **Agents that name a backend may fall back** is on. A backend that is not in the list is never chosen automatically (with an empty list every backend is a candidate, in registration order). Capacity is read
live, so turning a backend off or running out of keys takes effect for agents that are already queued.

The scope limit applies in the order: a spawn that asks for `write` is not offered to `gemini-web` (read-only) or to a `model-api`
backend whose limit is `read`.

### Helper agents

**Helper agents** sets how eagerly `agent_fanout` suggests splitting work: Automatic (up to the smaller of the capacity and 4, writers
on disjoint paths), Conservative (at most 2, read and review only), Aggressive (the whole capacity) or Off (no advice; every
`agent_*` tool stays usable).

### Guard unclaimed sessions

While a web agent is still connecting (it must call `agent_claim` first), the connector has the owner's own rights. With the guard on
(the default), effectful calls of sessions that are bound to no agent ask for your approval even in Full Control and Auto during that
window. Turning it off asks first.

## Setting up a model endpoint

A **profile** is one API address with its accounts and models (the gateway and the settings files call it an *endpoint*). A
**provider** is a reusable name, protocol and address a profile is made from; it never holds a key. An **account** is one key.
Open **Model endpoints** from the Model API backend (there is a link back). Profiles, custom gateways, model details and
routing are edited in [form editor tabs](editor-ui.md#form-editor-tabs): nothing is written until you press the tab's main button.

1. **Add profile**: choose a built-in provider (**OpenRouter**, **OpenAI**, **Anthropic**, **DeepSeek**, **Google Gemini**,
   **Mistral**, **xAI**, **Groq**), one of your saved providers, or a **Custom gateway**. A built-in provider needs an API key
   before anything is created: it is asked in a masked dialog as the last step, and cancelling leaves nothing behind. A custom gateway has a name, protocol (**OpenAI-compatible
   Chat Completions**, **OpenAI-compatible Responses** or **Anthropic-compatible Messages**) and base address such as
   `https://api.example.com/v1`. CodeMCP asks whether to **Add a key, then create** or **Create without a key for now**: without
   one the profile **needs a key** and takes no part in routing until it has one. `https` is required (plain `http` only for this computer's own addresses); no user name, password, query or
   fragment; redirects are never followed.
2. **Saved providers** (**Manage providers**): custom gateways stay in the picker even after their last profile is removed, and can
   be edited or removed there. A profile keeps its own copy of the provider it was made from, so changing or removing a provider
   never changes a profile or moves a key.
3. **Keys** are typed in a hidden field, kept in the editor's secret storage and sent to the gateway's memory only; they are never
   shown again, written to settings, the project, logs or views. A gateway restart forgets them and the editor sends them again.
   Extra headers (name on the profile, value as a secret) work the same way. **Changing the address or protocol of a profile**
   asks first, removes its keys and header values, and asks you to enter them again for the new address.
4. **Models are found automatically** after a key is added or replaced, for each account with its own key. The page shows whether
   the key is saved but not sent, delivered, finding models, ready, or failed, and when the list was last synced. The list is
   cached for 24 hours; **Refresh models** asks again. After a network or rate-limit failure the old list stays (marked out of
   date); after a key or permission failure it is dropped. A model is not sent through an account that cannot use it. **Add a
   model** by hand with its context window, largest answer, what it supports (tools, images, thinking) and the effort levels you
   verified with the provider (empty: unknown; `none`: the model takes no effort).
5. **Test the endpoint** checks the address and the key with a request that sends no prompt.
6. **Set models**: each kind of work (`light`, `coding`, `reasoning`, `multimodal`) has its own routing tab. Search the
   available models, add up to 8 profile/model pairs, order them with the move buttons, choose each one's effort and **Save
   routing**; **Discard changes** drops the edit. Refreshing models saves nothing. If the routing changed elsewhere in the
   meantime, nothing is written and the tab shows the difference. An empty list means
   the gateway chooses: models you routed for other work, models you added by hand, then listed models known to accept tools. A
   spawn's `workload` picks the list; its `model` and `effort` override it.
   **Effort** defaults to **Auto** and offers only the levels the model is known to have. The default effort is applied only to
   models that take it; otherwise the provider decides. A saved level the model does not offer, or whose support is unknown, is
   flagged for review and is not sent.
7. **Turn the `model-api` backend on**, check readiness, and decide its **scope limit** (default `read`; raising it asks first) and
   its **budget** (model requests, tool calls, tokens and run time per agent; defaults 30, 100, 1 000 000 and 20 minutes).

With several accounts on one profile, requests go to the first healthy account with room (each has its own limit of requests at
once, asked together with its name when you add it). A rate limit puts that account on a cooldown, which the page shows.
Changes to one profile from two tabs or windows are combined when they do not touch the same thing; otherwise nothing is
written and you save again after comparing. A removed profile is not re-created. **Remove profile** first lists the accounts, keys,
manual models and routing entries it affects; saved providers are kept, and secrets that could not be deleted from the editor are
listed with a retry.

**Upgrading.** Existing `endpoints.json` files, profiles, keys and routing load unchanged. Two things behave differently: an empty
list of a kind of work now lets the gateway choose, and a saved effort level that cannot be verified for its model is no longer
sent.

## The account of a web backend

An **account** is the sign-in of a web backend: ChatGPT Web and Gemini Web each have one, shown on the backend's card (a `model-api` backend has no account of this kind; its **endpoints** carry their own accounts and keys, below). The sign-in is always yours:

- **Sign in** opens the provider's sign-in page in the browser the backend uses; you type your credentials there. CodeMCP never types them, never reads a cookie and never solves a challenge. On the Camoufox browser the window is visible and the sign-in is kept in the account's own durable profile, which later managed attempts reuse. An opt-in automatic sign-in exists as an owner-only contract for the extension (credentials only from the editor's secret storage, a second factor, passkey or challenge always ends with *needs your action*), but no provider offers it today: [automatic sign-in](../development/accounts-auto-login.md).
- **Done signing in** tells CodeMCP you finished; **Check sign-in** looks again later (only whether the signed-in composer is visible: no page text, cookies or tokens; `codemcp.providers.verifyInContext` turns that off).
- **Disconnect** closes the browser session and keeps your saved sign-in data; **Forget sign-in data…** deletes it (it asks first).
- The ChatGPT Web account also serves [chat tasks](chat-tasks-and-managed-agents.md) and carry the privacy-mode and chat-task settings; the Gemini Web account is **managed only**: it has no interactive chat task and no privacy mode, and its only use is the opt-in `gemini-web` backend.

Signing in is the third step of the next section; Enable and Check readiness do not do it for you.

## Setting up a web backend

A web backend needs, in the provider you use:

1. **The connector** of your CodeMCP connection (OpenAI tunnel, Cloudflare tunnel, OAuth or bearer; see
   [connections](../connections/overview.md)), added in the provider, and its name entered as `connectorName` in the backend's
   settings. Each web backend's card on the Agent backends page has a **Connector** section with **Set connector name** (the default is `CodeMCP` for `gemini-web`; `chatgpt-web` asks when you turn it on), and a folded **More settings** with the number of agents at once. The owner-only request `managed.configure {backend: "<id>", patch: {connectorName: "..."}}` does the same.
2. **All tools of that connector allowed.** CodeMCP offers one connector for everything and enforces the control itself, in the
   gateway. While a managed agent runs, CodeMCP presses the provider's own allow button (recognised by its meaning, in a dialog or
   in the newest answer; never a refusal) every time the provider asks to approve a tool call or to turn the connector on, so
   you do not have to. A prompt it cannot recognise stalls the agent, and the attempt ends as `provider_approval_pending`;
   setting the connector's tools to *Always allow* in the provider avoids it.
3. **You signed in** (the backend's **account**, above) to the provider in Camoufox, in the headed profile of that account. CodeMCP never signs in for you, never reads a cookie and never solves a challenge.
4. **Enable** the backend: the dialog repeats the terms risk (*This backend drives ChatGPT in a browser. The provider's terms may not
   permit automated use. This is your decision and your risk; …*). Cancel is the default; **I understand, enable** stores the
   acknowledgement time.
5. **Check readiness.** It opens a private chat in a fresh tab and looks for your connector without sending anything (ChatGPT: it types
   the connector's name and looks for the connector chip; Gemini: it looks
   in the `@` app list), then clears the composer (about 30 seconds). The table shows each check as Passed or Failed with the reason.

Per backend notes:

- **ChatGPT Web.** A Temporary Chat is used. The connector is found by `@name` in the composer.
- **Gemini Web.** Add a custom app (MCP) to your Gemini account; `connectorName` defaults to `CodeMCP`. Gemini asks for a manual
  confirmation of every write action and CodeMCP never presses it, so this backend is limited to `read` and never offered a spawn
  that asks for more. Whether your account can use a custom app in Gemini (the adapter notes a personal account, 18+, US, English,
  with chat history on) is Google's decision; the readiness check reports what the page shows.

**Gemini Web** was checked against the live signed-in page (composer, `@` connector list and chip, send and stop, turns, model
and thinking-level pickers, a full turn). Still unverified: the confirmation card Google shows for write actions, and an agent
run end to end through your own connector. Whether it works depends on your own connector setup in each provider; the readiness
check says what it can and cannot see.

### Choosing a model and effort

For a web backend the readiness check also reads the models and reasoning-effort levels the signed-in account's own picker offers
(it only reads: nothing is selected or sent). `agent_fanout` lists them per backend under `capacity.backends[].catalog`, with locked
entries marked, so the client can match them to the task and pass `model` and `effort` to `agent_spawn`. The page's pickers are set
and read back before the prompt is sent; a model or effort the account does not offer, or shows locked, is refused with the list.
The list is in the account's language and depends on the plan. A spawn that names a model or effort never fails over to another
web backend, because the names belong to one account.

A subagent seldom needs the strongest model, so each browser backend has two owner ceilings (**More settings**, or
`managed.configure {backend, patch: {maxModelTier, maxEffort}}`): **Model ceiling** (tier 1 small, 2 everyday, **3 balanced, the
default**, 4 flagship) and **Effort ceiling** (**`high` by default**; `extra-high`, `max` and `ultra` only when you raise it). The tier
comes from the site's own naming (ChatGPT: Luna 1, Terra 2, Sol 3, Astra and the `Pro` variants 4; Gemini: Hydrogen 2, Neon 3,
Carbon 4); a model whose name says nothing is not restricted. `agent_fanout` marks every entry `allowed` or not, and a spawn above a
ceiling is refused with the reason.

What the pickers offer depends on the plan (OpenAI's and Google's help pages, December 2026; they change often, which is why the
list is read from the page and not stored in CodeMCP):

| | Free | Paid |
| --- | --- | --- |
| ChatGPT | no model picker: Luna, and a **Think** button for one longer answer | Plus, Pro, Business: a picker with Sol (and Astra in Work or Codex); levels Instant, Medium, High, Extra High; Max and Ultra or Pro on some models and plans |
| Gemini | **Auto** only, no thinking level | Plus: Auto, Hydrogen. Pro: adds Neon. Ultra: adds Carbon. Thinking level Low, Medium, High (Low by default) |

## Watching agents

The [Managed Agents](editor-ui.md#managed-agents) page lists the agents as a tree with their state, progress, journal and result.
Every attempt shows the **backend** it ran on, the **route** (for `model-api`: endpoint, account, model and effort) and its **usage**
(requests, input and output tokens, tool calls, time). No price is computed and no transcript is stored: a model API agent's
conversation lives in memory only.

## Approvals

A managed spawn asks you like every `agent_spawn`, with more on the page: the word **AUTONOMOUS**, the backend, the effective scopes,
the agent's restrictions (tools and paths), the failover list, the **whole task** (a task over 4000 characters is refused because it
cannot be shown completely) and the backend's own lines: for `model-api` the hosts the task and file contents go to, the models in the
order they are tried and the budget; for a web backend that a chat page is typed into. It is never covered by a session grant, and
every effectful call the agent makes later asks again, with its `agentId` and attempt.

## Troubleshooting

| What you see | Meaning |
| --- | --- |
| `no enabled managed agent backend can take the requested scopes` | no backend is on, or none has a scope limit that covers what the spawn asked for |
| **Not ready**, `signedIn` Failed | the browser page is signed out or shows a challenge; sign in yourself and check again |
| **Not ready**, `connector` Failed | the connector name is empty or the page does not show it; check the name and that it is enabled for the chat |
| `provider_approval_pending` | the provider is waiting for you to approve a tool call; allow the connector's tools |
| `model-api`: *no endpoint has a usable account* | an endpoint needs an account with a key; keys are forgotten when the gateway restarts until the editor sends them again |
| an account **Cooling down** | the provider rate-limited it; it returns by itself (the wait follows `Retry-After`, at most 5 minutes) |
