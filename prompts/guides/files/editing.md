---
title: Editing files
summary: Choosing between edit_lines, edit_file, write_file, lsp_rename, ast_rewrite and edit_apply; revisions, anchors, proposals, unsaved buffers, multi-root, deletion and renames
tools:
  - read_file
  - edit_lines
  - edit_file
  - write_file
  - lsp_rename
  - ast_rewrite
  - edit_apply
  - delete_path
  - rename_path
guides:
  - code/navigation
  - ast/search
---
# Editing files

All edits go through the editor: they are undoable, visible to the user, and work on the editor's text (including unsaved changes), not on stale disk content. Every effectful tool here is subject to the current permission mode; do not assume an edit will be approved or auto-applied.

## Choosing a tool

| Need | Tool |
| --- | --- |
| Change a few lines in a file you have just read | `edit_lines` (anchors) or `edit_file` (exact text) |
| Same small change in one place, text easy to quote uniquely | `edit_file` |
| Rename an identifier across files | `lsp_rename` then `edit_apply` |
| Mechanical change of a code shape across files | `ast_rewrite` then `edit_apply` |
| Create a file, or replace one wholesale | `write_file` (`overwrite: true` to replace) |
| Remove a file or directory | `delete_path` |
| Move or rename a file or directory | `rename_path` |

`lsp_rename` and `ast_rewrite` only create a proposal; nothing changes until `edit_apply`.

## Read first: revision, version, anchors

`read_file` returns `revision` (sha256 of the text without a byte order mark; the same whether the file is open or not), `version` (editor document version, null when the file is not open), `lineCount` and `dirty`. `lossy: true` means the file is not UTF-8: characters were replaced in what you see, and every edit of it is refused. Use the first two as guards:

- `expectedRevision` (`edit_file`, `edit_lines`): refuse with `Conflict` if the text differs anywhere from what you read.
- `expectedVersion` (`edit_file`, `edit_lines`, `write_file`): refuse if the open document's version differs. If the file is not open it has no version; `edit_file` then fails with `Conflict`, so omit `expectedVersion` and use `expectedRevision`.

`read_file` with `anchors: true` and a line range returns each line as `LINE#HASH|text`. Pass the `LINE#HASH` strings (4 hex digits, e.g. `12#a3f9`) to `edit_lines`:

- `replace` with `start` and optional `end` anchors and `lines`; empty `lines` deletes the range.
- `insertBefore` / `insertAfter` with `at` and `lines`.
- `lines` carry no line terminators; line endings and a missing final newline are preserved.

Every anchor is verified first. If the text of an anchored line changed, nothing is applied and the response contains fresh anchors around the stale lines; retry from those. An anchor proves the text of its line, not its place: where the same text stands on several lines (a brace, a blank line, a repeated statement), pass `expectedRevision` too, or the edit can land on another copy after lines moved. Anchored edits and anchored reads need the native module (`UnsupportedCapability` otherwise; `workspace_info` shows its state).

## edit_file

Each edit has `oldText`, `newText` and optional `replaceAll`. All `oldText` values are matched against the original text. `oldText` must occur exactly once unless `replaceAll` is true: not found or ambiguous is `Conflict`; empty `oldText` and overlapping edits are `InvalidRequest`. Any failure applies nothing. Include enough surrounding context to be unique.

## Size of one edit call

The owner reads the whole change before it is applied, so one `edit_file` or `edit_lines` call takes at most 10 edits, and each `oldText`, `newText` and inserted line at most 400 characters. A larger call is `InvalidRequest` in every permission mode. Split a larger change into several calls, or replace the whole file with `write_file`.

## Saved or unsaved

Without `save: true`, the change stays in the open editor buffer (`dirty: true`, "unsaved"). With `save: true` the result states whether the save worked; `saveFailed` means the text was applied in the editor but not written. `verified: false` means the editor's text differs from the intended result: read the file again. `revisionAfter` is the revision of the text as it is now; `changedOnSave: true` means saving changed more than your edit (format on save): read the file before the next edit. New text takes the line endings of the file. Do not assume a saved file when `saved` is not true.

