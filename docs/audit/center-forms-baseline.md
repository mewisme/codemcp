# Control Center forms: baseline, coverage and boundaries

What the Control Center looked like before forms, what each setting is now edited through, and what this work did not touch. Facts only;
no secret values appear in this file or in any status API.

## Before and after

| Surface | Before | After |
| --- | --- | --- |
| Connections | one long page: a "ways in" summary, the full OAuth section, authorized clients, a list of transports, a wall of authentication notes | one row per transport (OpenAI, Named, Quick, Local) and a screen each; OAuth moved out |
| Authentication | did not exist | its own route: Overview, Authorized clients, Configuration, Diagnostics |
| Settings | the editor's Settings UI only (`CodeMCP: Open Settings`) | a Control Center page with every setting editable; the Settings UI still opens |
| Named Tunnel setup | native token prompt, then hand-editing 5+ settings | token, hostname, mode and Access fields in one form |
| OpenAI tunnel | native ID prompt then key prompt | one form (ID, enabled, key) |
| Browser / providers / managed agents | native pickers and prompts per value | forms on their pages; pickers kept for the installed-browser scan |

## Message path (unchanged guarantees)

Webview message → `decodeWebviewMessage` (`presentation/protocol.ts`) → either the action allowlist (`presentation/actions.ts` → an extension command with its own confirmation) or, for `form.submit` / `form.cancel`, `forms/decode.ts` → `FormHost` (`forms/host.ts`) → a VS Code user-level setting, SecretStorage through the existing `OpenAiTunnel` / `CloudflareTunnels` methods, or the gateway's `managed.configure`.
A safe example: `action: "gateway.copyConnection"` asks first. A destructive one: `action: "oauth.revoke"` + a grant id that must exist in live state; a secret delete is a `form.submit` with an explicit `delete` operation plus a native confirmation.

## Coverage of `contributes.configuration` (revalidated against the manifest; the test `forms.test.ts` fails when a key is missing or its scope or default differs)

21 keys: 18 active, 3 deprecated.

| Key | Scope | Form (page) |
| --- | --- | --- |
| `codemcp.approvals.timeoutSeconds`, `codemcp.ast.downloadGrammars` | machine | `settings.general` (Settings) |
| `codemcp.openai.enabled` (window), `.tunnelId` | window / machine | `connection.openai` (Connections), `settings.connections` (Settings) |
| `codemcp.localHttp.enabled` | machine | `connection.local`, `settings.connections` |
| `codemcp.cloudflare.named.{enabled,hostname,authMode,teamDomain,audience,allowedCallers,scopes,allowedOrigins}` | machine | `connection.named`, `settings.connections` |
| `codemcp.browser.{backend,headless}`, `.external.{enabled,executablePath}`, `codemcp.providers.verifyInContext` | machine | `settings.browser` (Browser, Settings); `settings.providers` (Providers) for `verifyInContext` |
| `codemcp.cloudflare.named.originPort`, `.cloudflaredPath`, `.cloudflaredSha256` | deprecated | `settings.legacy`: read-only text with the reason, never a control |

Non-manifest state:

| State | Owner | Editing path |
| --- | --- | --- |
| OpenAI API key (`codemcp.openai.tunnelKey`) | SecretStorage | form secret field (replace, remove) |
| Named tunnel token (`codemcp.cloudflare.namedToken`) | SecretStorage | form secret field (replace, remove) |
| Managed agents: connector name, app id, browser, profile folder, agents at once | gateway (`managed.configure`) | `managed.config` form; enabling, disabling and readiness keep their own commands |
| Managed agents enabled / terms | gateway | existing commands with the terms confirmation |
| Permission mode | gateway (`policy.*`) | existing radios with their confirmations (not a form: a dangerous preset is not an auto-saved field) |
| OAuth enabled, mode, HTTPS URL, grants | gateway | existing commands; **frozen** (see below) |
| Local MCP auth mode (bearer / none) | gateway | existing `oauth.setMode` radios |
| Provider sign-in state and profiles | browser profile | login flow only; untouched |
| Memory, skills | host | read-only pages; no new mutation was added |

## Boundaries kept

- OAuth backend (`crates/oauth`, `crates/gateway/src/oauth_*.rs`, grants, issuer, port, token lifecycle) was not modified. The Authentication page rearranges the existing `oauth.*` facts and keeps their actions. `invalid_client` is not addressed here and is shown as the gateway's failure when the gateway reports it.
- No Rust code changed. No `cloudflared`, no socket and no `originPort`: the `http://127.0.0.1:53138` text on the Named page is a labelled Dashboard hint, not a listener.
- Chrome / provider profiles (`.local/chrome/`) and sign-ins are not read or changed by any form.
