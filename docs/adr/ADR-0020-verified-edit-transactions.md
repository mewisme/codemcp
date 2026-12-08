# ADR-0020: Edits are transactions over source snapshots

Status: accepted

## Context
Edits match exact text (`textedit.ts`); they cannot detect that the buffer changed between read and apply, and multi-file edits have no rollback evidence.

## Decision
- A `SourceSnapshot` is path + revision + line hashes. Hashline anchors are `line:hash`; the Rust module validates anchors, CRLF and Unicode and returns fresh anchors on mismatch.
- An `EditProposal` lists per-file edits with expected revisions. Apply re-reads each target immediately before the editor `WorkspaceEdit` and refuses on any mismatch or unsaved conflicting change.
- Rename, code actions and AST rewrites produce proposals; none writes directly.
- Result states: applied, failed (nothing changed) or uncertain (partial; journaled, never retried blindly).

## Consequences
New tools (`edit_apply`, `lsp_rename`); `edit_file` keeps working and gains an optional expected revision.
