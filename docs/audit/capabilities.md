# Capability audit

Audit of the implemented `vscode` branch against two read-only references:

- CodeMCP `main` at `e629cc47a131b781def2b90b52c7d531c5c5477c` (the Go product).
- Oh My Pi at `9fb37e220c7933149cbd452816ec70d8acda9265` (MIT licensed; ideas are re-implemented, no code is copied).

Starting point: `vscode` at `3cfef3bd61`, clean tree. Status values: `implemented`, `partial`, `missing`, `blocked`, `superseded`,
`deferred`. A row is `missing` only after searching `crates/` and `extensions/`. Evidence cites real files; tests that were
not run are listed under "Unexecuted" in `risks.md`.

Baseline facts that shape every row:

- 31 tools in the workspace catalog (`extensions/codemcp/src/workspace/catalog.ts`) plus gateway-local `browser_*` and `agent_*`.
- `edit_file` applies exact-text edits against the original text (`textedit.ts`); there is no content revision or anchor.
- `search_text` scans files from `findFiles` (5000 files max) in JS or the native linear-time regex engine.
- Execution envelope carries workspace generation but no agent attempt, source revision, intent or idempotency key
  (`crates/protocol/src/lib.rs`, `ExecutionEnvelope`).
- Agents bind a workspace generation (`crates/agents/src/engine.rs`, `bind`) but have no per-attempt generation.
- Git tools are read-only: `git_status`, `git_diff`, `git_log`.
- MCP `resources/*` is served (`crates/mcp/src/server.rs`) but only a small gateway resource set is registered
  (`crates/gateway/src/tools.rs`, `resources`).

