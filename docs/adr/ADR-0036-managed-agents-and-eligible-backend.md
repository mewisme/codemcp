# ADR-0036: Managed subagents run in the gateway on an eligible local agent runtime

Status: accepted. Supersedes the "no program is ever started" part of ADR-0031 for one new, explicit capability;
interactive chat tasks (ADR-0031) and the provider-terms gate (ADR-0032) are unchanged.

## Context
`vscode` had human-mediated chat tasks only (`automation: "unattended"` is refused). `main` has an AgentManager with
single-use claims, bounded checkpoints, canonical completion, retries and a ChatGPT Temporary Chat browser driver.
Verified on 2026-12 (see `docs/audit/managed-oauth/PROGRESS.md`, provider ledger):
- OpenAI Terms of Use forbid to "automatically or programmatically extract data or Output"; Anthropic Consumer Terms
  forbid access "through automated or non-human means, whether through a bot, script, or otherwise" outside an API key.
  Driving ChatGPT Temporary Chat or claude.ai by script is therefore **policy-blocked**, whatever `main` does.
- The vendors' own CLIs are documented for headless use: `codex exec` (saved CLI login or API key, MCP servers over
  streamable HTTP with `bearer_token_env_var`). Anthropic's own wording about subscription OAuth in other products is
  unclear, and no Claude login is available to verify, so no Claude backend ships.

## Decision
- A **managed agent** is a delegated execution with its own id, one-time claim, bounded MCP authority, progress,
  checkpoint, one canonical completion per turn and bounded retry. It is not a chat tab.
- Authority and lifecycle live in `crates/agents::managed` (sans-IO domain, SQLite in the gateway state dir); the
  gateway (`managed.rs`) drives it: it owns the loopback MCP listener the child must reach, the principal mapping and
  the policy engine, and it works for remote workspaces because the child talks to the gateway and the gateway talks
  to the workspace host as for any client. The interactive engine stays on the workspace host.
- The only backend is `codex`: the official Codex CLI started headless with the owner's own saved login, in an empty
  scratch directory, with user config and rules ignored, a read-only sandbox, and every built-in tool that could reach
  files, shell, web or apps disabled, so its only tools are CodeMCP's (which pass the normal governance). It is
  advertised only after a readiness probe (installed, logged in, flags accepted); otherwise `UnsupportedCapability`.
- `claude`/ChatGPT/Claude consumer chats stay `interactive_chat`. `automation: "unattended"` for them stays refused.
  Temporary Chat parity with `main` is **not implemented / policy-blocked**.
- Interactive and managed are separate backend kinds in the contract (`kind`, `interactive`, `can_run_unattended`,
  `supports_followup`, `requires_login`, `capacity`, `last_verified`, `failure_reason`); a test backend can never be
  advertised as available.

## Consequences
Autonomy needs the owner's Codex login and consumes their Codex quota; the UI says so. Retried attempts re-send the
original task plus a bounded checkpoint and never resume hidden model state. External effects of a dead attempt are
reported unknown, never replayed.

## Alternatives rejected
Scripting ChatGPT/Claude web (terms). A Claude CLI backend (unverifiable here, terms unclear). A model API wrapper
(extra credentials and product identity change). Running children inside the workspace host (cannot reach the
loopback ingress when the workspace is remote).
