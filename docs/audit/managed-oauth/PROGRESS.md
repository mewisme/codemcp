# Managed subagents and OAuth: progress and evidence

Durable record of the work on branch `vscode`. One section per phase: baseline, changes, tests with results, negative
cases, limitations, commits and gate status. Results are from commands run in this checkout; anything not run is marked.

## Phase 00 - audit, research, feasibility

```yaml
phase: '00'
status: passed
baseline: { branch: vscode, commit: 374a5aae3e2920094f111353c2f1891c8994b1a3 }
reference: { branch: main (read-only), commit: e281ae1657f0d16720a11106dbd7add30c008b49 }
toolchain: { rustc: 1.100.0, node: 26.13.0, pnpm: 12.23.0, os: windows 11 x64 }
worktree: clean apart from untracked .codegraph/ and .omp/ (excluded locally)
```

### Gap inventory (current HEAD, source-anchored)

| Capability | `main` (Go) | `vscode` today | Gap | Phase |
| --- | --- | --- | --- | --- |
| Child identity, single-use claim | `internal/agent/claim.go` (`IssueClaim`, `ConsumeClaim`, session bindings, 2 min TTL) | none: tasks are chat tabs, `agent_*` act for the creating principal (`crates/agents/src/engine.rs`) | no child principal, no claim | 02 |
| Bounded progress, canonical completion | `completion.go`, `internal/tools/agent_completion_tool.go` | reply text pasted by a person, `untrusted: true` | no `agent_checkpoint/reasoning/complete` | 02 |
| Lifecycle, retries, recovery | `manager.go`, `recovery.go` (idle TTL 15 min, capacity, terminal retention) | `interrupted` after restart, never replayed | no attempts with fencing, no watchdog | 03 |
| Autonomous backend | `internal/integrations/chatgptweb/*` (Temporary Chat driven by CDP/DOM) | `ChatBackend`: waits for a person; `unattended` refused (`backend.rs`) | policy-blocked for web; need an eligible runtime | 04 |
| Fanout | `internal/integrations/fanout/fanout.go` | `parentId`, depth 1, no advice | advisory strategy missing | 05 |
| MCP Tasks | main: managed agents via tools | `tasks/get|update|cancel` over interactive tasks (`backend.rs` `task_op`) | managed ids must share the state machine | 05 |
| HTTP ingress auth | direct transports | loopback bearer (`http.rs`), Cloudflare Access/Quick (`origin.rs`), OpenAI tunnel (`tunnel.rs`) | no OAuth, no per-client principal | 06-08 |
| Consent UI | n/a | approvals only (`ui.approve`) | no OAuth consent, no client list | 09 |
| Agents UI | Desktop/TUI | Agent Tasks view + Operations | no parent/child tree or managed actions | 10 |

Code vs docs: `docs/agents.md` describes chat tasks accurately (checked against `engine.rs`/`backend.rs`); nothing in
`vscode` claims autonomy. `docs/provider-terms.md` grades both consumer chats `blocked_by_terms` (re-verified below).

Where identity, scope and generation are resolved today: ingress -> `Principal{id, transport, scopes}` (`http.rs`,
`origin.rs`) -> `CallCtx` (`crates/mcp/src/server.rs`) -> `HubBackend::run` (rate limit, quiescing, `bind` to the
CURRENT lease = workspace + generation, review, permission mode, approval, `hub.execute`/`execute_local`, audit)
(`crates/gateway/src/backend.rs`).

### Provider and backend ledger (read 2026-12)

