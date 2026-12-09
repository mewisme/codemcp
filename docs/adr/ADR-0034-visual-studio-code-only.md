# ADR-0034: CodeMCP targets Microsoft Visual Studio Code only

Status: accepted. Evidence: `docs/support-matrix.md`, `docs/audit/evidence/topology-spike.md`, `docs/browser.md`.

## Context
Early work kept the extension working in VS Code-compatible editors. That cost real complexity: feature probes for
editor-specific APIs, a minimum engine chosen so that forks could install it, documentation and tests for editors the project
does not control, and a browser story weakened to what the least capable editor offered. The product is an extension for
Microsoft's Visual Studio Code.

## Decision
- **Supported:** Visual Studio Code Stable and Insiders. **Not supported:** Cursor, Windsurf, VSCodium, Code - OSS builds and any
  other editor derived from VS Code. This is a product-scope decision, not a documentation change: nothing is implemented, tested
  or worked around for them, and the extension has no editor-brand detection (`vscode.env.appName` is only shown as a fact in
  Diagnostics).
- **Audit result.** No product code branched on a fork: there were no fork-specific commands, adapters or fallbacks. What
  existed was the `engines.vscode ^1.93.0` baseline, three diagnostic API probes (the proposed `openBrowserTab`, `lm.invokeTool`,
  terminal shell integration), a test and remote harness written around Cursor, spike evidence recorded on Cursor, and
  documentation. All of it was removed or rewritten.
- **Baseline `engines.vscode ^1.147.0`.** The Integrated Browser is the default backend and the official, built-in browser. The
  host suite, which runs it through real MCP calls (create, navigate, click, screenshot, close), passes from VS Code 1.147.0 on
  (bisected; 1.100.0 has no `editor-browser` debug type and 1.145/1.146 do not complete the click navigation). With that baseline
  the default works on every supported version, so the "Unavailable on an old editor" case remains only as a truthful guard
  (feature policy, the built-in extension disabled), not as a supported mode. `@types/vscode` stays at 1.93.0: nothing newer is used.
- **APIs.** Only public, stable APIs are required. The one non-contractual piece is the debug adapter's `requestCDPProxy`
  request behind the public `editor-browser` debug type; it is feature-detected, time-bounded, validated and its failure is
  reported as Unavailable (ADR-0030). A proposed API is never required (`verify-vsix` fails a manifest with
  `enabledApiProposals`). Of the three probes, the Integrated Browser debug type is the only capability that still varies by
  build and is the only one kept; the others are always present on the baseline.
- **Remote development stays.** WSL, Remote - SSH and Dev Containers are official VS Code features and keep working through the
  single extension that runs where the workspace lives (ADR-0029). The topology was re-measured on official VS Code 1.149.1
  (installed in the WSL server: the extension activates once, in the WSL host; the same id also loaded locally: only the local
  copy activates; `["ui"]` never reaches the WSL host), and `integration-tests/run-remote.mjs` runs the installed Linux VSIX in a
  real Remote - WSL window of VS Code 1.147.0, Stable and Insiders.
- **Tests and CI.** Host suites and the clean-install smoke run on VS Code 1.147.0 (oldest supported), Stable and Insiders; CI
  runs them on Linux, Windows and macOS runners. Fork fixtures, fork evidence files and the fork launcher are gone.
- Unreleased: no V2 schema, shim or migration; version stays `0.1.0`.

## Consequences
- Users of other editors cannot install or use the extension as supported software; the README and metadata say so.
- Historical ADRs keep their original wording for context and carry an update line.
- A future VS Code API (a stable Integrated Browser extension API) can replace the debug route in one module.
