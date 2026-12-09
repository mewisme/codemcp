# Capability inventory and requirements disposition

> Historical record (phase 0). It mentions other editors because early research compared them; CodeMCP supports Microsoft Visual Studio Code only (ADR-0034), and the evidence files recorded on other editors were removed from `spikes/ext/evidence/`.

Anchored to `main` @ `e281ae16` (read-only behavioural reference; nothing here is a required parity list) and to the
master plan. Evidence for `main` behaviour: `git show main:<path>` on the paths cited.

Dispositions: **required** (must ship), **VS Code API** (implemented by TS adapter over a public stable API),
**Rust native** (implemented in the Rust core), **optional** (feature-detected / user opt-in), **deferred** (post-RC,
needs new evidence), **out of scope**.

## `main` reference map (what was read)

| Area | `main` paths read | Behaviour worth keeping (not code to port) |
| --- | --- | --- |
| MCP server | `internal/mcp/{discovery,tasks,tools,validation,jsonrpc_handler,http_runtime,subscriptions}.go` | one canonical registry; catalog hash; per-method validation; task + subscription plumbing |
| Tools | `internal/tools/{filesystem_tools,shell_tools,git_tools,search,workspace*,managed_agent_tools}.go` | tool names below; risk classes (`RiskCommand`); checkpoint-before-write; loop guard; approval-gated `run_command`/`start_process` |
| Approvals | `internal/approval/*` | canonical request hash, correlation, review explanation |
| Workspace/shell | `internal/workspace/{guard,shell_policy,mutation_lock,runtime_lock}.go` | root containment guard, shell policy, single runtime lock |
| Tunnel | `internal/tunnel/*`, `internal/integrations/cftunnel` | session transport, cancellation-safe transport, managed cloudflared |
| Agents | `internal/agent/{backend,manager,ownership,claim,wait}.go` | backend registry, capacity (`max_parallel`), claims, ownership, wait |
| Memory/context | `internal/memory/*`, `internal/projectcontext/*`, `internal/instruction*` | canonical memory with FTS-style index, project context/instructions |
| Skills | `internal/skills/*` | resolver precedence, validation, GitHub source with security checks |
| Security | `internal/{outboundpolicy,oslock,secretstore,mcpauth,network}`, `SECURITY.md` | outbound policy/SSRF, OS lock, secret store, client auth |
| Out of product scope here | `internal/interface/{tui,admin,web}`, `internal/telegram`, `internal/cli`, `internal/migration/*`, `internal/update`, `installer/` | CLI/TUI/Admin/Telegram/installer/updater — master plan §B excludes them |

## Requirements disposition matrix

| Capability | Disposition | Owner / API | Test | Phase |
| --- | --- | --- | --- | --- |
| Workspace identity, active workspace, multi-root | required, Rust native + VS Code API | coordinator (Rust) ← `workspace.workspaceFolders` | race + chaos suites | 2 |
| Single active workspace / handoff | required, Rust native | SQLite CAS + OS lock (spiked) | 100+ randomized races | 2 |
| MCP gateway (modern + legacy) | required, Rust native | `rmcp` 3.12.x | protocol fixtures + client E2E | 3 |
| File read / list / tree / glob | required, VS Code API | `workspace.fs`, `findFiles`, open `TextDocument` for dirty buffers | local + WSL, dirty-buffer | 3 (read), 6 |
| File write / edit / patch / rename / delete | required, VS Code API | `WorkspaceEdit` + document version check | conflict tests | 6 |
| Text search (grep) | required, VS Code API / Rust native | `findFiles` + bounded reader; Rust walker fallback | traversal/symlink | 6 |
| Symbols / definitions / references | required, VS Code API | `vscode.executeXProvider` commands | fixture project | 6 |
| Diagnostics | required, VS Code API | `languages.getDiagnostics` | fixture | 6 |
| Git (status/diff/log/show/add/commit/branch/checkout/stash) | required, VS Code API | `vscode.git` API v1 (verified present, `repos` populated); process adapter fallback with fixed argv | git fixture | 6 |
| Git push/pull/restore/reset | required (approval-gated), VS Code API | git API / process adapter | approval matrix | 6 |
| Shell command / process | required, VS Code API | Terminal + Shell Integration; Task `ProcessExecution` fallback | exit-code, no-`sendText`-success | 6 |
| Approvals | required, VS Code API + Rust policy | native modal; request-hash correlation | stale/changed/expired | 6 |
| Checkpoints / rewind | optional | `WorkspaceEdit` snapshots in workspace storage | — | deferred past 6 |
| Skills (`SKILL.md`) | required, Rust native | Rust loader; discovery precedence per ADR in Phase 7 | traversal, YAML | 7 |
| Memory | required, Rust native | SQLite + FTS5 in workspace-private storage | isolation, retention | 7 |
| Context builder / project context | required, VS Code API + Rust | selection, diagnostics, git diff, instructions | budget/freshness | 7 |
| Agent spawn/send/wait/cancel/list | required, Rust native | task engine; legacy `agent_*` + modern Tasks | ownership, limits | 8 |
| Fanout | required | Rust scheduler | disjoint writes | 8 |
| Agent backend | required: at least one real backend (decided Phase 8) | — | real E2E | 8 |
| Integrated Browser native adapter | **deferred / editor-specific** | proposed-only API (see ADR-0008) | — | 9 |
| Managed Chromium/CDP backend | optional | Rust + local UI host | login/isolation | 9 |
| OpenAI Secure Tunnel | required, Rust native | wire `2026-08-25` | fixtures + real (credential-gated) | 4 |
| Cloudflare Named | required, **managed `cloudflared`** first | spawn + origin JWT verify | JWT negatives | 5 |
| Cloudflare Quick | optional, dev-only, opt-in | managed `cloudflared` | explicit-opt-in | 5 |
| Network policy / SSRF | required, Rust native | outbound allowlist | SSRF fixtures | 5–6 |
| Extension management UI | required, VS Code API | views, Quick Pick, SecretStorage | UI tests | 10 |
| Integration APIs (`lm.registerMcpServerDefinitionProvider`) | optional | registers the local MCP endpoint with the editor (≥1.100 verified) | feature-detect | 10 |
| TUI / CLI / Admin web / Telegram / installer / updater | out of scope | — | — | — |
| `node_repl`, upstream MCP proxy, codegraph/RTK/typesafe/ponytail integrations | deferred | — | — | post-RC |
| Workspace register / arbitrary roots | out of scope (master plan §B) | — | — | — |

