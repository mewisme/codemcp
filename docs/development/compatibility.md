# Compatibility

**Language:** English · [Tiếng Việt](../vi/development/compatibility.md).

What CodeMCP supports and how much of it is covered by automated tests. **Supported** means it is a target of the product;
**tested** means a suite in this repository exercises it; **not tested** means nothing here runs it. Nothing is claimed beyond
the coverage column.

## Editors and hosts

CodeMCP supports **Microsoft Visual Studio Code** (Stable and Insiders). Nothing is tested or worked around for other editors.

The extension is `mewisme.codemcp` with `engines.vscode ^1.147.0` (the oldest VS Code on which the Integrated Browser backend
passes the host suite) and `extensionKind ["workspace","ui"]`: it runs in exactly one extension host per window, the one where the
workspace lives. The gateway and the single active workspace are per host machine: a local window and a WSL window each have
their own.

| Environment | Coverage |
| --- | --- |
| VS Code 1.147.0, Stable and Insiders on Windows x64, local window | host suites (tools, chat tasks, browser including the Integrated Browser, views), clean-install smoke |
| Remote - WSL (Debian, linux-x64 workspace host), Stable and Insiders | `integration-tests/run-remote.mjs`: the Linux package installed on the remote side; one extension, gateway and native module answer. Browser tools through a remote host are not tested |
| Linux x64 as a local editor | Rust and TypeScript suites pass; the CI Linux job runs the host suites under a virtual display |
| Remote - SSH, Dev Containers, Codespaces | not tested (the Remote - WSL runs show the UI and workspace split, not SSH network behavior) |
| macOS, Windows arm64, Linux arm64 | no package is built; the CI workflow builds and tests Linux, Windows and macOS runners |
| VS Code older than 1.147 | not supported; `engines.vscode` prevents installation |

## Packages

| Package | Verification |
| --- | --- |
| `codemcp-<version>-win32-x64.vsix` | `verify-vsix` (single extension, integrity record, notices, no developer paths or credentials, no excluded backend), clean-install smoke without a Rust toolchain on `PATH`, host suites |
| `codemcp-<version>-linux-x64.vsix` | `verify-vsix`; installed into the VS Code server in WSL |
| `codemcp-<version>-darwin-arm64.vsix` | `verify-vsix`; clean-install smoke and host tests on a macOS arm64 runner |

Packages are unsigned. Integrity is by SHA-256 (`SHA256SUMS.txt`) and the CycloneDX SBOM next to them ([releasing](releasing.md)).

## Browser backends

| Backend | Default | Behavior |
| --- | --- | --- |
| Integrated Browser | yes | Works where VS Code provides the `editor-browser` debug type (1.147.0 and newer); otherwise `Unavailable`. Owns only the tabs it opened |
| Installed Chromium-based browser | no (opt in) | Enumerate, probe and choose in Settings. Chrome on Windows is exercised for real; Edge, Chromium and other platforms are covered by the discovery logic and labelled fakes |
| Embedded Chromium, a downloaded runtime, a silent fallback between backends | excluded | source tests and `verify-vsix` fail on any of them |

## Features

| Feature | Coverage |
| --- | --- |
| Single active workspace, generation fencing, handoff and blocked states | coordinator, gateway IPC and end-to-end suites including randomized races; real editors |
| MCP `2026-07-28` and legacy revisions, Tasks extension | own conformance tests plus the official TypeScript SDK and `rmcp` as independent clients |
| Editor-native tools, approvals, `run_command` terminal | real editors |
| Permission modes, operations list and stop, Stop eligible & Deactivate | host suite with a real gateway and child process (Windows local, 1.147.0, Stable, Insiders); not run on SSH, Dev Containers or macOS |
| Chat tasks (ChatGPT Web, Claude Web) | engine, gateway and host suites with a mock provider page; the real provider sites are not driven by automated tests |
| Provider sign-in | a real browser against a mock provider; a status check never opens a browser |
| Managed ChatGPT Web agents | gateway end to end with the real driver and a real headless Chrome against a local fixture page that imitates the ChatGPT DOM; the live site is not part of automated tests and its page structure can change |
| Managed Claude Web and Gemini Web agents | added without a live run; not verified against the real sites or a real connector setup |
| Managed model API agents | the gateway against a local HTTP test server that replays the documented shapes of OpenAI Chat Completions, OpenAI Responses and Anthropic Messages; real endpoints are not part of automated tests |
| Browser tools | see the backend table above |
| OpenAI Secure MCP Tunnel | wire protocol and client against a local control-plane double; the real OpenAI service is not part of automated tests |
| Cloudflare Quick Tunnel (embedded connector) | mock-Edge suite and an opt-in live run through the real Edge (`CODEMCP_LIVE_QUICK_TUNNEL=1`, Windows x64) |
| Cloudflare Named Tunnel with Access or OAuth | registration, remote configuration, request serving, reconnect and shutdown against the mock Edge; Access JWT verification and OAuth over the tunnel end to end through it. A real Named Tunnel is not part of automated tests |
| QUIC blocked | by design the tunnel stays `retrying`; there is no HTTP/2 fallback |
| OAuth server | authorization server, resource server, consent and ingress rules against a real gateway with a test window double (`crates/oauth`, `crates/gateway/tests/oauth_http.rs`); live runs over a public HTTPS Quick Tunnel passed with the Codex CLI and a generic DCR + PKCE client. ChatGPT and Claude web as OAuth clients are not tested. A Quick Tunnel address changes on every start, so it is an unstable issuer |
| Local MCP HTTP endpoint (default off, hot toggle) | gateway tests, including a real gateway process with no TCP listener while off, token rotation, revocation and descriptor lifecycle |
| Skills, project context, memory | real SQLite/FTS5, real files and editors |
| Code intelligence, verified edits, debug and test tools | vitest with the real native module and a fake editor; host suites |
| Git planning and atomic commits | real `git`: approved content bound by blob ids and trees, user index refreshed under the lock, hooks, concurrent staging, stale evidence; Windows and Debian |
| Sidebar, Control Center, diagnostics | view-model and selector tests; screenshots at several widths and themes from a real window, keyboard, landmark, CSP and confirmation checks. No screen reader was run |
| Change journal, line attribution, commit drafts | vitest on real Git repositories with the real native module and the real alternate-index commit (committed tree, parents and the user's index checked), plus a real `WorkspaceHost`; the editor is a labelled double. Not run in a real editor window, over SSH, in Dev Containers or on macOS |
| Stored command output | real processes and files: paging, split UTF-8 and split secrets, limits, expiry, owner and activation checks. A full disk was simulated by an unusable storage directory, not by filling a disk |
| Syntax parse cache | Rust tests (identical answers cold, warm and incremental, budgets, races, grammar generations) and a release-mode benchmark (`cargo test --release -p codemcp-ast --test cache_bench -- --ignored --nocapture`); the editor-side wiring has vitest coverage |
| OS automation, web search | not provided |
| Fault injection (editor crash, WSL stop, SSH network loss, container restart) | not tested |

## Continuous integration

`.github/workflows/vscode-ci.yml` runs on Linux, Windows and macOS runners: version check, notices check, build, lint,
typecheck, tests, host suites on VS Code 1.147.0, Stable and Insiders, packaging, `verify:vsix`, clean-install smoke, checksums
and SBOM, and uploads the packages as artifacts. A separate job runs `pnpm audit --prod` and `cargo deny check`. Nothing in it
publishes.
