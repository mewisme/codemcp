# API compatibility matrix

> Historical record (phase 0). It mentions other editors because early research compared them; CodeMCP supports Microsoft Visual Studio Code only (ADR-0034), and the evidence files recorded on other editors were removed from `spikes/ext/evidence/`.

Legend: ✅ verified by an executed spike (evidence file in `spikes/ext/evidence/`), ❌ verified absent/blocked,
◻ unverified (not run), ◐ partial / caveat. Cells are **never** inferred from release notes.

## Editors and versions exercised

| Editor | Version | Host | How it was run |
| --- | --- | --- | --- |
| VS Code | 1.93.0 | local win32-x64 | downloaded archive, isolated profile, both companions as dev extensions |
| VS Code | 1.100.0 | local win32-x64 | same |
| VS Code Stable | 1.149.0 | local win32-x64 | same |
| Cursor | 1.147.0 (VS Code base) | local win32-x64 | **current logged-in session** (default profile) + one isolated-profile run |
| Cursor | 1.147.0 | UI win32-x64 + workspace host Debian 13 (WSL2, glibc 2.41) | current session; workspace companion installed as VSIX into the remote server |
| Windsurf, VSCodium | — | — | ◻ not installed; unverified |
| VS Code Remote-SSH / Dev Containers | — | — | ◻ not run (see environment matrix) |

## Capability matrix

| Capability | 1.93.0 | 1.100.0 | 1.149.0 | Cursor 1.147 local | Cursor 1.147 WSL host |
| --- | --- | --- | --- | --- | --- |
| UI→workspace command bridge (bind, forged-id reject, caps) | ✅ | ✅ | ✅ | ✅ | ✅ |
| `workspace.fs`, `findFiles`, `applyEdit`, `getDiagnostics` present | ✅ | ✅ | ✅ | ✅ | ✅ |
| Dirty buffer ≠ disk bytes; version bumps (`isDirty`, `version`) | ✅ | ✅ | ✅ | ✅ | ✅ |
| Shell Integration events + `executeCommand` + exit code | ✅ | ✅ | ✅ | ✅ | ✅ |
| Exit-code fidelity | ◐ PowerShell reports `1` for any failure | ◐ | ◐ | ◐ | ✅ bash reports exact `7` |
| `Task` + `ProcessExecution` exact exit code (`3`) | ✅ | ✅ | ✅ | ✅ | ✅ |
| `terminal.sendText` returns `void` (cannot prove success) | ✅ | ✅ | ✅ | ✅ | ✅ |
| Git extension API v1, repositories populated | ✅ | ✅ | ✅ | ✅ | ✅ |
| `ExtensionContext.secrets` | ✅ | ✅ | ✅ | ✅ | ✅ (UI host) |
| `workspace.isTrusted` | ✅ | ✅ | ✅ | ✅ | ✅ |
| `lm.tools` (stable) | ❌ throws "CANNOT use API proposal: lmTools" | ✅ | ✅ (36 tools) | ◐ present, **0 tools** | — |
| `lm.invokeTool` | ✅ present | ✅ | ✅ | ◐ throws "Language model tools are not available" | — |
| `lm.registerMcpServerDefinitionProvider` | ❌ absent | ✅ | ✅ | ✅ | — |
| NAPI-RS addon loads in the extension host | ✅ (win32-x64) | ✅ | ✅ | ✅ | ✅ (linux-x64, Debian) |
| Managed child exits on window close | ✅ | ✅ | ✅ | ✅ (current session) | ✅ in spike (UI host local) |
| Managed child exits when extension host is hard-killed | ✅ (stdin EOF) | ✅ | ✅ | ✅ (isolated run: host killed, child gone) | — |
| `extensions.getExtension(<workspace companion>)` from UI host | ✅ (same host) | ✅ | ✅ | ✅ | ❌ **not visible across hosts** |
| `executeCommand` across UI↔workspace host | n/a | n/a | n/a | n/a | ✅ routed to the right host, 0.13–0.37 ms/call (200 parallel) |
| Duplicate command id registered in the caller's own host | ◐ **allowed when the original lives in another host; caller is answered by the local impostor** | — | — | — | ✅ observed (`callerSawLocalImpostor: true`) |
| Same-host duplicate registration | ✅ throws `already exists` | ✅ | ✅ | ✅ | — |
| Integrated Browser extension API (`window.openBrowserTab`, CDP session) | ❌ | ❌ | ❌ **proposed API only** (`vscode.proposed.browser.d.ts`; call throws "CANNOT use API proposal: browser") | ❌ absent | — |
| Browser via `lm.invokeTool` (`list_browser_pages` ok, `open_browser_page` awaited confirmation) | ❌ | ◻ | ◐ experimental | ❌ | — |

## Minimum `engines.vscode`

* Hard floor: **`^1.93.0`**. It is the lowest version exercised that provides every required API (Shell Integration
  events, `workspace.fs`, `applyEdit`, tasks, git API, SecretStorage, `isTrusted`). The spikes ran green on 1.93.0.
  Anything lower is ◻ unverified and not claimed.
* Optional, feature-detected inside `try/catch` (a member can **throw** instead of being `undefined`): `lm.tools` /
  `lm.invokeTool` (≥1.95 by the proposal name; verified absent at 1.93, present at 1.100), MCP definition provider
  (verified absent at 1.93, present at 1.100).
* Cursor 1.147.0 satisfies the baseline. Cursor's browser automation is exposed only through private `cursor.*`
  commands, which are **forbidden** by the plan; they are not used.

## Environment availability

| Environment | Status | Detail |
| --- | --- | --- |
| Windows 11 x64 local | ✅ available | all spikes |
| Linux x64 (WSL2 Ubuntu 24.04) | ✅ used for headless Rust/IPC/NAPI proofs; **stopped on request after Phase 0 prep** | build + IPC + lease + NAPI |
| Linux x64 (WSL2 Debian 13) | ✅ available, used for remote proofs | Remote-WSL workspace host |
| Remote-SSH | ◻ environment-blocked | no disposable SSH host; the only configured host is a personal machine and was deliberately not modified. WSL proves the same remote-extension-host mechanism; SSH-specific behaviour (latency, disconnects) is unproven |
| Dev Containers | ◻ not run in Phase 0 | Docker is installed; scheduled for Phase 2/11 |
| macOS, Windows ARM64, Linux ARM64, musl | ◻ unavailable | build matrix runs in CI only |
| VS Code Insiders / Windsurf / VSCodium | ◻ not installed | gaps recorded, not promised |
| OpenAI tunnel credential | ◻ not provided | Phase 4 real E2E is credential-gated |
| Cloudflare account/domain | ◻ not provided | Phase 5 real Named Tunnel gated; `cloudflared` binary is present locally for Quick Tunnel tests |
