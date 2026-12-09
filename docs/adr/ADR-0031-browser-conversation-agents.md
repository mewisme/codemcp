# ADR-0031: Agents are browser chat conversations, not CLI programs

Status: accepted. Supersedes ADR-0016 (codex CLI backend).

## Decision
- A child agent is a conversation on ChatGPT Web (`chatgpt.com`) or Claude Chat (`claude.ai`). `codex exec`, a Claude CLI,
  a TUI or a model API are never started as agents, and the CLI backend, its setting and its fake program are removed.
  Unrelated MCP clients that happen to be CLIs are unaffected.
- The Rust task engine is kept: queue, depth, per-provider concurrency, idempotency keys, owner ids, attempts and fencing,
  cancellation, timeouts, typed results and journals. The backend trait is renamed to a conversation backend and its
  outcomes extend to `awaiting_login`, `needs_user_action`, `provider_blocked`, `uncertain`.
- Browser chat output is untrusted text with no tool authority. A conversation cannot read files, run commands, edit or
  commit. Edits, commits and tools stay behind CodeMCP execution policy and owner approvals; there is no per-attempt
  filesystem authority to claim.
- Temporary or incognito chats cannot be resumed after the tab or browser closes. Revive starts a new conversation and
  attempt and never resubmits blindly.

## Provider grade
What a provider may do is a graded capability (`browser_only`, `interactive_login`, `interactive_chat`,
`automated_chat_permitted_and_verified`, `blocked_by_terms`, `unavailable`); see ADR-0032 for the verdicts.