```yaml
- capability_id: C01
  priority: P0
  local_status: implemented
  existing_code: [crates/mcp/src/server.rs, crates/mcp/src/registry.rs, crates/gateway/src/hub.rs]
  existing_tests: [crates/mcp/tests/dispatch.rs, crates/gateway/tests/mcp_http.rs, crates/gateway/tests/openai_tunnel.rs]
  verified_evidence: ["cargo test --workspace passed at 3cfef3bd61 (Windows 182, Debian 181)"]
  upstream_reference: {project: codemcp-main, pinned_commit: e629cc47a131b781def2b90b52c7d531c5c5477c, path: docs/mcp.md}
  needed_delta: "none; one dispatcher serves local HTTP and both tunnels. Extend only when new tools are added."
  impact: []
  adr: ADR-0014
  acceptance_tests: [crates/mcp/tests/dispatch.rs]
- capability_id: C02
  priority: P0
  local_status: implemented
  existing_code: [crates/mcp/src/session.rs, crates/mcp/src/server.rs]
  existing_tests: [crates/mcp/tests/dispatch.rs, crates/gateway/tests/mcp_http.rs]
  verified_evidence: ["sessionless calls, controller identity and the Tasks extension are covered by dispatch tests"]
  upstream_reference: {project: codemcp-main, pinned_commit: e629cc47a131b781def2b90b52c7d531c5c5477c, path: docs/mcp.md}
  needed_delta: "none"
  impact: []
  adr: ADR-0014
  acceptance_tests: [crates/mcp/tests/dispatch.rs]
- capability_id: C03
  priority: P0
  local_status: partial
  existing_code: [crates/coordinator/src/store.rs, crates/agents/src/engine.rs, crates/protocol/src/lib.rs]
  existing_tests: [crates/coordinator/tests/coordination.rs, crates/agents/tests/engine.rs]
  verified_evidence: ["activation generation fences stale requests; agents are interrupted when the bound generation changes"]
  upstream_reference: {project: codemcp-main, pinned_commit: e629cc47a131b781def2b90b52c7d531c5c5477c, path: internal/agent/claim.go}
  needed_delta: "agent attempt generation (a physical attempt under a stable logical agent), tool authority revoked per attempt, stale callbacks rejected"
  impact: [schema, storage, security]
  adr: ADR-0018
  acceptance_tests: ["agents: stale attempt cannot call tools after revival"]
- capability_id: C04
  priority: P0
  local_status: partial
  existing_code: [crates/gateway/src/governance.rs, extensions/codemcp/src/ui/approvals.ts]
  existing_tests: [crates/gateway/tests/governance.rs, extensions/codemcp/test/approvals.test.ts]
  verified_evidence: ["approvals bind a fingerprint of tool and arguments plus narrow session grants"]
  upstream_reference: {project: oh-my-pi, pinned_commit: 9fb37e220c7933149cbd452816ec70d8acda9265, path: packages/coding-agent/src/tools}
  needed_delta: "bind approvals to caller, operation, source revision and attempt; reject replay after the bound revision changes"
  impact: [schema, security]
  adr: ADR-0018
  acceptance_tests: ["governance: approval rejected after source revision change"]
- capability_id: C05
  priority: P0
  local_status: partial
  existing_code: [extensions/codemcp/src/workspace/redact.ts, extensions/codemcp/src/workspace/runner.ts, crates/agents/src/backend.rs]
  existing_tests: [extensions/codemcp/test/redact.test.ts, extensions/codemcp/test/runner.test.ts, crates/agents/tests/process_backend.rs]
  verified_evidence: ["run_command builds its environment with an allow-list (safeEnv)"]
  upstream_reference: {project: oh-my-pi, pinned_commit: 9fb37e220c7933149cbd452816ec70d8acda9265, path: packages/coding-agent/src/exec}
  needed_delta: "a regression test that a project .env and gateway secrets reach neither run_command nor agent backends; same rule for new process paths"
  impact: [security]
  adr: null
  acceptance_tests: ["workspace: foreign .env keys absent in child env"]
- capability_id: C06
  priority: P0
  local_status: partial
  existing_code: [crates/coordinator/src/lock.rs, crates/coordinator/src/store.rs]
  existing_tests: [crates/coordinator/tests/coordination.rs]
  verified_evidence: ["lock contention is reported as Busy; any other I/O error is an error, not ownership"]
  upstream_reference: {project: oh-my-pi, pinned_commit: 9fb37e220c7933149cbd452816ec70d8acda9265, path: packages/coding-agent/src/session}
  needed_delta: "explicit test that a failing lock/db write never yields an Active lease and never demotes a live holder"
  impact: [security]
  adr: null
  acceptance_tests: ["coordinator: I/O failure keeps lease state unchanged"]
- capability_id: C07
  priority: P0
  local_status: implemented
  existing_code: [crates/openai-tunnel/src/client.rs, crates/openai-tunnel/src/wire.rs]
  existing_tests: [crates/openai-tunnel/tests/contract.rs, crates/gateway/tests/openai_tunnel.rs]
  verified_evidence: ["wire contract tests pass; the real OpenAI service was environment_blocked (no credential)"]
  upstream_reference: {project: codemcp-main, pinned_commit: e629cc47a131b781def2b90b52c7d531c5c5477c, path: docs/mcp.md}
  needed_delta: "none (reconnect during an active mutation is covered by the new operation journal)"
  impact: []
  adr: ADR-0014
  acceptance_tests: [crates/openai-tunnel/tests/contract.rs]
- capability_id: C08
  priority: P1
  local_status: superseded
  existing_code: [crates/cloudflare/src/process.rs, crates/cloudflare/src/access.rs, crates/gateway/src/cloudflare.rs]
  existing_tests: [crates/cloudflare/tests/process.rs, crates/cloudflare/tests/access.rs, crates/gateway/tests/cloudflare.rs]
  verified_evidence: ["supervised cloudflared with Named and Quick modes and Access validation; real Named tunnel environment_blocked"]
  upstream_reference: {project: codemcp-main, pinned_commit: e629cc47a131b781def2b90b52c7d531c5c5477c, path: docs/mcp.md}
  needed_delta: "none; an in-process tunnel has no public Rust implementation and the supervised binary is the documented secure path"
  impact: []
  adr: null
  acceptance_tests: [crates/cloudflare/tests/process.rs]
- capability_id: C09
  priority: P2
  local_status: deferred
  existing_code: []
  existing_tests: []
  verified_evidence: ["searched crates/ and extensions/ for an MCP client host: none; rmcp is a test-only conformance client"]
  upstream_reference: {project: oh-my-pi, pinned_commit: 9fb37e220c7933149cbd452816ec70d8acda9265, path: docs/mcp-runtime-lifecycle.md}
  needed_delta: "none; CodeMCP is an MCP server for an external client, not a host of upstream servers. Priority lowered from P1 with this rationale."
  impact: []
  adr: ADR-0014
  acceptance_tests: []
- capability_id: C10
  priority: P0
  local_status: partial
  existing_code: [extensions/codemcp/src/workspace/files.ts, extensions/codemcp/src/workspace/context.ts]
  existing_tests: [extensions/codemcp/test/files.test.ts, extensions/codemcp/test/intelligence.test.ts]
  verified_evidence: ["read_file takes offset and maxBytes, prefers dirty editor text, rejects symlink escapes"]
  upstream_reference: {project: oh-my-pi, pinned_commit: 9fb37e220c7933149cbd452816ec70d8acda9265, path: docs/tools/read.md}
  needed_delta: "line ranges, symbol outline, content revision in every result, stable pagination cursor, per-call output budget"
  impact: [schema, editor-api]
  adr: ADR-0019
  acceptance_tests: ["workspace: read returns revision, outline and bounded pages"]
- capability_id: C11
  priority: P0
  local_status: partial
  existing_code: [extensions/codemcp/src/workspace/catalog.ts, extensions/codemcp/src/workspace/editor.ts, extensions/codemcp/src/workspace/editor-api.ts]
  existing_tests: [extensions/codemcp/test/catalog.test.ts, integration-tests/test]
  verified_evidence: ["find_symbols, go_to_definition, find_references and get_diagnostics run through VS Code providers in the host suite"]
  upstream_reference: {project: oh-my-pi, pinned_commit: 9fb37e220c7933149cbd452816ec70d8acda9265, path: docs/tools/lsp.md}
  needed_delta: "hover, document symbols, implementations, code actions; provider capability probe in each result"
  impact: [editor-api]
  adr: null
  acceptance_tests: ["host: hover and implementation against a real language server"]
- capability_id: C12
  priority: P0
  local_status: missing
  existing_code: []
  existing_tests: []
  verified_evidence: ["searched for rename provider use (executeDocumentRenameProvider): none"]
  upstream_reference: {project: oh-my-pi, pinned_commit: 9fb37e220c7933149cbd452816ec70d8acda9265, path: docs/tools/lsp.md}
  needed_delta: "lsp_rename that previews a WorkspaceEdit (files, ranges, revisions) and applies it only through the edit transaction"
  impact: [editor-api, security]
  adr: ADR-0020
  acceptance_tests: ["host: rename preview then apply with dirty buffer and stale rejection"]
- capability_id: C13
  priority: P0
  local_status: missing
  existing_code: []
  existing_tests: []
  verified_evidence: ["searched crates/ for tree-sitter or ast-grep: none"]
  upstream_reference: {project: oh-my-pi, pinned_commit: 9fb37e220c7933149cbd452816ec70d8acda9265, path: crates/ast}
  needed_delta: "native Rust structural search and outline over a bounded language set, with parse-error reporting"
  impact: [schema, native]
  adr: ADR-0021
  acceptance_tests: ["native: structural query matches syntax, not comments or strings"]
- capability_id: C14
  priority: P1
  local_status: partial
  existing_code: [extensions/codemcp/src/workspace/catalog.ts, crates/native-workspace/src/lib.rs]
  existing_tests: [extensions/codemcp/test/catalog.test.ts, extensions/codemcp/test/native-real.test.ts]
  verified_evidence: ["search_text p50 36 ms over 400 files x 200 lines on Windows (benchmark below)"]
  upstream_reference: {project: oh-my-pi, pinned_commit: 9fb37e220c7933149cbd452816ec70d8acda9265, path: crates/natives}
  needed_delta: "adopt a native searcher only if a repeatable benchmark shows a win; otherwise keep editor findFiles"
  impact: [performance]
  adr: null
  acceptance_tests: ["bench: before/after on the same fixture"]
- capability_id: C15
  priority: P0
  local_status: missing
  existing_code: [extensions/codemcp/src/workspace/textedit.ts]
  existing_tests: [extensions/codemcp/test/textedit.test.ts]
  verified_evidence: ["only exact oldText edits exist; no line anchors or content hash"]
  upstream_reference: {project: oh-my-pi, pinned_commit: 9fb37e220c7933149cbd452816ec70d8acda9265, path: crates/edit}
  needed_delta: "line-hash anchors validated against a source snapshot; mismatch returns fresh anchors, never a guess"
  impact: [schema, native, security]
  adr: ADR-0020
  acceptance_tests: ["native: anchor mismatch, CRLF, unicode, duplicate lines"]
- capability_id: C16
  priority: P0
  local_status: partial
  existing_code: [extensions/codemcp/src/workspace/editor.ts, extensions/codemcp/src/workspace/textedit.ts]
  existing_tests: [extensions/codemcp/test/textedit.test.ts, extensions/codemcp/test/catalog.test.ts]
  verified_evidence: ["multi-edit is atomic per file through WorkspaceEdit; dirty buffers are the base"]
  upstream_reference: {project: oh-my-pi, pinned_commit: 9fb37e220c7933149cbd452816ec70d8acda9265, path: crates/edit}
  needed_delta: "expected-revision check at apply, multi-file transaction with rollback evidence, applied/failed/uncertain result"
  impact: [schema, editor-api]
  adr: ADR-0020
  acceptance_tests: ["host: stale revision rejected; concurrent user edit detected"]
- capability_id: C17
  priority: P0
  local_status: missing
  existing_code: []
  existing_tests: []
  verified_evidence: ["no structural rewrite anywhere"]
  upstream_reference: {project: oh-my-pi, pinned_commit: 9fb37e220c7933149cbd452816ec70d8acda9265, path: docs/tools/ast-edit.md}
  needed_delta: "AST rewrite that produces a preview proposal; apply goes through the edit transaction"
  impact: [schema, native]
  adr: ADR-0021
  acceptance_tests: ["native: rewrite preview equals applied result"]
- capability_id: C18
  priority: P0
  local_status: partial
  existing_code: [extensions/codemcp/src/workspace/editor.ts]
  existing_tests: [extensions/codemcp/test/catalog.test.ts]
  verified_evidence: ["single-file edits go through the editor so dirty buffers are preserved"]
  upstream_reference: {project: oh-my-pi, pinned_commit: 9fb37e220c7933149cbd452816ec70d8acda9265, path: docs/tools/lsp.md}
  needed_delta: "multi-file WorkspaceEdit (rename, code action) with per-file revision guards"
  impact: [editor-api]
  adr: ADR-0020
  acceptance_tests: ["host: multi-file edit with one dirty and one stale file"]
- capability_id: C19
  priority: P0
  local_status: missing
  existing_code: []
  existing_tests: []
  verified_evidence: ["searched for vscode.debug use: none"]
  upstream_reference: {project: oh-my-pi, pinned_commit: 9fb37e220c7933149cbd452816ec70d8acda9265, path: docs/tools/debug.md}
  needed_delta: "debug session registry and typed debug tools over the public Debug API with capability probing and adoption policy"
  impact: [schema, editor-api, security]
  adr: ADR-0022
  acceptance_tests: ["host: launch, breakpoint, stack, variables, terminate against a real adapter"]
- capability_id: C20
  priority: P0
  local_status: partial
  existing_code: [extensions/codemcp/src/workspace/runner.ts, extensions/codemcp/src/workspace/catalog.ts]
  existing_tests: [extensions/codemcp/test/runner.test.ts]
  verified_evidence: ["run_command reports the child's real exit status, never terminal text"]
  upstream_reference: {project: oh-my-pi, pinned_commit: 9fb37e220c7933149cbd452816ec70d8acda9265, path: docs/tools/debug.md}
  needed_delta: "test_discover/test_run/test_status with report parsing and provenance; no public API invokes other extensions' tests, so use configured commands"
  impact: [schema, editor-api]
  adr: ADR-0022
  acceptance_tests: ["workspace: deliberate failure and rerun with parsed report"]
- capability_id: C21
  priority: P0
  local_status: partial
  existing_code: [extensions/codemcp/src/workspace/runner.ts, crates/cloudflare/src/jobguard.rs]
  existing_tests: [extensions/codemcp/test/runner.test.ts, crates/cloudflare/tests/process.rs]
  verified_evidence: ["tree kill uses taskkill /T on Windows and a process group on POSIX; timeout and cancel tested"]
  upstream_reference: {project: codemcp-main, pinned_commit: e629cc47a131b781def2b90b52c7d531c5c5477c, path: docs/native-execution-and-credential-boundaries.md}
  needed_delta: "cancellation state machine (requested, signal_sent, confirmed, unknown) and async status by process id"
  impact: [schema]
  adr: ADR-0022
  acceptance_tests: ["workspace: cancel reports confirmed only after exit"]
- capability_id: C22
  priority: P0
  local_status: partial
  existing_code: [extensions/codemcp/src/workspace/git.ts]
  existing_tests: [extensions/codemcp/test/git.test.ts]
  verified_evidence: ["status, diff and log exist and are read-only"]
  upstream_reference: {project: oh-my-pi, pinned_commit: 9fb37e220c7933149cbd452816ec70d8acda9265, path: crates/vcs}
  needed_delta: "per-file and hunk diff, show, conflicts, selective staging preview"
  impact: [schema]
  adr: ADR-0023
  acceptance_tests: ["workspace: hunk selection on a real repository"]
- capability_id: C23
  priority: P1
  local_status: missing
  existing_code: []
  existing_tests: []
  verified_evidence: ["no commit tool exists"]
  upstream_reference: {project: oh-my-pi, pinned_commit: 9fb37e220c7933149cbd452816ec70d8acda9265, path: packages/coding-agent/src/commit/agentic}
  needed_delta: "commit plan validated against the staged diff, then applied on explicit approval"
  impact: [schema, security]
  adr: ADR-0023
  acceptance_tests: ["workspace: message validation against the real diff"]
- capability_id: C24
  priority: P1
  local_status: missing
  existing_code: []
  existing_tests: []
  verified_evidence: ["no staging code"]
  upstream_reference: {project: oh-my-pi, pinned_commit: 9fb37e220c7933149cbd452816ec70d8acda9265, path: packages/coding-agent/src/commit/agentic}
  needed_delta: "dependency ordering, alternate-index staging that leaves the user's index byte-identical"
  impact: [security]
  adr: ADR-0023
  acceptance_tests: ["workspace: pre-staged index unchanged after a plan applies"]
- capability_id: C25
  priority: P1
  local_status: missing
  existing_code: []
  existing_tests: []
  verified_evidence: ["no conflict code"]
  upstream_reference: {project: oh-my-pi, pinned_commit: 9fb37e220c7933149cbd452816ec70d8acda9265, path: docs/tools}
  needed_delta: "conflict inventory with base/ours/theirs and previewed resolution through the edit transaction"
  impact: [schema]
  adr: ADR-0023
  acceptance_tests: ["workspace: real three-way conflict"]
- capability_id: C26
  priority: P0
  local_status: partial
  existing_code: [crates/agents/src/engine.rs, crates/agents/src/backend.rs]
  existing_tests: [crates/agents/tests/engine.rs, crates/agents/tests/process_backend.rs, crates/agents/tests/real_codex.rs]
  verified_evidence: ["persisted agents recover after restart; watchdog and capacity limits exist"]
  upstream_reference: {project: codemcp-main, pinned_commit: e629cc47a131b781def2b90b52c7d531c5c5477c, path: internal/agent}
  needed_delta: "logical agent id with physical attempts, attempt-scoped authority, revoke-then-recover ordering"
  impact: [schema, storage]
  adr: ADR-0018
  acceptance_tests: ["agents: recovery bumps attempt and fences the old one"]
- capability_id: C27
  priority: P0
  local_status: missing
  existing_code: []
  existing_tests: []
  verified_evidence: ["agent results are free text; no outputSchema validation (searched crates/agents)"]
  upstream_reference: {project: oh-my-pi, pinned_commit: 9fb37e220c7933149cbd452816ec70d8acda9265, path: docs/tools/task.md}
  needed_delta: "optional JSON Schema on agent_spawn with deterministic validation errors"
  impact: [schema]
  adr: ADR-0024
  acceptance_tests: ["agents: bad result rejected, good result stored"]
- capability_id: C28
  priority: P0
  local_status: missing
  existing_code: []
  existing_tests: []
  verified_evidence: ["agents run in the workspace root; no worktree creation"]
  upstream_reference: {project: oh-my-pi, pinned_commit: 9fb37e220c7933149cbd452816ec70d8acda9265, path: docs/tools/task.md}
  needed_delta: "git worktree children owned by the parent workspace, never activated globally"
  impact: [storage, security]
  adr: ADR-0024
  acceptance_tests: ["agents: child edits leave parent index untouched"]
- capability_id: C29
  priority: P0
  local_status: partial
  existing_code: [crates/agents/src/engine.rs]
  existing_tests: [crates/agents/tests/engine.rs]
  verified_evidence: ["state and activity are persisted; interrupted agents are marked on restart"]
  upstream_reference: {project: codemcp-main, pinned_commit: e629cc47a131b781def2b90b52c7d531c5c5477c, path: internal/agent/continuation.go}
  needed_delta: "bounded continuation journal and retention markers for unmerged child work"
  impact: [storage]
  adr: ADR-0024
  acceptance_tests: ["agents: crash keeps unmerged worktree"]
- capability_id: C30
  priority: P1
  local_status: partial
  existing_code: [crates/agents/src/engine.rs, crates/gateway/src/tools.rs]
  existing_tests: [crates/agents/tests/engine.rs, crates/gateway/tests/agents_http.rs]
  verified_evidence: ["spawn, wait, send, cancel exist with owner checks"]
  upstream_reference: {project: oh-my-pi, pinned_commit: 9fb37e220c7933149cbd452816ec70d8acda9265, path: docs/agent-hub.md}
  needed_delta: "revive (only when the backend can resume) and attempt-targeted steering"
  impact: [schema]
  adr: ADR-0018
  acceptance_tests: ["agents: revive refused when backend cannot resume"]
- capability_id: C31
  priority: P1
  local_status: partial
  existing_code: [extensions/codemcp/src/workspace/skills.ts]
  existing_tests: [extensions/codemcp/test/skills.test.ts]
  verified_evidence: ["SKILL.md discovery with scope precedence and shadowing; lazy body read"]
  upstream_reference: {project: codemcp-main, pinned_commit: e629cc47a131b781def2b90b52c7d531c5c5477c, path: internal/tools/rules_bootstrap.go}
  needed_delta: "content digest and revision per skill and project rule, outdated-reference notice"
  impact: [schema]
  adr: ADR-0025
  acceptance_tests: ["workspace: edited skill changes its revision"]
- capability_id: C32
  priority: P1
  local_status: partial
  existing_code: [extensions/codemcp/src/workspace/context.ts]
  existing_tests: [extensions/codemcp/test/intelligence.test.ts]
  verified_evidence: ["project_context with a cache bound to the workspace"]
  upstream_reference: {project: codemcp-main, pinned_commit: e629cc47a131b781def2b90b52c7d531c5c5477c, path: docs/skills.md}
  needed_delta: "manifest and delta modes with stable hashes bound to workspace generation"
  impact: [schema]
  adr: ADR-0025
  acceptance_tests: ["workspace: delta reflects an unsaved edit"]
- capability_id: C33
  priority: P1
  local_status: partial
  existing_code: [crates/memory/src/lib.rs]
  existing_tests: [crates/memory/tests/memory.rs]
  verified_evidence: ["private SQLite/FTS5 per identity with save, search, update, delete"]
  upstream_reference: {project: oh-my-pi, pinned_commit: 9fb37e220c7933149cbd452816ec70d8acda9265, path: docs/tools/memory_edit.md}
  needed_delta: "revision compare-and-swap on update and provenance kind (observed, user, hypothesis)"
  impact: [storage, schema]
  adr: ADR-0025
  acceptance_tests: ["memory: concurrent update with a stale revision fails"]
- capability_id: C34
  priority: P1
  local_status: partial
  existing_code: [crates/mcp/src/server.rs, crates/gateway/src/tools.rs]
  existing_tests: [crates/mcp/tests/dispatch.rs]
  verified_evidence: ["resources/list, templates and read are served by the dispatcher"]
  upstream_reference: {project: oh-my-pi, pinned_commit: 9fb37e220c7933149cbd452816ec70d8acda9265, path: docs/tools/read.md}
  needed_delta: "scheme registry (agents, processes, git, skills, memory, artifacts) with per-read authorization and pagination"
  impact: [schema, security]
  adr: ADR-0026
  acceptance_tests: ["gateway: cross-principal agent output read denied"]
- capability_id: C35
  priority: P1
  local_status: missing
  existing_code: []
  existing_tests: []
  verified_evidence: ["no review tool; agents are generic"]
  upstream_reference: {project: oh-my-pi, pinned_commit: 9fb37e220c7933149cbd452816ec70d8acda9265, path: packages/coding-agent/src}
  needed_delta: "review tools over an immutable diff snapshot with schema-validated P0-P3 findings and a static-only fallback"
  impact: [schema]
  adr: ADR-0027
  acceptance_tests: ["workspace: stale finding detection"]
- capability_id: C36
  priority: P1
  local_status: missing
  existing_code: []
  existing_tests: []
  verified_evidence: ["no experiment runner"]
  upstream_reference: {project: oh-my-pi, pinned_commit: 9fb37e220c7933149cbd452816ec70d8acda9265, path: docs/autoresearch.md}
  needed_delta: "experiment prepare/run/compare in an isolated worktree with caps and variance reporting"
  impact: [schema]
  adr: ADR-0027
  acceptance_tests: ["workspace: unparseable metric fails the run"]
- capability_id: C37
  priority: P2
  local_status: deferred
  existing_code: []
  existing_tests: []
  verified_evidence: ["no kernel or REPL; no isolation primitive that is verifiable on every target"]
  upstream_reference: {project: oh-my-pi, pinned_commit: 9fb37e220c7933149cbd452816ec70d8acda9265, path: docs/tools/eval.md}
  needed_delta: "disabled by default and reported unsupported until containment is proven per platform"
  impact: [security]
  adr: ADR-0027
  acceptance_tests: []
- capability_id: C38
  priority: P2
  local_status: partial
  existing_code: [crates/browser/src/manager.rs, crates/browser/src/policy.rs]
  existing_tests: [crates/browser/tests/real_browser.rs, crates/gateway/tests/browser_http.rs]
  verified_evidence: ["managed Chromium sessions with separate profile and URL policy; real-browser tests"]
  upstream_reference: {project: oh-my-pi, pinned_commit: 9fb37e220c7933149cbd452816ec70d8acda9265, path: docs/tools/browser.md}
  needed_delta: "none for inspection; web search/fetch is not added"
  impact: []
  adr: ADR-0017
  acceptance_tests: [crates/browser/tests/real_browser.rs]
- capability_id: C39
  priority: P2
  local_status: deferred
  existing_code: []
  existing_tests: []
  verified_evidence: ["not implemented by design"]
  upstream_reference: {project: oh-my-pi, pinned_commit: 9fb37e220c7933149cbd452816ec70d8acda9265, path: docs/tools/computer.md}
  needed_delta: "none; OS-level control stays outside default authority"
  impact: [security]
  adr: ADR-0027
  acceptance_tests: []
- capability_id: C40
  priority: P1
  local_status: partial
  existing_code: [extensions/codemcp/src/ui/models.ts, extensions/codemcp/src/ui/panels.ts, extensions/codemcp/src/ui/extension.ts]
  existing_tests: [extensions/codemcp/test/models.test.ts, integration-tests/test]
  verified_evidence: ["eight views including agents, approvals and activity; host suite passes"]
  upstream_reference: {project: oh-my-pi, pinned_commit: 9fb37e220c7933149cbd452816ec70d8acda9265, path: docs/agent-hub.md}
  needed_delta: "attempt history, worktree association, steer/cancel/revive actions gated by backend capability"
  impact: [editor-api]
  adr: null
  acceptance_tests: ["ui: revive hidden when unsupported"]
- capability_id: C41
  priority: P1
  local_status: missing
  existing_code: []
  existing_tests: []
  verified_evidence: ["no diff-preview or commit-plan UI"]
  upstream_reference: {project: oh-my-pi, pinned_commit: 9fb37e220c7933149cbd452816ec70d8acda9265, path: packages/coding-agent/src/commit}
  needed_delta: "native diff preview for edit proposals and commit plans with stale invalidation"
  impact: [editor-api]
  adr: null
  acceptance_tests: ["host: preview invalidated by an edit"]
- capability_id: C42
  priority: P0
  local_status: partial
  existing_code: [scripts/package.mjs, scripts/release.mjs, scripts/verify-vsix.mjs, .github/workflows/vscode-ci.yml]
  existing_tests: [integration-tests/run.mjs, integration-tests/smoke.mjs]
  verified_evidence: ["win32-x64 and linux-x64 VSIX built, verified, installed in clean hosts; official VS Code with Remote - WSL (Debian) passed"]
  upstream_reference: {project: codemcp-main, pinned_commit: e629cc47a131b781def2b90b52c7d531c5c5477c, path: docs/native-execution-release-compatibility.md}
  needed_delta: "privacy scan of repository and VSIX; schemas edited in place with unchanged identifiers"
  impact: [privacy]
  adr: ADR-0028
  acceptance_tests: ["release: privacy scan; old data opens after upgrade"]
```

## Baseline benchmark

`CODEMCP_BENCH=1 pnpm exec vitest run extensions/codemcp/test/bench.test.ts` on Windows 11, Node 26.13, fake editor,
400 files x 200 lines, warm cache:

| measurement | p50 (ms) | p95 (ms) |
|---|---:|---:|
| read_file | 0.20 | 0.34 |
| search_text (literal) | 36.26 | 38.54 |
| list_files (`src/*.ts`) | 1.52 | 1.77 |
| edit_file (one exact edit) | 0.50 | 0.63 |
