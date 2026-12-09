# Provider terms and capability grades

Reviewed on 2026-12-09 from the official pages. Terms change; re-read before relying on this, and never upgrade a grade
from a test against a mock page.

| Provider | Origin | Source read | Relevant clauses | Grade |
| --- | --- | --- | --- | --- |
| ChatGPT Web | `chatgpt.com` | OpenAI Terms of Use, effective 2026-01-01 (`openai.com/policies/terms-of-use`) | Users may not "automatically or programmatically extract data or Output"; may not "circumvent any rate limits or restrictions or bypass any protective measures" | `blocked_by_terms` for unattended chat and output capture; `interactive_chat` (user sends and pastes) and `interactive_login` allowed |
| Claude Chat | `claude.ai` | Anthropic Consumer Terms, effective 2025-10-08 (`anthropic.com/legal/consumer-terms`) | No access "through automated or non-human means, whether through a bot, script, or otherwise" except with an API key or where explicitly permitted; no crawling, scraping or harvesting; no bypassing protective measures | `blocked_by_terms` for unattended chat and output capture; `interactive_chat` and `interactive_login` allowed |

Privacy modes (official help pages, same date):
- ChatGPT Temporary Chat: not saved to history, not used for training while temporary, kept up to 30 days for safety;
  choose Personalized or Unpersonalized before the first message; saving turns it into a regular chat.
- Claude incognito chats: not saved to history or memory, not used for training, retained 30 days by default; started with
  the ghost icon on a new chat outside a project.

What the extension does under these terms:
- It never sends prompts to a provider or reads a reply by script. The user does, in a browser tab the extension opened.
- Login is human-led. A user-initiated Verify may observe, read-only, whether an authenticated page is showing, inside the
  tab the user is looking at. This is a status check on the user's own session, not data or Output extraction; if the
  owner considers even that out of bounds, disable `codemcp.providers.verifyInContext`.
- No API-key mode, CLI or model API substitutes for the browser conversation (see ADR-0031).
- Autonomous web subagents are therefore **not** available for either provider, and the agent engine reports
  `provider_blocked` instead of pretending.

## Dated exception: managed ChatGPT Web agents (owner decision, 2026-12-09)

The owner of this repository directed (ADR-0036) an opt-in **managed agent** that types into a ChatGPT Temporary Chat by
script and reads tool calls made through the owner's own connector. OpenAI's Terms of Use (effective 2026-01-01) forbid to
"automatically or programmatically extract data or Output" and to circumvent restrictions, and no Temporary-Chat-specific
exception was found, so this is **against those terms as written**. It is unsupported by OpenAI, off by default, enabled only
by an explicit owner setting that repeats this statement (`acknowledgeTerms`), and can break whenever the page changes. It
does not change the grades above: `interactive_chat` stays the grade of the chat-task path, which still never sends or
reads by script, and `blocked_by_terms` stays the grade for unattended use of Claude Chat (not supported). Claude Chat is
not a managed backend. See [agents.md](agents.md), "Managed ChatGPT Web agents".
