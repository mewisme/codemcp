# ADR-0011 — Telemetry and logging

Status: accepted.

**Decision.** No network telemetry. Structured local audit/logs with redaction (no secrets, file contents,
absolute home paths in exported diagnostics); bounded retention; any export is a user action.
