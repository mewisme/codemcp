# Support and test matrix

Legend: **passed** (executed against the commit and packages named in `docs/audit/verification.md`), **partial** (executed with a
stated gap), **not tested** (possible, not run), **environment-blocked** (needs something unavailable here: hardware, account,
credentials, a host). Nothing is claimed beyond the evidence column. Real provider sites (ChatGPT, Claude) are never logged in
by automation: that part is **UNVERIFIED** until a person does it.

## Editors and hosts

CodeMCP supports **Microsoft Visual Studio Code only**: Stable and Insiders. Cursor, Windsurf, VSCodium, Code - OSS builds and
other derived editors are not supported and nothing is tested or worked around for them.

One extension (`mewisme.codemcp`), `engines.vscode ^1.147.0` (the oldest VS Code on which the Integrated Browser backend passes
the whole host suite), `extensionKind ["workspace","ui"]`: it runs in exactly one extension host per window, the one where the
workspace lives (measured on official VS Code, `docs/audit/evidence/topology-spike.md`). The gateway and the single active
workspace are per host machine: a local window and a WSL window each have their own.

| Environment | Status | Integrated Browser | Evidence |
| --- | --- | --- | --- |
| VS Code 1.147.0 (oldest supported), Windows x64, local | **passed** | **works** | host suite (tools, chat tasks, browser incl. the Integrated Browser through real MCP calls, views), clean-install smoke |
| VS Code Stable 1.149.1, Windows x64, local | **passed** | **works** | same suites; real-window screenshots and in-editor checks (`docs/audit/ui-refactor.md`) |
| VS Code Insiders 1.150.0, Windows x64, local | **passed** | **works** | same host suite and clean-install smoke |
| VS Code Stable 1.149.1 and 1.147.0 with Remote - WSL (Debian 13, linux-x64 workspace host) | **passed** | not tested through a remote host | `integration-tests/run-remote.mjs`: the Linux VSIX installed on the remote side, one CodeMCP extension, gateway and native module answer |
| VS Code Insiders with Remote - WSL | **passed** | not tested through a remote host | same |
| Remote - SSH, Dev Containers, Codespaces | **environment-blocked** | not tested | no disposable host; the WSL runs show the split of UI side and workspace side but not SSH network behaviour |
| macOS (x64, arm64), Windows arm64, Linux arm64 | **environment-blocked** | not tested | no hardware; no packages built (the CI workflow builds and tests Linux, Windows and macOS runners; it has not run on this commit) |
| Linux x64 as a local editor host | **partial** | not tested | Rust and TypeScript suites pass on Debian; no local editor run on Linux (the CI Linux job runs the host suites under a virtual display) |
| VS Code older than 1.147 | **not supported** | refused or incomplete (see `docs/browser.md`) | `engines.vscode` keeps it from installing |

## Browser backends (two, no fallback)

| Backend | Default | Status |
| --- | --- | --- |
| Integrated Browser | yes | works where VS Code provides `editor-browser` (1.147.0 and newer); otherwise `Unavailable`; owns only the tabs it opened; cookies persist across tab close and editor restart in the editor's shared jar (origin-separated) |
| Installed Chromium-based browser | no (opt-in) | enumerate, probe and choose in Settings; Chrome on Windows run for real; Edge, Chromium, Linux and macOS browsers are covered by the discovery logic and labelled fakes, not by real runs |
| Embedded Chromium / Webview renderer, downloaded runtime, silent fallback | **excluded** | source tripwires (`exclusions.test.ts`) and `verify-vsix` fail on any of them |

## Packages

| Package | Built | Verified |
| --- | --- | --- |
| `codemcp-0.1.0-win32-x64.vsix` | release, build paths removed | `verify-vsix` (single extension, integrity record, notices, no developer paths or credentials, no excluded backend), clean-install smoke without a Rust toolchain on PATH (1.147.0, Stable and Insiders), host suites |
| `codemcp-0.1.0-linux-x64.vsix` | release, built in WSL Debian | `verify-vsix`; installed into the VS Code server in WSL and answered; Rust and TypeScript suites on Debian |
| other targets | no | not built |

Packages are **unsigned**; integrity is by SHA-256 (`SHA256SUMS.txt`) and the CycloneDX SBOM next to them. Nothing is published.

## Features

