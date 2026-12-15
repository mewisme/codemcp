# Provider terms and capability grades

**Language:** English · [Tiếng Việt](../vi/concepts/provider-terms.md).

Reviewed on 2026-12-09 from the official pages (Google's terms and `robots.txt` on 2026-12-15). Terms change; re-read before relying on this, and never upgrade a grade
from a test against a mock page.

| Provider | Origin | Source read | Relevant clauses | Grade |
| --- | --- | --- | --- | --- |
| ChatGPT Web | `chatgpt.com` | OpenAI Terms of Use, effective 2026-01-01 (`openai.com/policies/terms-of-use`) | Users may not "automatically or programmatically extract data or Output"; may not "circumvent any rate limits or restrictions or bypass any protective measures" | `blocked_by_terms` for unattended chat and output capture; `interactive_chat` (user sends and pastes) and `interactive_login` allowed |
| Claude Web | `claude.ai` | Anthropic Consumer Terms, effective 2025-10-08 (`anthropic.com/legal/consumer-terms`) | No access "through automated or non-human means, whether through a bot, script, or otherwise" except with an API key or where explicitly permitted; no crawling, scraping or harvesting; no bypassing protective measures | `blocked_by_terms` for unattended chat and output capture; `interactive_chat` and `interactive_login` allowed |
| Gemini Web | `gemini.google.com` | Google Terms of Service and Generative AI Additional Terms of Service, read 2026-12-15 (`policies.google.com/terms`) | Bars automated access that violates `robots.txt`, which disallows `/app/` and `/chat/` | `blocked_by_terms` for unattended chat and output capture; `sign_in_only`: the person signs the account in, and only the opt-in managed backend (below) uses it; no interactive chat task |

Privacy modes (official help pages, same date):
- ChatGPT Temporary Chat: not saved to history, not used for training while temporary, kept up to 30 days for safety;
  choose Personalized or Unpersonalized before the first message; saving turns it into a regular chat.
- Claude incognito chats: not saved to history or memory, not used for training, retained 30 days by default; started with
  the ghost icon on a new chat outside a project.

What the extension does under these terms:
- It never sends prompts to a provider or reads a reply by script. The user does, in a browser tab the extension opened.
- Login is human-led. A user-initiated Verify may observe, read-only, whether an authenticated page is showing, inside the
  tab the user is looking at. This is a status check on the user's own session, not data or Output extraction; if the
  you consider even that out of bounds, disable `codemcp.providers.verifyInContext`.
- No API-key mode, CLI or model API substitutes for the browser conversation of a chat task.
- Autonomous web agents are not part of this path: they exist only as the opt-in managed backends below, a separate,
  owner-directed exception.

## Exception: managed web agents (ChatGPT Web, Claude Web, Gemini Web)

CodeMCP includes opt-in **managed agents** that type into a provider's web chat by script and read the tool calls the model makes
through **your own connector**. For all three providers this is **against their terms as written** (or, for Gemini, outside what the
site allows automated clients to open), so each one is:

- **your own decision and risk**: unsupported by the provider, it can stop working whenever the page changes and can get the account
  restricted;
- **off by default**, enabled one backend at a time by an explicit setting that repeats the statement (`acknowledgeTerms`, the
  acknowledgement time is stored), and never enabled by anything else;
- never driven past a challenge, and never allowed to press a provider's own approval or confirmation button.

| Backend | Terms read | Why it is outside them | Limit |
| --- | --- | --- | --- |
| `chatgpt-web` | OpenAI Terms of Use, effective 2026-01-01 | forbid "automatically or programmatically extract[ing] data or Output" and circumventing restrictions; no Temporary-Chat exception was found | none beyond the owner's scopes |
| `claude-web` | Anthropic Consumer Terms, effective 2025-10-08 | forbid access "through automated or non-human means, whether through a bot, script, or otherwise" except with an API key or where explicitly permitted | none beyond the owner's scopes |
| `gemini-web` | Google Terms of Service (`policies.google.com/terms`) and `gemini.google.com/robots.txt`, read 2026-12-15 | the terms bar automated access that violates `robots.txt`, and the file disallows `/app/` and `/chat/` | read-only: Google asks for a manual confirmation of write actions and CodeMCP never presses it |

It does not change the grades of the chat-task path above: `interactive_chat` stays the grade of the chat task, which still never
sends or reads by script.

## The supported way: model API endpoints

The `model-api` backend calls the providers' **APIs** (OpenAI Chat Completions, OpenAI Responses, Anthropic Messages, and compatible
servers) with the owner's own API keys. That is what the providers' terms provide for, so it needs no acknowledgement and is the
recommended way to run autonomous agents. It is still off by default, its keys never leave the editor's secret storage and the
gateway's memory, and the task and the files an agent reads are sent to the endpoint you configured (the approval names the host).

See [chat tasks and managed agents](../guides/chat-tasks-and-managed-agents.md) and [agent backends](../guides/agent-backends.md).
