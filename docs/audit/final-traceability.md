# Capability traceability (release candidate)

Status of every capability row of the audit (`capabilities.md` holds the starting state and the reasoning). Values:
`implemented` (built and exercised by the tests named), `partial` (built; the gap is stated), `deferred` and
`superseded` (a decision, with the reason). A row is never `implemented` on the strength of a test that was not run;
what ran is in `docs/support-matrix.md` and `docs/audit/verification.md`.

Entry points are MCP tools unless a view or command is named. Test paths are relative to the repository root.

| ID | Status | Entry point | Main sources | Tests | Security controls | Limitation |
| --- | --- | --- | --- | --- | --- | --- |
| C01 | implemented | MCP HTTP and both tunnels | `crates/mcp`, `crates/gateway/src/hub.rs` | `crates/mcp/tests/dispatch.rs`, `crates/gateway/tests/mcp_http.rs` | one dispatcher, bearer and tunnel identities | real OpenAI service not run |
| C02 | implemented | sessionless calls, Tasks | `crates/mcp/src/session.rs` | `crates/mcp/tests/dispatch.rs` | controller identity per call | none |
| C03 | partial | `agent_*` | `crates/agents/src/engine.rs` (`attempt`, `set_state_at`) | `crates/agents/tests/isolation.rs` | a superseded attempt cannot change an agent; revival refused while the old run is registered | agents run the `codex` program in its own sandbox and do not call CodeMCP tools, so there is no per-attempt tool authority to revoke |
| C04 | implemented | every approval | `crates/gateway/src/governance.rs`, `extensions/ui/src/approvals.ts` | `crates/gateway/tests/governance.rs`, `extensions/ui/test/approvals.test.ts` | fingerprint binds tool, arguments, caller, workspace generation, agent, attempt; replay refused; stale proposals/plans refused at apply | the prompt for `edit_apply` and `git_commit_apply` names an id; the editor fetches the object from the host to show it |
| C05 | implemented | `run_command`, `process_start`, agents | `extensions/workspace/src/redact.ts`, `crates/agents/src/backend.rs` | `extensions/workspace/test/redact.test.ts`, `runner.test.ts` | environment allow-list; foreign `.env` keys absent | none |
| C06 | implemented | lease | `crates/coordinator` | `crates/coordinator/tests/coordination.rs` | failed write never yields an Active lease | none |
| C07 | implemented | `idempotencyKey`, operation journal | `crates/coordinator/src/store.rs` | `crates/gateway/tests/governance.rs` | a reused key is a `Conflict` | none |
| C08 | superseded | tunnels | `crates/openai-tunnel` | `crates/openai-tunnel/tests` | supervised binary is the secure path | no in-process tunnel |
| C09 | deferred | n/a | n/a | n/a | n/a | CodeMCP is a server, not a host of upstream MCP servers |
| C10 | implemented | `read_file` (`startLine`, `outline`, `anchors`) | `extensions/workspace/src/files.ts` | `extensions/workspace/test/catalog.test.ts` | masked output, sensitive paths refused | outline needs a grammar (registry reports status) |
| C11 | implemented | `document_symbols`, `hover`, `find_implementations`, `code_actions` | `extensions/workspace/src/catalog.ts` | `extensions/workspace/test/catalog.test.ts`, host suite | provider results only | `code_actions` lists, it does not apply |
| C12 | implemented | `lsp_rename` then `edit_apply` | `extensions/workspace/src/edit.ts` | `extensions/workspace/test/catalog.test.ts` | preview only, per-file revisions, approval at apply | depends on the language server |
| C13 | implemented | `ast_search`, `ast_grammars`, `ast_grammar_install` | `crates/ast` | `crates/ast/tests`, `extensions/workspace/test/grammars.test.ts` | pinned digests, size bounds, install only with approval and setting | 18 grammars linked, 39 downloaded on demand; a grammar is used only if it matches its pinned digest |
| C14 | implemented | `search_text` | `extensions/workspace/src/catalog.ts` | `extensions/workspace/test/bench.test.ts` | linear-time regex | decision: editor `findFiles` kept; benchmark in `docs/audit/performance.md` |
| C15 | implemented | `edit_lines` | `crates/edit`, `extensions/workspace/src/edit.ts` | `crates/edit/tests`, `catalog.test.ts` | stale anchor changes nothing and returns fresh anchors | none |
| C16 | partial | `edit_file`/`edit_lines` `expectedRevision`, `edit_apply` | `extensions/workspace/src/edit.ts` | `catalog.test.ts` | revision checked at apply, all-or-nothing WorkspaceEdit | the editor applies a WorkspaceEdit atomically; no separate "uncertain" outcome is reported |
| C17 | implemented | `ast_rewrite` then `edit_apply` | `crates/ast`, `edit.ts` | `catalog.test.ts` | preview only | parse errors skip a file and are reported |
| C18 | partial | `lsp_rename` | `edit.ts` | `catalog.test.ts` | per-file revisions | code actions are not applied by CodeMCP |
| C19 | implemented | `debug_*` | `extensions/workspace/src/debug.ts` | `extensions/workspace/test/debug.test.ts`, host suite (real adapter) | adoption of a user session needs approval; CodeMCP-started sessions end with the activation | public Debug API only |
| C20 | partial | `test_discover`, `test_run`, `test_status`, `test_failures` | `extensions/workspace/src/exec-tools.ts`, `testreport.ts` | `extensions/workspace/test/exec.test.ts` | JUnit/TAP count only if written during the run | no public API runs other extensions' tests, so tests run as commands |
| C21 | implemented | `process_*` | `extensions/workspace/src/processes.ts` | `exec.test.ts` | requested, signal_sent, confirmed, unknown; owner and generation bound | none |
| C22 | implemented | `git_hunks`, `git_show`, `git_conflicts` | `crates/vcs`, `extensions/workspace/src/gitops.ts` | `crates/vcs/tests`, `extensions/workspace/test/gitops.test.ts` | `rev` options refused, filter drivers refused, masked | renames appear as delete plus add |
| C23 | implemented | `git_commit_plan`, `git_commit_apply` | `gitops.ts` | `gitops.test.ts` | approval every time, no grant; stale index/HEAD refused; never pushes, amends or resets | `independentlyTested` is always false |
| C24 | implemented | `git_commit_apply` | `gitops.ts` | `gitops.test.ts` | alternate index starting at HEAD; user's staged entry byte-identical; hooks run | no `--no-verify` |
| C25 | implemented | `git_conflicts`, `git_resolve_preview` | `gitops.ts` | `gitops.test.ts` | one region per proposal, applied through `edit_apply` | text files only |
| C26 | partial | `agent_*` | `engine.rs` | `isolation.rs` | logical agent id with attempts; revive-then-schedule ordering | see C03 |
| C27 | implemented | `agent_spawn` `outputSchema` | `engine.rs` | `crates/agents/tests/isolation.rs`, `extensions/workspace/test/agent-isolation.test.ts` | wrong answers fail the agent and are never returned as typed data | schema at most 16 KiB |
| C28 | implemented | `agent_spawn` `isolation: "worktree"`, `agent_integrate`, `agent_discard` | `crates/agents/src/isolation.rs`, `extensions/workspace/src/agent-integrate.ts` | `isolation.rs`, `agent-isolation.test.ts` | user's index, branches and files untouched; integration only for unchanged modified text files; copies of interrupted agents are `uncertain` | root must be the repository top level; the repository's `.git/worktrees` gains an entry while the copy exists |
| C29 | partial | `agent_get` (`worktree`) | `engine.rs` | `isolation.rs` | copies survive restarts and pruning until integrated or discarded | the event journal keeps the last 200 events per agent; no separate continuation journal |
| C30 | partial | `agent_revive`, view command | `engine.rs`, `extensions/ui/src/panels.ts` | `isolation.rs`, `extensions/ui/test/models.test.ts` | only for resumable backends and agents with a session | no per-attempt steering: `agent_send` targets the agent |
| C31 | partial | `skill_list`, `skill_read` | `extensions/workspace/src/skills.ts` | `extensions/workspace/test/intelligence.test.ts` | SKILL.md revision, `outdated` notice, precedence and shadows | project rule files are read by `project_context`; there is no rules inventory with acknowledgements |
| C32 | implemented | `project_context` `mode` | `extensions/workspace/src/context.ts` | `intelligence.test.ts` | digests per source, unsaved buffers included, masked, cache cleared on workspace change | not an indexed knowledge base |
| C33 | partial | `memory_update`, `memory_delete` `expectedRevision` | `crates/memory` | `crates/memory/tests/memory.rs`, `intelligence.test.ts` | stale revision is a `Conflict` | no `hypothesis` provenance kind and no revision history table |
| C34 | implemented | `resource_read`, `resource_list` | `extensions/workspace/src/resources.ts` | `extensions/workspace/test/resources.test.ts` | per-read owner, activation and lifetime checks; strict URI grammar | served as tools, not as MCP `resources/*` |
| C35 | implemented | `review_diff`, `review_commit`, `review_branch`, `review_assist`, `review_import`, `review_status` | `extensions/workspace/src/review.ts` | `extensions/workspace/test/review.test.ts` | masked diff to agents and in results; no review fabricated | static-only unless agents run; heuristics are small |
| C36 | implemented | `experiment_*` | `extensions/workspace/src/experiment.ts` | `extensions/workspace/test/experiment.test.ts` | isolated copy, permitted paths, approval per run, caps | in memory only; a screening rule, not a significance test |
| C37 | deferred | n/a | n/a | n/a | n/a | persistent eval cells are not provided (no evidenced containment) |
| C38 | partial | browser tools | `crates/browser` | `crates/browser/tests` | managed profile, SSRF limits | no web search or page-reading beyond them |
| C39 | deferred | n/a | n/a | n/a | n/a | OS-level automation stays outside default authority |
| C40 | partial | Agent Tasks view | `extensions/ui/src/models.ts`, `panels.ts` | `extensions/ui/test/models.test.ts` | revive only where it can work; discard needs a warning | attempt number only, no attempt history; no steering |
| C41 | partial | approval prompt, Agent Tasks "View copy changes" | `approvals.ts`, `host.ts` (`inspect.subject`) | `approvals.test.ts`, `gitops.test.ts`, `resources.test.ts` | stale line first | proposals and plans are shown as text in the prompt; only an agent copy opens the native diff editor |
| C42 | implemented | n/a | `scripts/verify-vsix.mjs`, `docs/audit/verification.md` | naming and privacy scans (commands recorded) | no developer paths or credentials in the VSIX | none |
