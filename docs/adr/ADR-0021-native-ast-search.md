# ADR-0021: Structural search and rewrite run in the Rust native module

Status: accepted

## Context
No syntax-aware search exists. Regex search cannot tell code from comments or strings.

## Decision
- tree-sitter grammars compiled into the native module for a bounded language set; unsupported languages report `UnsupportedCapability`.
- Files are parsed from editor text passed in by the workspace extension, with size and time budgets.
- Rewrites return a proposal (ADR-0020), never write files.
- Parse errors are reported with the result rather than hidden.

## Consequences
Native addon grows; build and VSIX size are measured and recorded.
