# Operations, permission modes and approvals: acceptance and evidence

Design: [operations.md](../operations.md), ADR-0035. Screenshots from real VS Code windows: `ui-evidence/operations/`
(produced by `integration-tests/visual/operations.mjs`; nothing is a fixture or a mock page). Commands and outcomes of the
whole run: [verification.md](verification.md).

## Acceptance by area

| Area | Result | Evidence |
| --- | --- | --- |
| Calls and resources are different things; no duplicate rows | passed | `crates/gateway/tests/operations.rs` (a finished call that started a process is not listed beside it; resources link by `parentId`); `docs/operations.md` |
| Ownership and generation fencing preserved | passed | `operations.rs` tests (only the holder window stops work; another activation's ids look unknown); `host-cancel.test.ts` (wrong generation and unknown id do nothing); existing `ipc.rs` and coordinator tests unchanged |
| Requested versus confirmed | passed | `ui-evidence/operations/03`/`04` (a stop is shown as requested, then confirmed when the process tree is gone, checked on the real PID in `suite-both.cjs`); `operations.test.ts` (process exit, debug disappearance) |
| Journal: retention, paging, restart, migration | passed | `crates/coordinator/tests/coordination.rs` (newest first without overlap, 2000-row retention keeps open and unknown rows, a schema-1 database is migrated in place, a late completion never rewrites a terminal state) |
| Deactivation blockers listed and resolved safely | passed | `operations.rs` tests (refused while running work exists; Stop eligible quiesces new effectful calls, stops, confirms, then releases); real window: `suite-both.cjs` and `ui-evidence/operations/09`/`10` |
| Unknown effectful operations never silently cleared | passed | `coordinator.reconcile` needs `acknowledged: true` (`ipc.rs`); the UI lists the unknown operations first (`operations-flow.test.ts`); stopping others never clears them (`coordination.rs`) |
| User-owned debug sessions never stopped | passed | `operations.test.ts` (listed as yours, not terminable, `operations_stop` refuses); `operations.rs` test |
| Five permission modes enforced by Rust | passed | `crates/gateway/tests/governance.rs` (every mode against every category, with the table written out independently); real window: `suite-both.cjs` (Ask, Read Only, Auto Execute, Full Control) and `ui-evidence/operations/05`-`07` |
| Full Control does not bypass authorization | passed | `governance.rs` (the per-call review still refuses, audit says `auto` and the mode, no command text; stopping own work never asks); `cloudflare.rs` (a read-only Named Tunnel under Full Control cannot list or call effectful tools); `governance.rs` (an untrusted workspace refuses in every mode) |
| Policy changes never approve retroactively | passed | `governance.rs` (grants end on a change; a prompt open during a switch to Read Only is denied; the pending list holds metadata only) |
| UI hierarchy Core / Integrations / Advanced; Operations and Permissions pages | passed | `ui-evidence/operations/*`; `presentation-operations.test.ts`; in-editor `verify.mjs` (landmarks, one current page, keyboard, CSP) 11/11 on Stable, 1.147.0 and Insiders |
| Native confirmations; no routine modal dialogs | passed | `docs/audit/native-ux-inventory.md`; `native-ux.test.ts` (no `modal: true`, every call site inventoried, Cancel first, dismissal does nothing); `verify.mjs` drives the Quick Picks in a real editor |
| Approval detail complete, fail closed | passed | `approval-detail.test.ts` (missing, shortened, oversized, stale, expired, forged and second messages); `host-subject.test.ts` (complete text, truncation flag); `ui-evidence/operations/08` (a real commit plan in the detail tab; a forged page message did not decide it; Deny denied) |
| Narrow widths, high contrast, themes | passed | `ui-evidence/operations/11`-`14` (Light, High Contrast, High Contrast Light, 760 px) |

## What was not verified

- macOS, arm64, Remote-SSH, Dev Containers and GitHub CI at this commit (a push needs the owner's approval). Remote-WSL ran the
  clean-install smoke only: the Operations page was not captured in a remote window.
- Stopping a **debug session**, a **browser session** and a **chat task** through the Operations page is covered by unit and
  gateway tests (fake debug API, fake agent engine, the browser manager's own tests) but was not clicked through in a real
  window; a real process and a real in-flight call were. A real ChatGPT or Claude sign-in is human-only and never automated.
- Insiders and 1.147.0: the in-editor checks and the Operations script pass; screenshots were taken on Stable only.
- No screen reader was run; keyboard focus and landmarks are checked by script.
