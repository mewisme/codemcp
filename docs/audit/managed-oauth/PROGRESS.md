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

## Course correction (owner directive, same day)

An early design used a local CLI agent (`codex exec`) as the child. The owner required branch `main`'s model instead: a
managed subagent is a real ChatGPT Web Temporary Chat. No CLI backend was ever merged; ADR-0036/0037 were rewritten and
the library was changed from a per-attempt transport secret to a claim made by the trusted MCP session. The owner also
fixed these constraints: no version or schema bumps (the new SQLite columns went into the existing v1 schema in place),
Google Chrome with one persistent profile `.local/chrome` for live tests (`AGENTS.md`), and testing in the owner's real
VS Code Stable without touching settings, secrets, the tunnel or the profile.

## Phases 01-11 - status and evidence

| Phase | Status | Evidence |
| --- | --- | --- |
| 01 contracts, schemas | passed | tool schemas in `crates/gateway/src/tools.rs` (`agent_spawn` scopes, `agent_claim/checkpoint/reasoning/complete`, `agent_fanout`); managed DB stays `user_version` 1 (in place); `Effect`/`SessionKey` contracts; TS parity test excludes only the gateway-local names; no protocol/version change |
| 02 claims and delegation | passed | `crates/agents/tests/managed_lifecycle.rs` (45+ tests: race, replay, parent session, fenced session, ambiguous exit), `crates/gateway/tests/managed_logic.rs`/`managed_flow.rs` through the real MCP path, delegable table in `managed_authority.rs` (test: every tool classified) |
| 03 lifecycle and recovery | passed | state table test, retry/backoff/inactivity/ceiling/idle TTL with a manual clock, restart recovery keeps completions, tombstones survive pruning, cancel is fence-first |
| 04 real backend | **passed live** | ChatGPT Web Temporary Chat via Chrome profile `.local/chrome`, connector `PC1`, OpenAI tunnel: see Live run. Claude Chat is not a managed backend. Terms risk recorded in ADR-0036; feature is off by default and needs the owner's acknowledgement |
| 05 fanout, Tasks | passed (fixtures) | `crates/gateway/tests/managed_fanout.rs` (9), `agent_fanout`, tree view, turn-scoped task handles; a live two-child fanout was not run |
| 06 OAuth contract | passed | ADR-0038/0039, `docs/oauth.md`, `docs/security.md` rows |
| 07 authorization server | passed (library) | `crates/oauth` tests (CIMD/DCR, PKCE, consent, code reuse, refresh rotation, SSRF classifier and pinned fetch against local servers) |
| 08 resource server, ingress | passed live (generic client + Codex discovery), ChatGPT/Claude web not tried | `crates/gateway/tests/oauth_http.rs` (real HTTP on a loopback dev origin: 401/403 challenges, revoke immediacy, workspace binding, Host injection, none-mode refusals). live: see "OAuth live run" below; ChatGPT and Claude web as OAuth clients were not tried |
| 09 OAuth UI | passed | vitest plus the owner's real VS Code window: Set HTTPS URL, Test connection (a failure screenshot led to diagnosing the route), consent Approve, Authorized clients, Revoke |
| 10 managed agents UI | partial | vitest and the owner's real window showed the Setup card and readiness; list/details/cancel exercised through the IPC and MCP paths, not by clicking |
| 11 audit, docs, release candidate | passed with exceptions | two independent read-only audits, every accepted finding fixed with a test (table in the commit message of `fix(security)` and below); VSIX built and verified; no push |

### Live run (2026-12-10, Windows 11, VS Code Stable 1.149 with the real profile)

Prerequisites verified at run time: Chrome 158 on `.local/chrome` (ChatGPT and Claude both `authenticated`: valid server
session AND composer present; Claude is verified only, not used as a backend), managed readiness all five checks passed,
connector `PC1` (the old `PC` was replaced by ChatGPT when its tool list was refreshed; the app id differed).
Findings that needed code: Chrome with `--remote-debugging-port=0` sets `navigator.webdriver` and chatgpt.com shows a
captcha (fixed: explicit loopback port; interactive sign-in has no debugging flag at all); the composer only creates the
connector chip from real input events plus Enter on the highlighted entry (fixed: CDP `Input.insertText` +
`Input.dispatchKeyEvent`, verified by app id); an app id typed without `app://` (fixed: both accepted); ChatGPT keeps the
tool list it cached from the old CodeMCP until the connector is refreshed (owner action); the OpenAI tunnel carries no
`Mcp-Session-Id`, so, as `main` does, the tunnel ingress takes ChatGPT's `openai/session` request metadata as the session.

