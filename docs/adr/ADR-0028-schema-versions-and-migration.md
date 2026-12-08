# ADR-0028: Schemas are versioned; mismatches are rejected; stores migrate with backup

Status: accepted

## Context
Components ship together but a local UI, remote workspace and gateway can briefly differ.

## Decision
- Protocol and tool API versions are advertised in the handshake; unknown required fields reject the request.
- SQLite stores migrate forward in a transaction after copying the file to a timestamped backup; downgrade is unsupported and documented.

## Consequences
Release notes list the migration and the lack of downgrade.