## Tool manifest (v1 naming, schema priorities)

Naming is new for this product; `main` names shown only as lineage. Priority P0 = required for the phase that
introduces it. All tools return structured content + text; every call carries the execution envelope
(master plan §E1).

| Tool | Category | `main` lineage | API | Priority / phase |
| --- | --- | --- | --- | --- |
| `workspace_info` | read | `workspace_status` | coordinator + `workspaceFolders` | P0 / 3 |
| `read_file` | read | `read_text_file` | open doc buffer else `workspace.fs` | P0 / 3 |
| `list_directory`, `directory_tree` | read | same | `workspace.fs.readDirectory` | P1 / 3–6 |
| `find_files` | read | `glob` | `findFiles` | P1 / 6 |
| `search_text` | read | `grep` | bounded search | P1 / 6 |
| `symbols_search`, `symbol_definition`, `symbol_references` | read | — | language providers | P1 / 6 |
| `diagnostics_get` | read | — | `getDiagnostics` | P1 / 6 |
| `write_file`, `edit_file`, `multi_edit`, `apply_patch` | write | same | `WorkspaceEdit` | P0 / 6 |
| `create_directory`, `move_file`, `copy_file`, `delete_file` | write | same | `workspace.fs` / edit | P1 / 6 |
| `git_status`, `git_diff`, `git_log`, `git_show` | read | `git_*` | git API | P1 / 6 |
| `git_add`, `git_commit`, `git_branch`, `git_checkout`, `git_stash` | write | `git_*` | git API | P1 / 6 |
| `git_restore`, `git_reset` | write (approval) | `git_*` | git API | P2 / 6 |
| `git_push`, `git_pull` | network (approval) | `git_*` | git API | P2 / 6 |
| `run_command` | execute (approval) | `run_command` | terminal + shell integration | P0 / 6 |
| `process_start`, `process_status`, `process_output`, `process_stop` | execute (approval) | `start_process`… | Task/process adapter | P1 / 6 |
| `skills_list`, `skill_load` | control | `list_skills`, `load_skill` | Rust | P1 / 7 |
| `memory_remember`, `memory_search`, `memory_get`, `memory_forget` | control | `remember`… | Rust | P1 / 7 |
| `project_context`, `context_build` | read | `project_context` | VS Code API + Rust | P1 / 7 |
| `agent_spawn`, `agent_list`, `agent_get`, `agent_send`, `agent_wait`, `agent_cancel` | control | `agent_*` | task engine | P0 / 8 |

Resources (P1/7): `skill://…`, workspace instructions; prompts (P2/7): saved prompts. Until a tool is implemented it is
**not listed**; there are no stub tools that report success.

## MCP client targets and projections

| Client | Ingress | Expected era | Status |
| --- | --- | --- | --- |
| ChatGPT / OpenAI connectors | OpenAI Secure Tunnel | legacy handshake today; modern when the control plane advertises `stateless` channels | [unverified until Phase 4] |
| Codex | local Streamable HTTP / tunnel | dual-era | [unverified until Phase 3] |
| Claude (Desktop/Code/connectors) | local / Cloudflare | legacy `2025-*` | [unverified until Phase 3/5] |
| VS Code Copilot / Cursor | `lm.registerMcpServerDefinitionProvider` (optional) | per client | [unverified until Phase 10] |
| MCP Inspector / conformance | local | modern + legacy | Phase 3 |

Projection rules: one registry; per-era adapters differ only in lifecycle (`server/discover` vs `initialize`), Tasks
exposure (only with per-request `io.modelcontextprotocol/tasks`), and legacy `agent_*` compatibility tools.
