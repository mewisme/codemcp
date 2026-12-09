# Risk register (Phase 0)

> Historical record (phase 0). It mentions other editors because early research compared them; CodeMCP supports Microsoft Visual Studio Code only (ADR-0034), and the evidence files recorded on other editors were removed from `spikes/ext/evidence/`.

Severity: P0 blocks the foundation milestone; P1 blocks a later milestone; P2 degrades.

| ID | Risk | Sev | Detection | Mitigation / status | Owner phase |
| --- | --- | --- | --- | --- | --- |
| R1 | Command-id collision across hosts hijacks the bridge | P0 | S1 `callerSawLocalImpostor` | unique versioned ids, bound-identity handshake, identity echo; document that a malicious co-hosted extension is **not** defended against (no isolation between extensions) — **mitigated, residual documented** | 1–2 |
| R2 | UI/workspace companion not co-installed or cross-host dependency fails | P0 | S1 | `extensionPack`, runtime wait-for-companion with clear diagnostic; marketplace install route unverified (local VSIX only) | 1 |
| R3 | Two active leases / two gateway owners | P0 | S5 | SQLite `BEGIN IMMEDIATE` CAS + OS lock; **proven** in prototype; production re-proof with 100+ cross-process races | 2 |
| R4 | Stale/misrouted request executes in another workspace | P0 | design | envelope with window/workspace/generation checked at admission **and** execution; blocked state instead of takeover | 2–3 |
| R5 | Remote SSH behaviour unproven | P1 | environment matrix | WSL proves mechanism; SSH marked environment-blocked; run when a disposable host exists | 2/11 |
| R6 | `rmcp` conformance gaps for modern/Tasks | P1 | Phase 3 fixtures | pin version; gate advertising on tests; adapter if needed | 3 |
| R7 | OpenAI wire protocol drift | P1 | vendored OpenAPI @ commit | fixtures by commit; advertise only implemented capabilities | 4 |
| R8 | No OpenAI/Cloudflare credentials for real E2E | P1 | env | simulate control plane locally; mark real E2E `environment-blocked` | 4–5 |
| R9 | Native Cloudflare Rust immature | P1 | crates survey | managed `cloudflared` default; native experimental | 5 |
| R10 | Quick Tunnel lacks SSE, public by URL | P1 | docs | dev-only, explicit opt-in, no mutating/execute tools by default | 5 |
| R11 | Integrated Browser has no stable API | P1 | S7 | native adapter deferred; managed Chromium fallback; `lm.invokeTool` experimental only | 9 |
| R12 | Shell exit-code fidelity (PowerShell = 0/1) | P1 | S6 | exact codes via Task/process adapter; never trust `sendText` | 6 |
| R13 | Corrupt/missing native module crashes host or leaks paths | P1 | S3 | load in try/catch, sanitize messages, explicit degraded state | 1 |
| R14 | Not an OS sandbox: shell can reach beyond workspace | P0 (disclosure) | design | documented honestly; approvals + trust gate; no sandbox claim | 6/11 |
| R15 | Clock non-monotonic breaks lease logic | P1 | S5 | never fence on wall clock | 2 |
| R16 | Windsurf/VSCodium/ARM/macOS untested | P2 | env | unverified cells, CI-only builds | 11 |

## Resolution at the release candidate

Evidence for every risk rated P0 is in [../traceability.md](../traceability.md#risk-register-resolution-foundation-risks-rated-p0). Remaining open items: R5 (Remote-SSH), R8 (real OpenAI and Cloudflare Named Tunnel runs), R16 (macOS, ARM64, Windsurf, VSCodium) are environment-blocked and listed in [../support-matrix.md](../support-matrix.md).