## Proposals (lsp_rename, ast_rewrite, edit_apply)

1. Create the proposal: `lsp_rename` (path, line, column, `newName`) or `ast_rewrite` (pattern, replacement, optional path/glob/language; see `codemcp://help/ast/search`).
2. Review the returned unified diffs. Each file's diff is capped at 20,000 characters in the reply, and a proposal with many long diffs leaves some out (`diffTruncated`, empty `diff`); the full diffs are readable at the resource `codemcp://proposals/<proposalId>`.
3. `edit_apply` with the `proposalId` applies every file as one all-or-nothing change. Add `save: true` to save.

Rules: a proposal expires after 10 minutes, at most 50 are kept, and it is only visible to the caller and workspace activation that created it (otherwise `InvalidRequest`: "no such edit proposal"). If any file changed since the preview, `edit_apply` fails with `Conflict` ("the proposal is stale") and discards it: create a new one. Results report `status` (`applied_unsaved`, `applied_saved`, `applied_partially_saved`, `applied_not_saved`, `applied_unverified`) and per-file `verified`/`saved`.

`lsp_rename` refuses renames that would also rename or create files, or that touch too many files, and fails with `InvalidRequest` when the server offers no rename at the position (is the cursor on the identifier? is a language server running for this language?). Use `find_references` to confirm scope.

## write_file

Creates missing parent directories. An existing file is `Conflict` unless `overwrite: true`. Overwriting replaces the whole content; read the file and keep what must stay. A file with unsaved changes in the editor is `Conflict` unless you pass its `expectedVersion` (`version` from `read_file`): those changes exist nowhere else.

## delete_path and rename_path

- `delete_path`: a single file goes to the trash when the host supports it; a directory is deleted permanently and requires `recursive: true`. Failure is `Conflict`.
- `rename_path`: `from` and `to` are in the same root; an existing destination is `Conflict`, except when only the letter case of the name changes; moving a path into itself is `InvalidRequest`. References and imports are not rewritten by the tool: search for them (`search_text`) and fix them. `dirty: true` means the file, or one in the directory, still has unsaved changes in the editor.
- Neither moves or deletes `.ssh`, `.gnupg`, `.aws` or `.git`, and `rename_path` takes nothing out of `.git` (`InvalidRequest`): their names protect the credentials in them.

## Paths, roots, protected files

Paths are relative to a workspace root, forward slashes, no `..`, no absolute paths, no URIs. In multi-root workspaces pass `rootId` (from `workspace_info`). Reads without it use root 0; writes and commands are refused without it (or `root` plus `rootTopology`). `WorkspaceChanged` means the folders changed: call `workspace_info` again. Symlinks that leave the root are rejected. Credential files (`.env*`, `.npmrc`, private keys, `*.pem`/`*.key`, `.ssh/`, `.git/config`, and similar) are never returned or edited through these tools; a proposal that would touch one, or a file outside the roots, is refused.

## Worked example

1. `read_file { "path": "src/app.ts", "startLine": 10, "endLine": 30, "anchors": true }` returns `12#a3f9|const a = 1;` ...
2. `edit_lines { "path": "src/app.ts", "edits": [{ "op": "replace", "start": "12#a3f9", "lines": ["const a = 2;"] }] }`
3. `get_diagnostics { "path": "src/app.ts" }` to check the effect.

## Troubleshooting

- `Conflict` "changed since revision": read again, redo the edit.
- `Conflict` "oldText matches N places": add context or set `replaceAll`.
- `Conflict` "unsaved changes in the editor": read the file and repeat `write_file` with its `version` as `expectedVersion`.
- `Conflict` "changed on disk and the editor still holds the old text": a command changed the file and the editor has not loaded it yet. Nothing was edited; try again. If it stays, the user must close or revert the file in the editor.
- `InvalidRequest` "file looks binary": only text files are edited.
- `InvalidRequest` "file is not UTF-8 text": convert it to UTF-8, or have the user open it in the editor in its real encoding.
- `UnsupportedCapability` "native module": anchored edits and `ast_*` need it; use `edit_file`.
