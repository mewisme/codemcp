# ADR-0025: Skills, rules, context and memory carry revisions

Status: accepted

## Context
Skills and memory have no revision, so consumers cannot detect staleness or concurrent overwrite.

## Decision
- Skills and rules expose a content digest and revision; references to an older revision are reported outdated.
- Context offers `full`, `manifest` and `delta` bound to workspace generation.
- Memory updates take an expected revision (compare-and-swap) and record provenance kind; secrets are not auto-learned.
- No embedding or external index service.

## Consequences
The memory store schema changes in place (ADR-0028).