| Feature | Status | Evidence / gap |
| --- | --- | --- |
| Single active workspace, generation fencing, handoff and blocked states | **passed** | coordinator, gateway IPC and end-to-end suites incl. randomized races; real hosts |
| Modern MCP (`2026-07-28`) and legacy revisions, Tasks extension | **passed** | own conformance tests plus the official TypeScript SDK and `rmcp` as independent clients |
| Editor-native tools, approvals, `run_command` terminal | **passed** | real editors; the host suites answer approvals through a non-production hook, and `visual/operations.mjs` clicks the real Quick Pick and detail tab |
| Permission modes, operations list/stop, Stop eligible & Deactivate | **passed** (Windows local; Stable, 1.147.0, Insiders) | host suite (real gateway, real child process, real PID checked), `visual/operations.mjs`; not run on Remote-SSH, Dev Containers or macOS |
| Chat tasks (ChatGPT Web, Claude Chat), person-mediated | **passed** for the mechanics | engine, gateway, chain and host suites with a mock provider page; unattended use is `provider_blocked` by the providers' terms; **real provider sites UNVERIFIED** (login, privacy-mode selectors) |
| Provider sign-in (log in, verify, disconnect, forget, last verified) | **partial** | real browser against a mock provider; no real login; a status check never opens a browser |
| Managed ChatGPT Web agents (opt-in autonomous Temporary Chat agents, claim, scoped child, child-attested completion, retry and recovery) | **partial** | gateway end to end with the real driver and a real headless Chrome against a local fixture page (a labelled double of the ChatGPT DOM), real MCP calls from a second ingress principal, scripted-driver logic cases for claims, scopes, handoff, retry, restart, isolation, deactivation and revocation, persistent-profile attach and `profile_in_use` with real Chrome; **live, 2026-12-10, Windows, VS Code Stable 1.149, Chrome profile `.local/chrome`, the owner's connector `PC1` over the owner's OpenAI Secure MCP Tunnel: passed** (spawn, fresh Temporary Chat, connector chip verified, bootstrap submitted once, `agent_claim` accepted from the tunnel conversation id, `workspace_info`/`project_context`/`read_file`, `agent_reasoning`, `agent_complete` with a canonical `resultMarkdown`, follow-up turn in the same chat, cancel with the tab released, and again after an extension upgrade and window reload; evidence in `docs/audit/managed-oauth/PROGRESS.md`); live over OAuth, Claude Chat as a managed backend, the Integrated Browser for managed tabs, macOS, arm64, Remote-SSH, Dev Containers: not run |
| Browser tools | **partial** | see the backend table above |
| OpenAI Secure MCP Tunnel | **partial** | wire protocol and client verified against a local control-plane double; **real OpenAI service not run** |
| Cloudflare Quick Tunnel (embedded connector) | **passed** | a real Quick Tunnel through Cloudflare's Edge on Windows x64 (2026-12-10: registration, read-only tool call over HTTPS, 401 without the token, clean stop; opt-in `CODEMCP_LIVE_QUICK_TUNNEL=1`), plus the mock-Edge suite; Linux and macOS not run |
| Cloudflare Named Tunnel + Access / OAuth route (embedded connector) | **partial** | registration, remote configuration, request serving, reconnect and shutdown against the mock Edge; Access JWT verification and OAuth-over-tunnel end to end through it; **real Named Tunnel (Edge-pushed remote configuration, Access): not run** |
| Local MCP HTTP endpoint (default off, hot toggle) | **passed** | gateway tests including a real gateway process with no TCP listener while off, token rotation, revocation and descriptor lifecycle |
| QUIC blocked (UDP) | by design | the tunnel stays `retrying`, never `ready`; there is no HTTP/2 fallback (ADR-0040) |
| OAuth server for hosted MCP clients (CIMD and dynamic registration, consent in the editor, scoped grants, revocation) | **passed (live, see note)** | authorization server, resource server, consent path and ingress-mode rules tested end to end against a real gateway with a test window double (`crates/oauth`, `crates/gateway/tests/oauth_http.rs`); **live 2026-12-10 over a public HTTPS Quick Tunnel: passed with the Codex CLI (CIMD discovery and login) and a generic DCR+PKCE client (consent in the editor, read_file succeeded, write_file 403 before dispatch, revoke -> 401 on the next request); ChatGPT and Claude web as OAuth clients not run; Quick Tunnel URLs are unstable issuers** |
| Skills, project context, memory | **passed** | real SQLite/FTS5, real files and editors |
| Native code intelligence, verified edits, debug and test tools | **passed** / **partial** as in the previous candidate; the edit paths now check canonical containment at apply and report per-file save results | vitest with the real native module and a fake editor; host suites |
| Git planning and atomic commits | **passed** | real `git`: approved content bound by blob ids and trees, user index refreshed under the lock, hooks, concurrent staging, stale evidence; Windows and Debian |
| Sidebar, Control Center and diagnostics | **passed** | view-model, selector and protocol tests; real VS Code Stable window: screenshots at several sidebar and editor widths in four themes, keyboard, landmark, CSP and confirmation checks (`docs/audit/ui-refactor.md`); no screen reader was run |
| Persistent eval cells, OS automation, web search | **not provided** | deferred by decision |
| Chaos: editor crash, WSL stop, SSH network loss, container restart | **not tested** | no fault injection against real editors or hosts |

## CI

The repository workflow (`.github/workflows/vscode-ci.yml`) was **not run** for this candidate: running it needs a push, which is
not done without the owner's approval. The three baseline CI failures were diagnosed and fixed by root cause (see
`docs/audit/verification.md`); their green status on GitHub runners is therefore **not_run**, not claimed.
