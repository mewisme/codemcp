# ADR-0030: Two browser backends: Integrated Browser and an opted-in installed browser

Status: accepted. Supersedes the single hard-coded browser selection of ADR-0008 and the ephemeral sessions of ADR-0017
(the policy and owned-session rules of those ADRs still apply). Evidence: `docs/audit/evidence/integrated-browser-spike.txt`.

## Decision
- Backend 1, **Integrated Browser** (default): `vscode.debug.startDebugging({type: "editor-browser", request: "launch"})`
  with the public Debug API; the child session answers `customRequest("requestCDPProxy")` with a loopback host, port and
  path. Measured on VS Code 1.149.1 (stable, no proposed API flags): launch, proxy, `Target.createTarget`, attach,
  `Runtime.evaluate`, `Page.navigate`, screenshot and close all worked. VS Code 1.93.0 refuses the debug type. The request
  name is debugger-internal, so every use is feature-detected and failures are typed (`unavailable`), never retried
  into another backend.
- Backend 2, **installed external Chromium-family browser**: off by default; enabled and selected in Settings; each
  candidate is probed for CDP in a private profile before it is listed as usable. It is never started because the
  Integrated Browser failed.
- Not built: a Webview/screencast renderer, a bundled Chromium, a browser downloader (`EMBEDDED_BROWSER_FEASIBILITY` is
  a recorded NO-GO). No proposed API (`enabledApiProposals`, `--enable-proposed-api`) is required in production.
- When neither backend is usable the answer is `Unavailable` with the manual step to fix it.

## Consequences
Both backends implement one `BrowserAdapter` capability contract; operations go through the same admission, generation
fencing and cancellation as workspace tools.
