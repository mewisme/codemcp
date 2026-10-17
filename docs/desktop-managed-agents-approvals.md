# Desktop managed agents and approval review

Desktop Agent and Approvals pages remain Go-owned operator projections. Desktop uses the existing authenticated `desktop_runtime_invoke` gateway with runtime target, native generation and run ID, and never manages an independent agent scheduler, claim, retry engine, approval ACL or grant timer.

## Managed agent lifecycle

The existing List / Get / Send / Cancel inspector now exposes **Spawn agent** and explicit **Wait for next revision**.

- Spawn accepts a registered workspace ID (locked when the page is workspace-scoped), prompt up to 64 KiB UTF-8, and optional backend/model. It sends `managed-agent.spawn` with no caller-controlled owner, parent, claim or attempt identity. Submission is explicitly confirmed inside a Dialog with a bounded ScrollArea. The Go owner validates workspace, permissions, capacity and scheduling; a successful response is only a spawn request acknowledgement.
- The inspector calls `managed-agent.wait` only when requested by the user, with current agent ID/revision and a bounded 1,000-ms wait. An unchanged revision means no new event; it is not terminal completion. Live agent list hydration is woken by canonical status-sync `agent` target revisions; a 30-second fallback runs only while subscribed to that store, preserving the old 5-second fallback for standalone clients. No additional polling authority or client retry manager was introduced.
- Identity and result inspection are bound by target/generation/run plus agent ID, workspace, backend, revision and attempt generation. The inspector displays tree parent/children, attempt generation, recovery state/reason, attempt start time and in-flight tools separately from Go's logical turn/state. A recovery attempt cannot create a duplicate managed-agent row. Results and errors remain untrusted plain data or content processed by the existing safe result viewer. Stale runtime responses do not take over the current inspector.
- Send remains restricted to a freshly inspected idle agent. Cancel remains a confirmed Go request and does not claim terminal cancellation until the next verified snapshot. Go owns attempt backoff/retry, ACL, child claims and final completion.

## Approval review, explanations and grants

The existing Approvals queue, global multi-request attention dialog, inline inspector, grant list and confirmation remain the only UI owners. The inspector adds a distinct **Explanation** tab using `request.explain.status`, `request.explanation.view` and `request.explain`.

- Explanation status shows Go provider availability, mode, readiness, attempt and failure. A failed explanation can be retried explicitly using Go's `retry` input. Pending explanations get a bounded read-only refresh, and switching request/run invalidates old results. The generated explanation is advisory; it never approves, denies or grants access.
- The approval confirmation retains exact approval/denial as its default. For eligible pending `run_command`/`start_process` requests with a command, an **unchecked** opt-in offers a temporary similar-command runtime-session grant via `request.approve` with `AllowSimilar:true`. Go still validates eligibility, session scope, expiration and revocation. A separate grant-authority or blanket allowlist is not introduced; broader permissions are not inferred from explanation output.
- The queue distinguishes pending requests whose deadline has passed, disabling approve/deny pending Go refresh. Decision execution verifies run/target/switch/workspace, locally checks expiration, and for native actions performs a fresh `request.view` reinspection of ID/workspace/tool/current status before submitting a mutation. Go is final authority for expiry races, retry windows and grant decisions.
- Grant display includes workspace, tool, expiry and local expiry warning. Locally expired grants cannot trigger revoke; native Go continues to enforce revocation eligibility. The inspector presents independent pending expiry, exact retry deadline and session-grant expiry. Only bounded lists are rendered; the UI makes the first-100 limit explicit.

## Validation and known boundaries

Desktop contract tests verify all new operation IDs, typed payloads, explicit similar-grant approval, prompts/revisions and native run/generation binding. Component tests verify spawn eligibility, bounded wait revision/attempt display, available/unavailable/failed explanation, denial and stale results, approval opt-in, live deadline and grant expiry. Go strict JSON contracts mirror agent spawn/wait and explanation/approval inputs; focused Go manager, approval and Desktop dispatcher suites verify canonical ownership. Existing status store and UI focus, native WebView parking and shadcn surfaces remain unchanged.

Scope deliberately excludes an alternate claim protocol, client-side retry policy, arbitrary external approval sources, exposing private prompt text in list results, or replacing the Go explanation source/ACL. The strict MCP managed-agent output schema's optional title/result-format alignment remains a separate Go tools-schema compatibility matter; Desktop does not invent or expand MCP ownership.
