# Skills, context and memory

**Language:** English · [Tiếng Việt](../vi/guides/memory-and-skills.md).

Everything here runs on the **workspace host** (where the project lives), is exposed to MCP clients through the same
tool catalogue and policy as other tools, and writes nothing into the repository.

## Skills

Format: standard Agent Skills (`SKILL.md` with YAML frontmatter, `name` = directory name, lowercase letters/digits/hyphens,
max 64; `description` required, max 1024; optional `argument-hint`, `user-invocable`, `disable-model-invocation`, `context`).
Locations follow VS Code's conventions:

| Scope | Directories (searched in this order) |
| --- | --- |
| Project (each workspace root) | `.cm/skills`, `.github/skills`, `.claude/skills`, `.agents/skills` |
| Personal (home of the workspace host) | `~/.copilot/skills`, `~/.claude/skills`, `~/.agents/skills`, `~/.cm/skills` |

**Precedence:** within one workspace root the first match wins, and a project skill comes before a personal one. Different roots never
hide each other's skills: each is listed with its root, and `skill_read` needs `root` or `rootId` when several roots have the name.
A personal skill stays listed while some root has no project skill of its name. The order of the directories is this product's
choice. With `codemcp.capabilities.enabled` off, `.cm/skills` and `~/.cm/skills` are not read. `skill_list` and **CodeMCP: List Skills** show what each skill `shadows`, and why invalid skills were not loaded.

Progressive disclosure: `skill_list` returns names and descriptions only; `skill_read` returns one body plus the list of
resource files (`/skill-name` is accepted), or one text resource. Nothing is executed or installed. The frontmatter reader
is deliberately strict (top-level `key: value` only; anchors, aliases, tags, nesting, duplicate keys are rejected), skill
directories and resources must stay inside their skill directory after resolving links, and files are size-bounded.
An installer/updater is **not** implemented (no skill is downloaded or overwritten).

## Context

`project_context` (and **CodeMCP: Show Context Preview**) assemble attributed sections from precise editor sources:

| Source | Budget | Freshness |
| --- | --- | --- |
| project instructions (`AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`) | 16 KiB | cached; unsaved editor versions win |
| memory: `instruction` and `preference` entries, the ones you verified as rules | 8 KiB | never cached |
| skills (names and descriptions) | 4 KiB | cached |
| editor: active file, selection, open and unsaved documents | 8 KiB | never cached |
| diagnostics (errors and warnings from language servers) | 4 KiB | never cached |
| Git status | 4 KiB | cached |
| workspace tree (two levels) | 8 KiB | cached |

The overall default is 32 KiB (`maxBytes`, 2 KiB to 200 KiB). A source is cut to the room that is left and dropped, and reported,
only when almost nothing is left. Each result lists `bytes`, `budget`, `cached`, `ms` and `origin`. Sections are secret-masked.
Cached sources are invalidated by file system watcher events, document edits and folder changes, and cleared on every
workspace switch or generation change. There is **no background indexer**: nothing runs for an idle or inactive workspace, and
code search stays on demand (`search_text`). Context is returned to the caller that asked, never uploaded anywhere.

## Memory

Storage: one SQLite database per workspace identity under the workspace extension's private global storage
(`<globalStorage>/memory/<identity>.sqlite`, WAL). A database is bound to its identity: opening it for another identity fails;
data crosses workspaces only through the explicit **adopt** or **import** actions. Schema version 1 (`PRAGMA user_version`),
migrated idempotently; a database written by a newer version is reported and left untouched.

```text
memories(rowid, id, scope session|workspace|user, session, kind fact|observation|preference|instruction, text, tags,
         source user|assistant|tool|import, principal, confidence 0..1, verified, created_at, updated_at)
memories_fts  -- FTS5 over text and tags (porter + unicode61), kept in sync by triggers
meta(workspace_identity, …)
```

Scope `user` marks entries about you; they too stay in this workspace's memory.

Rules: provenance on every entry; entries written by MCP callers are `assistant` claims — unverified, confidence capped at 0.7;
only the user (editor UI) can verify, and a non-user change of verified text clears the verification; the actor is chosen by the
host, never by the caller's arguments. Texts are limited to 8192 characters and credentials (API keys, tokens, private keys,
JWTs, `password=…`) are refused. At most 5000 durable entries (never dropped silently: the store reports *full*) and 500 session
entries (oldest evicted). Search is ranked by bm25 with recency tie-break and the query is turned into quoted words, so FTS
syntax has no meaning.

Benchmark (debug build, 20 000 entries, one rare term): FTS5 0.5 ms vs 15.7 ms for a full scan.

User control: **CodeMCP: Manage Memory…** lists, adds, edits (an edit by the user makes it a verified fact), verifies, deletes,
exports and imports. It loads the newest 100 entries of each store; **Show older memories** at the end of the list loads the next ones. Export/import are explicit file actions; imports are re-validated (secrets skipped), marked unverified imports
and additive; **adopt** copies durable entries from another database file to carry memory over when a project moves.
Adopted entries are unverified imports too, also those you had verified: verify again what should stay a rule. An import or
adoption that does not fit into the store (5000 entries) adds nothing.

## Not supported / limits

* No vector embeddings (no provider or privacy policy to gate them); lexical search only.
* No skill installer. Skills on virtual (non-`file`) roots are not discovered.
* Personal skills come from the workspace host's home, not the UI machine's, when remote.
* Session memory is per session id supplied by the caller; there is no automatic session boundary.
