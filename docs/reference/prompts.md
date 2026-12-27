# Prompts and help

**Language:** English · [Tiếng Việt](../vi/reference/prompts.md).

Tool descriptions in `tools/list` are short on purpose: they say what a tool does, what it can change and the limits that
change how it must be called. Everything longer is **help**, read on demand, and a few **workflow prompts** let the person
start a task with a ready-made request. None of this is a system prompt: CodeMCP is an MCP server and does not own the
client's model context, so it never injects instructions. A client can ignore all of it and the tools keep working.

All text comes from the `prompts/` directory of the repository, is embedded in the gateway and the extension at build time
and needs no network, Bun or Python. How to write it: [Writing prompts](../development/prompts.md).

## Help guides (`codemcp://help/<id>`)

Plain Markdown guides, one per area. Start at `codemcp://help/index`.

| Read it with | Behaviour |
| --- | --- |
| MCP `resources/list`, `resources/read` | Every guide is a registered resource (`text/markdown`), and `codemcp://help/{+topic}` is the template behind them; there is no wildcard beyond registered references, so an unknown or malformed URI is refused (`-32602`, `-32002` in the legacy era). Needs a credential with the `read` scope. |
| The `resource_read` tool (`uri`, `offset`, `maxBytes`) | The same guides as paged UTF-8 text with `checksum` and `nextOffset`, like every other `codemcp://` reference ([Resources](resources.md)). `resource_list` lists them. |

A verbatim guide is embedded in the gateway and needs no active workspace. `codemcp://help/status` is the one dynamic page:
it is rendered by the active workspace host at read time from facts that host attests about itself (workspace trust, remote
or local, native module and its features, whether long output can be stored, the state of the Python and Bun runtimes of
`execute`). It lists problems and the reason; it never lists permissions, because what a credential may call is decided by the
gateway and shown by `tools/list`, and reading it installs or downloads nothing. Without an active workspace the status page
fails like any workspace tool (`NotActive`).

Guides and descriptions are English by design (like tool results); they are not translated.

| Guide | Covers |
| --- | --- |
| `index` | the map of the guides below |
| `status` | what this host can do right now |
| `context/overview`, `context/skills`, `context/resources` | `project_context`, skills, `codemcp://` references |
| `operations/lifecycle` | long-running operations, ids, cancellation, error meanings |
| `code/navigation`, `ast/search`, `files/editing` | search, symbols, structural patterns, choosing an edit tool |
| `git/draft`, `git/selective-commit`, `git/conflicts`, `review/overview`, `experiments/overview` | change provenance, commit plans, conflicts, reviews, experiments |
| `plans/workflow` | work plans, plan mode, the ledger, review in the Control Center, implementing an approved revision |
| `processes/commands`, `processes/tests`, `debug/overview` | commands, tests, debugging |
| `execute/overview`, `execute/python`, `execute/bun`, `execute/tools`, `execute/jobs` | the code kernels and their helpers |
| `subagent/overview`, `subagent/model` | subagents: starting and following runs, choosing a model |
| `browser/safety`, `memory/provenance` | browser sessions, workspace memory |

## Workflow prompts (`prompts/list`, `prompts/get`)

MCP prompts are **user-selected** templates: many clients show them as slash commands. Selecting one hands a text message to
the model; it **runs nothing**, reads nothing from the workspace, starts no subagent and grants no permission. The text asks the
model to use the existing tools, with the same approvals as any other call.

| Prompt | Arguments | Asks the model to |
| --- | --- | --- |
| `analyze_workspace` | `question` | orient with `project_context` and targeted reads |
| `audit_security` | `focus` | review for common vulnerability classes, read-only, report with file and line |
| `coordinate_review` | `scope` | plan independent read-only subagent reviews and verify their findings |
| `debug_issue` | `problem` (required), `entry` | reproduce under the debugger and report the cause |
| `investigate_failure` | `failure` (required), `area` | reproduce a failing command or test and find the cause |
| `investigate_symbol` | `symbol` (required), `area` | find the definition, uses and dependents of a symbol |
| `plan` | `task` (required) | plan a task with a ledger, submit it for a person's approval and stop (see `codemcp://help/plans/workflow`) |
| `review_changes` | `focus` | review the uncommitted changes with static checks |
| `run_analysis` | `question` (required), `data` | plan an analysis in small `execute` cells |
| `selective_commit` | `message`, `scope` | plan commits from the changes made, commit only if the person asks |

Rules, all enforced by the dispatcher (`crates/mcp`) and tested in both protocol eras:

- **Arguments are strings and untrusted data.** Names must be declared, required ones present, each value at most 4 KiB and all
  together 16 KiB; anything else is `-32602`. A value is printed into the template as one quoted, escaped string (quotes,
  backslashes, control and bidirectional characters, ANSI escapes, `<`, `>`, backticks and braces are escaped), so it can
  neither add lines nor be read as template syntax.
- **Capability.** `prompts: {"listChanged": false}` is advertised in `initialize` and `server/discover` only because the list is
  fixed for the release. There are no cursors (a supplied `cursor` is `-32602`). A credential without the `read` scope sees an
  empty list and gets `-32603 Forbidden` from `prompts/get`.
- **Modern era (`2026-07-28`).** Results carry `resultType: "complete"`, `ttlMs` and `cacheScope: "private"`; `prompts/get`
  mirrors `Mcp-Name` and every request mirrors `Mcp-Method`. `tools/list`, `resources/list`, `resources/templates/list` and
  `resources/read` carry the same caching hints. **Legacy eras** (`2024-11-05` ... `2025-11-25`) use the `initialize` session and
  carry none of these fields.
- **Not an authorization boundary.** A prompt that says a call is safe changes nothing: every tool call still goes through the
  gateway's permission mode, approvals and scopes.

## What is not provided

No system prompt injection; no automatic selection of a prompt by a client; no prompt per tool; no user-editable built-in
prompts; no remote or workspace-supplied templates (a workspace's `AGENTS.md` and skills stay lower-trust data); no
help for runtimes or tools that do not exist (`execute` guides describe the Python and Bun kernels that ship; they never promise
helpers that are absent).
