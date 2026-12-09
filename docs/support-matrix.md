# Support and test matrix

Legend: **passed** (executed against the commit and packages named in `docs/audit/verification.md`), **partial** (executed with a
stated gap), **not tested** (possible, not run), **environment-blocked** (needs something unavailable here: hardware, account,
credentials, a host). Nothing is claimed beyond the evidence column. Real provider sites (ChatGPT, Claude) are never logged in
by automation: that part is **UNVERIFIED** until a person does it.

## Editors and hosts

One extension (`mewisme.codemcp`), `engines.vscode ^1.93.0`, `extensionKind ["workspace","ui"]`: it runs in exactly one extension
host per window, the one where the workspace lives (measured, `docs/audit/evidence/topology-spike.md`). The gateway and the single
active workspace are per host machine: a local window and a WSL window each have their own.

| Environment | Status | Integrated Browser | Evidence |
| --- | --- | --- | --- |
| VS Code stable 1.149.1, Windows x64, local | **passed** | **works** (public `editor-browser` debug session; create, evaluate, navigate, screenshot, close) | host suite (tools, chat tasks, browser incl. the Integrated Browser through real MCP calls, views) and clean-install smoke |
| VS Code 1.93.0 (declared minimum), Windows x64, local | **passed** | **Unavailable** ("debug type 'editor-browser' is not supported"); reported as such, nothing started | same suites; the installed-browser path passes |
| Cursor 1.147.0, Windows x64 UI host + WSL (Debian 13, linux-x64) workspace host | **passed** (extension, gateway and native module load and answer) | **inconclusive**: the probe did not run in that harness; not claimed | `integration-tests/run-remote.mjs` with the Linux VSIX installed into the WSL server |
| Cursor 1.147.0, Windows x64, local | **partial** | **Unavailable** (no `editor-browser` debug type; `startDebugging` returns false) | probe recorded in `docs/audit/evidence/integrated-browser-spike.txt` |
| VS Code 1.100.0 | **not tested** for this candidate | not tested | |
| Remote-SSH, Dev Containers, Codespaces | **environment-blocked** | not tested | no disposable host; the WSL run shows the split of UI side and workspace side but not SSH network behaviour |
| Windsurf, VSCodium, VS Code Insiders | **environment-blocked** | not tested | not installed; no compatibility claimed |
| macOS (x64, arm64), Windows arm64, Linux arm64 | **environment-blocked** | not tested | no hardware; no packages built |
| Linux x64 as a local editor host | **partial** | not tested | Rust and TypeScript suites pass on Debian (see verification); no editor run on Linux except the Cursor server in WSL |

## Browser backends (two, no fallback)

| Backend | Default | Status |
| --- | --- | --- |
| Integrated Browser | yes | works where the editor provides `editor-browser` (stable 1.149.1); otherwise `Unavailable`; owns only the tabs it opened; cookies persist across tab close and editor restart in the editor's shared jar (origin-separated) |
| Installed Chromium-based browser | no (opt-in) | enumerate, probe and choose in Settings; Chrome on Windows run for real; Edge, Chromium, Linux and macOS browsers are covered by the discovery logic and labelled fakes, not by real runs |
| Embedded Chromium / Webview renderer, downloaded runtime, silent fallback | **excluded** | source tripwires (`exclusions.test.ts`) and `verify-vsix` fail on any of them |

## Packages

| Package | Built | Verified |
| --- | --- | --- |
| `codemcp-0.1.0-win32-x64.vsix` | release, build paths removed | `verify-vsix` (single extension, integrity record, notices, no developer paths or credentials, no excluded backend), clean-install smoke without a Rust toolchain on PATH (1.93.0 and stable), host suites |
| `codemcp-0.1.0-linux-x64.vsix` | release, built in WSL Debian | `verify-vsix`; installed into the Cursor server in WSL and answered; Rust and TypeScript suites on Debian |
| other targets | no | not built |

Packages are **unsigned**; integrity is by SHA-256 (`SHA256SUMS.txt`) and the CycloneDX SBOM next to them. Nothing is published.

## Features

| Feature | Status | Evidence / gap |
| --- | --- | --- |
| Single active workspace, generation fencing, handoff and blocked states | **passed** | coordinator, gateway IPC and end-to-end suites incl. randomized races; real hosts |
| Modern MCP (`2026-07-28`) and legacy revisions, Tasks extension | **passed** | own conformance tests plus the official TypeScript SDK and `rmcp` as independent clients |
| Editor-native tools, approvals, `run_command` terminal | **passed** | real editors; the real approval modal click is not automated (a non-production hook answers it in suites) |
| Chat tasks (ChatGPT Web, Claude Chat), person-mediated | **passed** for the mechanics | engine, gateway, chain and host suites with a mock provider page; unattended use is `provider_blocked` by the providers' terms; **real provider sites UNVERIFIED** (login, privacy-mode selectors) |
| Provider sign-in (log in, verify, disconnect, forget, last verified) | **partial** | real browser against a mock provider; no real login; a status check never opens a browser |
| Browser tools | **partial** | see the backend table above |
| OpenAI Secure MCP Tunnel | **partial** | wire protocol and client verified against a local control-plane double; **real OpenAI service not run** |
| Cloudflare Quick Tunnel | **passed** | a real Quick Tunnel through Cloudflare's edge |
| Cloudflare Named Tunnel + Access | **partial** | JWT verification, supervisor and origin checks tested; **real Named Tunnel not run** |
| Skills, project context, memory | **passed** | real SQLite/FTS5, real files and editors |
| Native code intelligence, verified edits, debug and test tools | **passed** / **partial** as in the previous candidate; the edit paths now check canonical containment at apply and report per-file save results | vitest with the real native module and a fake editor; host suites |
| Git planning and atomic commits | **passed** | real `git`: approved content bound by blob ids and trees, user index refreshed under the lock, hooks, concurrent staging, stale evidence; Windows and Debian |
| Management views and diagnostics | **passed** (data paths) | view-model tests and real-editor checks; no screenshots, contrast or screen-reader measurement |
| Persistent eval cells, OS automation, web search | **not provided** | deferred by decision |
| Chaos: editor crash, WSL stop, SSH network loss, container restart | **not tested** | no fault injection against real editors or hosts |

## CI

The repository workflow (`.github/workflows/vscode-ci.yml`) was **not run** for this candidate: running it needs a push, which is
not done without the owner's approval. The three baseline CI failures were diagnosed and fixed by root cause (see
`docs/audit/verification.md`); their green status on GitHub runners is therefore **not_run**, not claimed.
