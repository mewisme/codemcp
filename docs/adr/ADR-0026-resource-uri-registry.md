# ADR-0026: Resources use a typed scheme registry; a URI is a reference, not a capability

Status: accepted

## Context
Only a small fixed resource set exists.

## Decision
- Schemes: `codemcp://workspace`, `agents`, `processes`, `git`, `skills`, `memory`, `artifacts`.
- Each read re-checks principal, workspace generation, owner and expiry; results are paged with checksum.
- No write or kill through URIs; those stay explicit tools. Tools remain usable by clients without resource support.

## Consequences
Registry in Rust; resolvers delegate to existing stores.
