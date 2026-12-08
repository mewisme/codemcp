# ADR-0005 — Credential broker

Status: accepted (design); implemented Phase 4.

**Decision.** Secrets live in `ExtensionContext.secrets` on the **local UI host** (verified available). They reach the
gateway over the authenticated IPC session after start, never via argv, environment, URLs or logs. Credentials are
not shared across editors implicitly. Workspace host never receives tunnel credentials. Test/remove/rotate actions
are UI commands; status shows masked state only.

**Alternatives.** OS keychain direct (per-OS code, duplicates SecretStorage); config files (leak risk).
