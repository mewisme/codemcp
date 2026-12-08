# ADR-0019: Reads return a content revision, outline and bounded pages

Status: accepted

## Context
`read_file` returns bytes by offset only and carries no revision, so a later edit cannot prove which text the caller saw.

## Decision
- Reads return a SHA-256 revision of the exact text read (dirty editor text when open), line numbers, a symbol outline from the editor's document-symbol provider when available, and a cursor for the next page.
- Every call is bounded by an output budget; truncation is explicit.
- Outline absence is reported, never invented.

## Consequences
Adds optional result fields; existing arguments keep their meaning.
