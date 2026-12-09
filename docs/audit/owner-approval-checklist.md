# Owner approval checklist (internal candidate, version 0.1.0)

Status: **INTERNAL_VERIFIED_AWAITING_OWNER_RELEASE_APPROVAL** (see `verification.md`). Nothing was pushed, tagged, released or
published and nothing here gives permission to do so. Items marked "decide" need the owner.

## Decide

1. **Per-host gateway.** The gateway and the single active workspace live per host machine (ADR-0029). A local window and a
   Remote-WSL window each have their own gateway and their own active workspace. Accept, or require a cross-host single gateway
   (a larger change).
2. **Provider policy.** Both providers' terms forbid unattended use, so chat tasks are person-mediated (ADR-0031, ADR-0032,
   `docs/provider-terms.md`, terms read 2026-12-09). Accept, or ask the providers for permission. Re-read the terms before any
   change.
3. **In-context verification.** The Check action reads four yes/no facts from the person's own open tab (composer, login form,
   challenge, host); no text, cookies or tokens. Keep `codemcp.providers.verifyInContext` on by default, or off.
4. **Integrated Browser coverage.** Verified on VS Code 1.147.0, Stable 1.149.1 and Insiders (local windows); `engines.vscode` is
   `^1.147.0` because earlier versions fail the suite. Browser sessions through a remote host were not tested. Accept this coverage
   or commission more runs.
5. **CI.** Push the `vscode` branch (or open a pull request) so the three-platform workflow can run at the exact commit.
   The baseline failures were fixed by root cause but their green status on GitHub is unproven.

## Do not claim

- Real ChatGPT or Claude login, Temporary Chat / Incognito selectors, reply handling on the live sites: **UNVERIFIED** (a person must
  try them; automation must not).
- Unattended or autonomous provider agents: not available, by terms.
- macOS, arm64, Remote-SSH, Dev Containers: not tested. Other editors are out of scope (ADR-0034).
- Real OpenAI tunnel service and Cloudflare Named Tunnel: not run.
- Signed packages: none.

## Manual operations the owner (or a person) performs

- Sign in to a provider: Browser & Providers, Log in, then Done signing in and Check. Re-check after the 12 h freshness window.
- Run a chat task: Agent Tasks, Open private chat (confirm Temporary Chat / Incognito, or explicitly choose an ordinary chat),
  Copy prompt, send it in the provider page, Paste reply.
- Opt in to an installed browser: *Choose Installed Browser* (confirms before probing a user-writable program), then enable it.
- Remove old two-extension development builds: uninstall `mewisme.codemcp-ui` and `mewisme.codemcp-workspace` by hand.

## Known unsupported features

Persistent eval cells, OS automation, web search, `claude` or `codex` CLI agents, model API agents, embedded Chromium or Webview
browsers, downloaded browser runtimes, silent browser fallback.

## Release gates still open (owner only)

Publisher tokens, signing key, tags and release notes. The packages are unsigned, unpublished and carry
`"publishedTo": []` in `release-manifest.json`.
