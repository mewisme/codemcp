---
title: Navigating code
summary: Choosing between list_files, search_text, find_symbols, ast_search, the language-server tools and get_diagnostics; limits and result fields
tools:
  - list_files
  - search_text
  - find_symbols
  - ast_search
  - document_symbols
  - go_to_definition
  - find_references
  - find_implementations
  - hover
  - code_actions
  - get_diagnostics
  - problem_trace
  - read_file
  - workspace_info
guides:
  - ast/search
  - files/editing
---
# Navigating code

All of these are read-only and operate on the editor's view of the workspace: unsaved buffers are used where the tool says so. Paths are relative to a workspace root; in multi-root workspaces pass `root` (index from `workspace_info`, default 0). Positions are 1-based line and column.

## Which tool

| Question | Tool |
| --- | --- |
| What files exist? | `list_files` (glob) |
| Where does this string, key, comment or regex appear? | `search_text` |
| Where is a function/class/type named X declared? | `find_symbols` |
| Where is this code shape used (any call of `foo($$$ARGS)`, every `try` without catch...)? | `ast_search` |
| What is in this file? | `document_symbols`, or `read_file` with `outline: true` |
| Where is the thing under this position defined? | `go_to_definition` |
| Who uses it? | `find_references` |
| Which classes implement this interface/method? | `find_implementations` |
| What type/signature is this? | `hover` |
| Is the code broken? What can fix it? | `get_diagnostics`, then `code_actions` |
| The user pasted a problem id, or why is this line failing? | `problem_trace` |

## Text versus syntax versus language server

- `search_text` is exact and fast, works in every file type, but cannot tell code from comments or strings. Literal by default; matches one line at a time (a literal query with a line break is refused); `regex: true` uses a linear-time engine (needs the native module). Scans at most 5000 files of the glob, skips binary files, files over 1 MiB and credential files (counted in `skippedFiles`). Match text is clipped to 300 characters. `truncated: true` means the result limit was reached: narrow `glob` or the query. `filesTruncated: true` means the glob holds more files than were searched, so a missing match proves nothing: narrow `glob`.
- `ast_search` understands syntax and ignores comments and strings; see `codemcp://help/ast/search` for patterns and grammars. It scans up to 2000 files of the glob and reports `filesTruncated` like `search_text`.
- `code_actions` only lists fixes and refactorings; it applies nothing and returns no edits, so make the change with an edit tool.
- Language-server tools (`find_symbols`, `go_to_definition`, `find_references`, `find_implementations`, `hover`, `code_actions`, `get_diagnostics`) depend on the language servers installed in the editor for that language. They can be empty because nothing answered or indexing has not finished, so an empty result is weaker evidence than a `search_text` miss. Locations outside the workspace roots are dropped (`find_symbols`) or counted in `outsideWorkspace`.
- `find_symbols` has no `root` argument; it searches symbol names across the workspace.

## Typical flows

Understand a symbol: `find_symbols` (get a position) then `hover`, `go_to_definition`, `find_references`; read the definition with `read_file` using `startLine`/`endLine`.

Understand a file: `document_symbols` (outline with line ranges, `source` says which provider; `ast:<language>` means the bundled grammar answered), then read only the ranges you need.

Check an edit: `get_diagnostics { "path": "src/x.ts", "severity": "error" }`. It returns diagnostics the editor already holds (default minimum severity: warning); a file never analysed may show none, and it is not a build or test run.

Before renaming or removing a symbol: `find_references`, cross-check with `search_text` for dynamic uses (strings, config), then `lsp_rename` (see `codemcp://help/files/editing`).

## Limits worth remembering

- `list_files`: default 200 results, sorted, `truncated` flag; editor-excluded folders (`node_modules`, `.git`) not listed; glob must be relative without `..` or backslashes.
- `search_text`: default 100 matches. `ast_search`: default 100. `find_symbols`: default 50. References/definitions: default 200. `get_diagnostics`: default 200. `code_actions`: default 50. `hover`: at most 10 entries, 4000 characters each.
- `read_file` refuses binary files and credential files (`.env*`, keys, `.npmrc` ...), and truncates output (follow `nextStartLine` / `nextOffset`).

## Errors

- `InvalidRequest` "no workspace root at index N" / "no such workspace root": check `workspace_info`.
- `InvalidRequest` "file not found" / "path not found": check the path with `list_files`.
- `UnsupportedCapability` "native module": regex search and `ast_*` need it; use a literal query.
- `NotActive`: no workspace is active in the editor.