Sequence observed: `agent_spawn` (owner approval) -> fresh Temporary Chat in a managed tab -> chip `PC1` verified ->
bootstrap submitted once (screenshot of the user-turn) -> `agent_claim` accepted (session bound, attempt 1) ->
`workspace_info`, `project_context`, `memory_search`, `read_file` (README lines 1-5) -> `agent_reasoning` ("Claim
successful; loaded canonical workspace context and read README.md lines 1-5...") -> `agent_complete` (status `completed`,
`resultMarkdown` 714 bytes, provenance `child-attested`) -> `agent_get`/`agent_wait` returned it; state `idle` ->
`agent_send` follow-up turn 2 in the same chat (same attempt, no new claim) -> second canonical result, `resultHistory`
holds turn 1 -> `agent_cancel` -> `cancelled` confirmed, the managed tab closed (browser left with `about:blank`), the
result stays readable. After an extension upgrade and window reload the same smoke passed again (read-only, one
`agent_spawn` approval); the tunnel, settings, secrets and Chrome profile were never recreated. Not captured: the tunnel
request log itself (the claim's arrival over the tunnel is shown by the transport-bound session and the accepted claim).

### Verification results (after the last code change)

| Check | Result |
| --- | --- |
| `cargo test --workspace` | 542 passed, 0 failed |
| `cargo clippy --workspace --all-targets -D warnings` | clean |
| `cargo fmt` | clean for every crate of this work; `crates/cf-tunnel` (someone else's untracked work) is not formatted |
| `pnpm typecheck`, `eslint .` | clean |
| vitest | 818 passed, 5 skipped |
| host suite, VS Code Stable (`integration-tests/run.mjs --versions stable`) | PASS |
| VSIX `win32-x64` | built, `verify-vsix` ok, sha256 `cf59b508f5bd513b8036059ec885fd0f224a7eba4eed2c87accfa5488b404c4c` |
| Not run | Insiders/1.147 host suites, Remote-WSL, macOS, arm64, Remote-SSH, Dev Containers, GitHub CI (needs a push), live OAuth |

### Audit summary

No P0. P1 fixed: child gate on MCP Tasks, default delegation `[read]`, fail-closed bindings after prune/storage error
(tombstones), revocation fencing on every revoke path. P2 fixed: OAuth limiter lock-out, scope drift, consent flooding,
ceiling reset, claim-before-check, personal browser profile list, menu Enter guard, audit attribution. **Accepted residual
risks:** (1) until a session calls `agent_claim` it has the connector principal's normal rights, so delegation scopes are
a ceiling for claimed sessions, not a sandbox (documented; use read-only connector scopes and the asking permission
mode); (2) the CDP port is not proven to belong to the launched Chrome (a local process could race the port);
(3) crash orphans of managed tabs are not reaped; (4) `kill_tree` after exit can hit a reused pid; (5) on Windows the OAuth
files rely on the default `%LOCALAPPDATA%` ACL.

### Manual setup (owner)

ChatGPT: sign in on Chrome once (`node scripts/dev-chrome.mjs login`), connect the CodeMCP connector over the OpenAI
tunnel, refresh its tools whenever CodeMCP's tool list changes, then Control Center > Managed Agents > Enable (terms),
connector name (and app id), Chrome profile folder, Check readiness. OAuth public HTTPS: see `docs/oauth.md` (stable
HTTPS origin routed to the local origin port).

### OAuth live run (2026-12-10)

A throwaway Cloudflare Quick Tunnel (`cloudflared` on this machine, stopped afterwards) routed a public `https://*.trycloudflare.com` host to the
owner's OAuth origin; the owner set it as the HTTPS URL in the editor and **Test connection** passed. Real clients:
- **Codex CLI 0.172 (isolated temporary CODEX_HOME)**: discovered the metadata, used its CIMD client id
  `https://chatgpt.com/oauth/codex/client.json` (fetched by the gateway through the SSRF-safe resolver), got the loopback
  callback after the owner approved, and reported "Successfully logged in".
- **Generic standards client (`scripts/live-oauth.mjs`, DCR + PKCE S256)**: PRM and AS metadata exact (S256, `iss`, CIMD and
  DCR advertised); unauthenticated `/mcp` -> 401 with `resource_metadata`; DCR returned no secret; `/authorize` showed the
  waiting page with CSP; the owner approved in the editor; callback had `code`, matching `state` and `iss`; token response
  `read` + refresh token; `tools/list` returned 58 read tools (no `write_file`); `workspace_info` and `read_file` (first line of
  LICENSE) succeeded through the existing policy; `write_file` with the read token -> **403 insufficient_scope** before
  dispatch (no file created); a bad token -> 401 `invalid_token`; after the owner pressed Revoke the very next request
  -> **401**. Not tried: ChatGPT and Claude web as OAuth clients, refresh through a real client, Insiders/remote hosts.
