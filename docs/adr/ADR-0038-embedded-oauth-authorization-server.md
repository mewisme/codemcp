# ADR-0038: A minimal embedded OAuth authorization server with owner consent in the editor

Status: accepted.

## Context
MCP clients (ChatGPT, Claude, Codex) discover OAuth through RFC 9728 and RFC 8414 and register by CIMD or DCR (see the
research ledger in `docs/audit/managed-oauth/PROGRESS.md`). CodeMCP is single-owner; adding an external identity
provider would defeat "enable, copy the URL, connect, approve once".

## Decision
- The Rust gateway embeds the authorization server (`crates/oauth`) and the resource-server check. Opaque random
  tokens (`cm_at_`, `cm_rt_`) with SHA-256 hashes at rest, not JWTs: one gateway is both issuer and verifier, so there
  is no key distribution and revocation is a row update checked on every request.
- Authorization code + PKCE **S256 only**, `resource` bound to the canonical MCP URL and checked at issue and on
  every request, `iss` returned (RFC 9207), public clients (`none`), rotated refresh tokens with family revocation on
  reuse, one-use codes that revoke their grant when replayed.
- Client identity: CIMD preferred (SSRF-safe fetch: HTTPS, resolved address allow-list, pinned connect, no redirects,
  64 KiB, 5 s); DCR kept only because Claude web registers through it, bounded (public clients only, 200 total, 10 per
  hour per source, short TTL when unused). A client name is never verified identity; the consent shows its confidence.
- Consent is a pending request shown through the authenticated editor IPC (owner window only). The browser holds only
  a random binding secret; approval needs a decision token that only the trusted UI path has. No endpoint, page or
  webview message can approve.
- Pending consents and codes are memory-only; grants, token hashes and revocations are durable in a private file.
  A restart between approval and exchange fails safely.

## Alternatives rejected
External IdP; JWT access tokens (revocation lag, key rotation); auto-approving in the browser; shipping DCR with
client secrets.
