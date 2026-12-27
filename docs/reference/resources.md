# Resources

**Language:** English · [Tiếng Việt](../vi/reference/resources.md).

CodeMCP exposes read-only data as `codemcp://` references. A reference **names** something; it never grants access. Reading one is
the same call, with the same checks, as the `resource_read` tool: Read scope, the active workspace and its activation, Workspace
Trust, and the owner of the object behind it. Nothing in this namespace starts, stops, sends or writes: those stay with the
tools (`process_cancel`, `agent_send`, `git_commit_apply`, ...), each with its own approval.

Two ways to read the same data:

| Way | Shape |
| --- | --- |
| `resource_read` tool (`uri`, `offset`, `maxBytes`, `expectedChecksum`) | Paged UTF-8 text with `mimeType`, `totalBytes`, `checksum`, `complete`, `nextOffset`. Works in every MCP client. `resource_list` lists the shapes. |
| MCP `resources/list`, `resources/templates/list`, `resources/read` | Fixed references are listed; parameterized ones are templates. Some clients do not offer resources to the model, so keep using the tool when in doubt. Needs the `read` scope. |

## Families

| URI | Content | Media type |
| --- | --- | --- |
| `codemcp://` | index of what the host serves | `text/markdown` |
| `codemcp://workspace/info`, `/active`, `/roots` | workspace facts; context manifest; roots by index and name (no paths) | `application/json` |
| `codemcp://tools`, `codemcp://tools/<name>` | the tools your credential may call, with category, description and input schema; answered by the gateway from its own definitions, with no workspace | `application/json` |
| `codemcp://capabilities`, `codemcp://capabilities/<id>` | what the host can and cannot do now, with reasons | `application/json` |
| `codemcp://skills/<name>[/<path>]` | a skill and its files | `text/markdown`, by file extension |
| `codemcp://memory/<id>` | one memory of the caller | `application/json` |
| `codemcp://agents`, `/<agentId>`, `/<agentId>/result` | the caller's agents; reply text is marked untrusted | `application/json`, `text/plain` |
| `codemcp://processes`, `/<processId>`, `/<processId>/output` | the caller's background processes and their retained output | `application/json`, `text/plain` |
| `codemcp://proposals/<id>`, `codemcp://git/plans/<id>` | edit proposals (diffs) and commit plans | `text/plain`, `application/json` |
| `codemcp://plans`, `codemcp://plans/<planId>`, `/approved`, `/revisions/<n>`, `/comments`, `/ledger` | work plans of the active workspace: list, latest, approved or one immutable revision (exact Markdown bytes, no injected header), review comments, ledger. Plans belong to the workspace, not to one caller | `application/json`, `text/markdown` |
| `codemcp://git/roots/<rootId>/diff`, `/status`, `/commits/<sha>` | the same Git state for one named [root](../concepts/multi-root.md) | `text/x-diff`, `application/json` |
| `codemcp://git/diff`, `/status`, `/commits/<sha>`, `/drafts/<id>` | Git state of the first workspace root, a commit, a commit draft | `text/x-diff`, `application/json` |
| `codemcp://changes`, `codemcp://changes/<id>` | recorded changes with attribution (metadata only) | `application/json` |
| `codemcp://problems`, `codemcp://problems/<id>` | problems handed over from the editor, traced like `problem_trace` (messages are untrusted data) | `application/json` |
| `codemcp://execute/kernels`, `codemcp://execute/kernels/<kernelId>` | the caller's code kernels: state and counters only (listed only when the host runs code) | `application/json` |
| `codemcp://artifacts/<id>` | a long command output kept for the caller | `text/plain` |
| `codemcp://help/<id>` | built-in guides ([Prompts and help](prompts.md)) | `text/markdown` |

Ids of agents, processes, commit plans, drafts, changes and artifacts belong to the caller that created them (work plans belong to the workspace; an id of another workspace looks unknown). Another caller's id, an
unknown id and an expired id are refused identically, and no listing or completion offers ids.

## Grammar

At most 256 characters; segments are plain names (letters, digits, `.`, `_`, `:`, `-`; at most 128 characters). There is no
percent-decoding and no query or fragment: `%`, `?`, `#`, `\`, `@`, `..`, empty segments, upper-case families and control
characters are rejected. A URI is never fetched, never opened by the operating system and never picks a tool.

## Paging and revisions

- `offset` is a UTF-8 byte offset; a page never splits a character, and `offset` in the answer is where the page really starts.
- `checksum` covers the whole text. Pass it as `expectedChecksum` with later pages: if the content changed, the read fails with
  `Conflict` and returns **no page**, so pages of two versions are never mixed. Restart from offset 0.
- `sourceComplete: false` means the source is still producing output (a running process, a growing artifact). `droppedChars` is
  the number of characters a process discarded from the start of its bounded buffer.
- A text over 8 MiB fails with `PayloadTooLarge`; page it with `process_output` or `artifact_read`.
- Native `resources/read` returns up to 262144 bytes. A larger resource comes back as its first page with `_meta`
  `codemcp/partial: true`, `codemcp/nextOffset`, `codemcp/totalBytes` and `codemcp/checksum`; continue with `resource_read`.
- An unknown or unmatched reference answers `-32602` (`-32002` in the legacy MCP eras) with the same message every time.

## Completion and subscriptions

`completion/complete` is offered for `codemcp://help/{+topic}` only (the built-in guide ids, identical for every caller). Nothing
suggests ids of objects. Resource subscriptions and list-changed notifications are **not** implemented: the server advertises
`subscribe: false` and `listChanged: false`, and `resources/subscribe` and `subscriptions/listen` are refused. Re-read, or compare
`checksum`, to see a change.

## Delegated managed agents

One table in the gateway (`crates/gateway/src/resources.rs` `need`, next to `FAMILIES`) maps every family to what reading it
requires, and the same check runs for the `resource_read` tool and the native `resources/read` (including the embedded help
guides). A managed child may read a family only when it could call the family's backing tool itself, so a resource is never a
wider alias of a tool: `codemcp://agents`, `agents/<id>`, `agents/<id>/result`, `git/drafts/<id>` and `git/plans/<id>` are refused to a child
because `agent_list`, `agent_get`, `git_draft` and `git_commit_plan` are. The work plan families read through `plan_list` and `plan_read`, which a child may call within its Read scope. A reference that
matches no family is refused (fail closed). The lists (`resource_list`, `resources/list`, `resources/templates/list`) and the
only completion (`help` guide ids) contain fixed shapes and guide ids, never object ids, so they reveal nothing private.

## Not available

Embedded-shell command tables, downloaded-runtime assets, operations, settings and external providers have no
`codemcp://` resource; use their tools. Multi-root workspaces: Git references use the first root, other roots use the `git_*` tools
with `root`.
