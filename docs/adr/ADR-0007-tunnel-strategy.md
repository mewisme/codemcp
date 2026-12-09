# ADR-0007 — Tunnel strategy

Status: accepted (OpenAI). The Cloudflare decision (managed `cloudflared`) is superseded by ADR-0040 (embedded connector).

**Decision.** OpenAI: native Rust client of the published wire protocol (wire version `2026-08-25`, source commit
recorded in fixtures), in-process dispatch into the single gateway dispatcher; advertise only implemented
capabilities; never replay tool execution after an ambiguous response. Cloudflare: **managed `cloudflared`** (checksum
verified, extension-managed lifecycle) for Named and Quick; native Rust stays `native-experimental` pending a
parity spike. Named requires origin Access-JWT verification; Quick is dev-only, explicit opt-in, no mutating or
execute tools by default, and documented as lacking SSE. The OpenAI tunnel's optional managed-cloudflared companion
is unrelated to the user's Cloudflare integration.

**Alternatives.** Shipping the Go/Node `tunnel-client` (extra runtime, forbidden); native Cloudflare now (unofficial,
young crates).
