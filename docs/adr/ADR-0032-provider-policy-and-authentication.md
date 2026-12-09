# ADR-0032: Provider terms gate automation; authentication is user-led and honestly timed

Status: accepted. Evidence: `docs/provider-terms.md`.

## Decision
- Provider terms were read at their official URLs on 2026-12-09. OpenAI Terms of Use (effective 2026-01-01) forbid to
  "automatically or programmatically extract data or Output". Anthropic Consumer Terms (effective 2025-10-08) forbid
  accessing the services "through automated or non-human means, whether through a bot, script, or otherwise" outside an
  API key or explicit permission, and forbid crawling or scraping. Neither gives a permission for unattended browser
  automation. Therefore both providers are graded `blocked_by_terms` for unattended chat and output capture. No
  scraping, no internal endpoints, no cookie reading, no bot-check bypass.
- What ships is user-mediated: Settings opens a login tab in an owned browser context; the human authenticates (password,
  MFA, passkey, CAPTCHA). While that tab is open the extension may observe, read-only, whether an authenticated UI is
  present, as the explicit result of the user pressing Verify. The record stores the time and method, never cookies,
  tokens or page text. After the tab closes the status ages to `unknown_stale`; the extension never reopens a browser
  to check.
- Interactive chat: the task opens a new chat in privacy mode (ChatGPT Temporary Chat, unpersonalized when offered; Claude
  Incognito) in an owned tab, copies the prompt for the user, and waits as `needs_user_action`. The user sends it and pastes the
  reply back. If privacy mode cannot be shown, nothing is submitted and the user chooses explicitly.
- A mock provider page can never promote a grade; only the official terms and a live human-run check can.

## Consequences
Autonomous web subagents are not claimed. The agent engine reports `provider_blocked` for unattended runs.
