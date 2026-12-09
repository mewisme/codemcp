# ADR-0041: Typed forms in the Control Center

Status: Accepted

## Context

Routine configuration was spread across native Input Boxes and Quick Picks and a JSON settings file, and the Connections page mixed
transport state, OAuth status, client grants and long explanations. The Control Center webview is a renderer that may only name allowlisted actions;
it had no way to carry a value.

## Decision

- Add two page messages, `form.submit` and `form.cancel`, decoded strictly (`extensions/codemcp/src/ui/forms/decode.ts`). The page names only ids of forms and
  fields that the host registry lists; the registry maps each field to a user-level VS Code setting, a SecretStorage secret, or a managed-agents key.
- `FormHost` resolves what a form shows (never a secret value) and applies a save: re-validate, detect changes made elsewhere through per-field revisions, ask where
  the old commands asked, apply secrets first and `enabled` switches last, read each write back, and report applied and failed fields (the stores are not transactional).
- Draft state lives in the page (`webview/forms.ts`): dirty fields survive refreshes, conflicts are flagged, typed secrets stay in memory only, non-secret drafts survive a hidden tab or reload through the page state.
- Split the page: Connections (transports), Authentication (OAuth presentation, discovery kept apart from client authorization), Settings (every editable setting, deprecated keys read-only).
- Old commands stay; the two credential commands open the form first and keep the native password box as a fallback.

## Consequences

- A new setting in `package.json` fails `forms.test.ts` until it is placed in a form or listed as deprecated.
- The page message surface grew by two kinds with typed values; `docs/security.md` lists the threats and controls.
- Writes are user-level only; a value overridden at workspace level is reported as a failure rather than hidden.
- OAuth backend, Cloudflare connector, managed agent execution and Rust code are unchanged.

## Alternatives

- A generic "set setting" message: rejected (the page would choose keys).
- Native prompts for everything: rejected (the point is a coherent page; native confirmations are kept for risky steps).
- Saving on every keystroke: rejected (a half-typed hostname must not reach the gateway).
