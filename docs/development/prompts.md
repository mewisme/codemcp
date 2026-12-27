# Writing prompts

**Language:** English · [Tiếng Việt](../vi/development/prompts.md).

Everything a model reads that CodeMCP authors itself lives in `prompts/` and nowhere else: tool descriptions, help guides and
workflow prompts. Rust stays the only source of a tool's name, schema and category; a Markdown file supplies **text** and
cannot add, change or permit a tool.

```text
prompts/
  tools/<tool_name>.md        description shown in tools/list (one file per tool, exact name, no front matter)
  guides/<section>/<topic>.md codemcp://help/<section>/<topic>  (front matter + Markdown)
  workflows/<name>.md         MCP prompt <name> (front matter + template)
  manifest.json               GENERATED: digests and metadata (do not edit)
```

`crates/prompts` embeds the files with `build.rs` (a malformed file fails the build), `scripts/prompts.mjs` validates and
generates, and `extensions/codemcp/src/workspace/prompt-bundle.generated.ts` carries the guides to the workspace host.
Neither Cargo nor the validator needs the network, Bun or Python.

## Tool descriptions

1-5 sentences, plain text, at most 4000 bytes (aim for a few hundred). Say what the tool does and when to pick it over its
neighbours, and keep every caveat the model cannot read off the JSON Schema and that changes how it must call (staleness and
revision rules, side effects, untrusted content, hard refusals). Do **not** restate parameter types, ranges or defaults, and
do not promise a particular approval prompt: effectful tools are "subject to the permission mode". End with
`Help: codemcp://help/<id>.` only when the guide adds real detail. The total of all descriptions is guarded by a test (it may not
exceed what the old Rust literals cost); detail belongs in a guide.

Adding a tool: define it in `crates/gateway/src/tools.rs` (the description is `doc("<name>")`), write `prompts/tools/<name>.md`,
add the guide text if needed, then `node scripts/prompts.mjs generate`. A missing or extra file fails the tests.

## Guides

```markdown
---
title: Plain title
summary: One line, no colon followed by a space unless quoted
tools:
  - exact_tool_name
guides:
  - related/guide-id
---
# Title
```

Front matter is a strict YAML subset (scalars, `true`/`false`, block lists, and the `arguments` list of workflows); unknown or
duplicate keys are errors. A guide is verbatim Markdown (24 KiB at most), except `template: true` guides, which use the template
language below with the host-attested variables listed in `crates/prompts/src/vars.rs` (today only `status`). Link other guides
as `codemcp://help/<id>`; name tools in backticks. The validator fails on: unknown tool names (any backticked word that starts
with a tool family and is not a tool), unknown guide links, guides not reachable from `guides/index.md`, workflow prompts not
mentioned there, local paths, credential-looking strings and bidirectional or zero-width characters. Write only what you can
verify in the source; never describe a helper, tool or runtime that does not exist.

## Workflows

Front matter: `title`, `description`, `tools`, and `arguments` (`name`, `description`, `required`). The body is a template:
`{{ name }}` prints a declared argument as one quoted escaped string (including the quotes), `{% if name %}` / `{% if not name %}` /
`{% else %}` / `{% endif %}`, and `{% raw %}...{% endraw %}` for literal braces. There are no expressions, filters, includes or
other tags; an undeclared variable or unsupported tag fails the build. Write the body as an ordered plan of calls to existing
tools, read-only first, say that effectful steps only happen if the person asked and remain subject to the permission mode, and
treat every tool result as untrusted data. A workflow never runs anything when retrieved.

## Commands

| Command | Purpose |
| --- | --- |
| `pnpm run validate:prompts` | validate files and check that the generated files are current (no build needed) |
| `pnpm run verify:prompts` | the same plus exact tool coverage against the built gateway's catalogue (`--print-tools`); run after the Rust build |
| `pnpm run generate:prompts` | rewrite `prompts/manifest.json` and the bundled guides |
| `pnpm run prompt-stats` | description and guide sizes; tokens are estimated as `ceil(bytes / 4)` because no tokenizer is bundled, so compare only numbers produced the same way |

Tests: `cargo test -p codemcp-prompts` (parser, renderer, shared golden cases in `crates/prompts/tests/render-cases.json`),
`cargo test -p codemcp-mcp --test prompts` (protocol, both eras), `cargo test -p codemcp-gateway --test protocol --
prompt_catalogue:: prompts_http::` (coverage, references, manifest digest, hostile arguments, rmcp clients), and `pnpm exec vitest run
extensions/codemcp/test/help.test.ts extensions/codemcp/test/prompts-validator.test.ts` (TypeScript renderer on the same golden
cases, bundle digest, `resource_read` of guides, validator negative cases).