| Surface | Controlling text | Verdict |
| --- | --- | --- |
| ChatGPT consumer web incl. Temporary Chat | OpenAI Terms of Use (ROW, 2026-01-01): "Automatically or programmatically extract data or Output"; "circumvent any rate limits or restrictions or bypass any protective measures" | prohibited; no Temporary-Chat-specific clause found (unverified); EU terms not read |
| Claude consumer web | Anthropic Consumer Terms s.3.7: "Except when you are accessing our Services via an Anthropic API Key or where we otherwise explicitly permit it, to access the Services through automated or non-human means, whether through a bot, script, or otherwise" | prohibited |
| `claude -p` headless | official docs (`code.claude.com/docs/en/headless`): supported; API key or `setup-token` for scripts; subscription OAuth in other products reported as not permitted (secondary source, legal page not read) | not shipped: not verifiable here (no Claude login), terms unclear |
| `codex exec` headless | OpenAI Codex non-interactive docs: documented, reuses saved CLI login or `CODEX_API_KEY`; `--ignore-user-config`, `--ignore-rules`, `--ephemeral`, MCP streamable HTTP via `[mcp_servers.<id>] url` and `bearer_token_env_var` | permitted for an owner running their own CLI; shipped as the only managed backend |

Local verification: `codex-cli 0.172.0`, "Logged in using ChatGPT"; `claude 2.1.331`, `loggedIn: false`.
Unverified: Codex `-c` override syntax beyond the local `--help` text; Claude MCP header schema (not needed).
Decision: ADR-0036. Temporary Chat parity with `main`: **NOT IMPLEMENTED / POLICY-BLOCKED**.

### OAuth and client ledger (read 2026-12)

- MCP authorization 2025-11-25 and 2026-07-28: 401 with `WWW-Authenticate: Bearer resource_metadata=...` (not on a 200),
  403 `insufficient_scope`; PRM at `/.well-known/oauth-protected-resource/<path>` then root; AS metadata with RFC 8414
  path insertion then OIDC fallbacks, issuer must equal the construction URL; `S256` advertised; `resource` sent on both
  authorize and token requests and checked as audience on every request; RFC 9207 `iss`; public-client refresh tokens
  rotate; redirect URIs are HTTPS or loopback; DCR is deprecated in 2026-07-28 but kept 12 months.
- CIMD draft -03: client_id is an HTTPS URL with a path, document `client_id` equals the URL, no shared secrets, **no
  automatic redirects**, no special-use IPs (SSRF). The 2026-07-28 page cites draft -00 (discrepancy noted).
- ChatGPT: CIMD `https://chatgpt.com/oauth/client.json`; callback `https://chatgpt.com/connector_platform_oauth_redirect`
  (or `/connector/oauth/{callback_id}`); issuer must equal PRM `authorization_servers`; mTLS client auth is OpenAI-managed.
- Claude web: DCR by default (a new registration per connection), CIMD only if advertised with `none`; callback
  `https://claude.ai/api/mcp/auth_callback`; probes PRM, uses the first `authorization_servers` entry; egress `160.79.104.0/21`.
  Claude Code and Codex: loopback callbacks on any port.
- Loopback `http` issuer/resource is non-conformant for production; whether clients accept it is unverified, so it is a
  local/test-only mode (ADR-0039). Real ChatGPT/Claude web connection needs a public HTTPS origin; this machine has no
  tunnel credentials, so that E2E is **environment-blocked** until the owner provides one.

### Baseline test report (before changes)

Last full run before this work (commit `4b4a6f80cf`, product code unchanged except the browser fixes since, all
re-run on 2026-12): Rust 299 tests (Windows), vitest 563 passed / 5 skipped, host suites on 1.147.0, Stable and
Insiders passed, `operations.mjs` checks pass, `pnpm lint`, `cargo clippy -D warnings` clean. No phase 02+ test existed.

### Red tests to be made green

Claim replay/race, forged completion, scope escalation, grandchild refusal, fenced attempt calls, restart recovery,
OAuth redirect substitution, PKCE downgrade, CIMD SSRF, wrong audience, public no-auth refusal, forged consent.
They are written with each phase and listed in its section below.

### ADRs

ADR-0036 managed agents and eligible backend; ADR-0037 child claim and session binding; ADR-0038 embedded OAuth AS;
ADR-0039 ingress routing and no-auth. Rejected alternatives are recorded in each.
