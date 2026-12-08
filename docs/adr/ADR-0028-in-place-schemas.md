# ADR-0028: Schemas and identifiers change in place before the first release

Status: accepted

## Context
No version of the product has been published. Development-only stores and wire shapes are not compatibility contracts.

## Decision
- Protocol, tool API, extension and SQLite schema identifiers keep their current values; table and field definitions are edited directly.
- There are no migration chains, legacy adapters or fallback readers. A development store from an earlier snapshot is recreated.
- Real user data is never reset implicitly: a store that cannot be opened is reported, and the existing quarantine-and-reseed path for the coordinator remains the only automatic recovery.
- External contracts (MCP, VS Code API, tunnel protocols) keep their own standards-compliant versioning.

## Consequences
The first release ships one schema per store. A schema change after release will need its own decision.
