---
title: Structural search and rewrite
summary: ast_search and ast_rewrite pattern syntax, built-in versus installable grammars, missingGrammars, parse errors, previewing a rewrite and downloading grammars
tools:
  - ast_search
  - ast_rewrite
  - ast_grammars
  - ast_grammar_install
  - edit_apply
  - document_symbols
guides:
  - code/navigation
  - files/editing
---
# Structural search and rewrite

`ast_search` finds code by shape. `ast_rewrite` replaces the same shapes and returns a preview. Both parse files with tree-sitter grammars through the native module; without it they fail with `UnsupportedCapability`.

## Pattern syntax

A pattern is ordinary code of the target language that must parse to a single syntax node.

- `$NAME` matches exactly one node (an expression, identifier, argument...). Names use uppercase letters, digits and underscores, e.g. `$A`, `$FN`.
- `$$$NAME` matches a list of nodes (arguments, statements...), e.g. `foo($$$ARGS)`.
- The same name used twice must match the same code.
- Comments and the contents of strings never match; text is matched as syntax, not characters.
- A pattern that is not valid code of the language fails with `InvalidRequest` "the pattern is not valid <language> code". When searching a glob that spans several languages, the languages where the pattern is invalid are listed in `patternInvalidFor` and the rest are searched. With an explicit `path` or `language` the error is raised.

Examples: `console.log($A)`; `$OBJ.map($$$ARGS)`; `if ($COND) { return $X; }`; Python `print($$$ARGS)`; Rust `$X.unwrap()`.

## Choosing files and language

- `path`: one file. `glob`: many files (default `**/*`, at most 2000 files considered; `filesTruncated: true` when the glob holds more, so narrow it). Neither: the whole root. Globs must be relative, with no `..` or backslashes.
- The language comes from each file's extension. `language` (a name or alias from `ast_grammars`) restricts the search to files of that language. An unknown name is `InvalidRequest`.
- Files over 1 MiB, binary files and credential files are skipped; unsaved editor buffers are searched instead of disk content.

## Grammars

57 languages are supported. 18 are linked into CodeMCP and always available: Bash, C, C++, CSS, Diff, Go, HTML, Java, JavaScript, JSON, Markdown, Python, Regex, Rust, Toml, Tsx, TypeScript, YAML. The other 39 need their WebAssembly grammar.

`ast_grammars` lists every language with its state: `linked`, `installed`, `notInstalled` or `invalid` (installed file fails its pinned checksum). It downloads nothing.

When a grammar is missing:

- `ast_search` over a glob does not fail: the language appears in `missingGrammars` and its files are not searched. Do not read an empty result as "no matches" while `missingGrammars` is non-empty.
- With an explicit `path`, the call fails with `UnsupportedCapability` ("... install it with ast_grammar_install").
- `ast_rewrite` skips such files in a glob run and fails for an explicit `path`.
- `document_symbols` reports `source: "unavailable"` and `missingGrammar`.

`ast_grammar_install { "language": "<name>" }` downloads one grammar from the pinned stencil-hq/wasm-grammars release, verifies its size and SHA-256 against the pinned manifest and installs it atomically into CodeMCP's private storage on the host that parses. Only the module is requested; no project data is sent. It is a network-category tool, subject to the permission mode, and refused with `UnsupportedCapability` when the setting `codemcp.ast.downloadGrammars` is off (it is on by default). Concurrent installs of one language share a single download. Installing a built-in language is `InvalidRequest`; an already installed one returns `alreadyInstalled: true`. Install a grammar only when the task needs that language; ask the person if unsure.

## Results of ast_search

`matches` (each with `path`, `language`, `kind`, line/column span, clipped `text` and `captures` by metavariable name), `count`, `scannedFiles`, `skippedFiles`, `patternInvalidFor`, `missingGrammars`, `truncated` (the `maxResults` limit, default 100, was hit), `filesTruncated` (more files match the glob than were searched: an empty result proves nothing). `filesWithParseErrors` counts files that contain syntax errors: the parser recovers, but matches there may be missing or odd.

## ast_rewrite: preview, then apply

`ast_rewrite { pattern, replacement, path|glob, language }` changes nothing. It returns a proposal: `proposalId`, per-file unified diffs and counts, `skippedNestedMatches` (matches inside another match are left out; run the rewrite again to reach them), `filesWithParseErrors`, `skippedFiles` (unreadable, over 1 MiB, not UTF-8 or not parsable) and `missingGrammars`. `truncated: true` means more matches remain than `maxResults`, `filesTruncated: true` that the glob holds more files than were searched: either way the proposal is not the whole change. Then `edit_apply { proposalId }` applies it as one all-or-nothing change (see `codemcp://help/files/editing`: 10-minute expiry, staleness, saving).

- The replacement is a template that may use the pattern's metavariables (`$A`, `$$$ARGS`). Use each in the form the pattern has: `$$$ARGS` stays `$$$ARGS`. The other form, or a metavariable the pattern does not define, is an error.
- A rewrite that would leave a file with syntax errors it did not have is refused (`InvalidRequest`); fix the template.
- A pattern that matches nothing is `InvalidRequest` "the pattern matches nothing".
- Default `maxResults` is 200 edits across files. When `truncated`, apply the proposal and run the rewrite again.
- Credential files are never rewritten.

Example: replace `console.log($A)` with `logger.debug($A)` in `src/**/*.ts`:

1. `ast_search { "pattern": "console.log($A)", "glob": "src/**/*.ts" }` to see what matches.
2. `ast_rewrite { "pattern": "console.log($A)", "replacement": "logger.debug($A)", "glob": "src/**/*.ts" }`.
3. Review the diffs, then `edit_apply { "proposalId": "<id>" }` if the person asked for the change.

## Choosing against other tools

Use `search_text` for strings, comments and non-code files; `ast_search` when the shape matters; the language-server tools when you need semantic resolution (`codemcp://help/code/navigation`).
