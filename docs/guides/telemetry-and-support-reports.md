# Telemetry and support reports

CodeMCP can send anonymous usage and failure counts to its maintainer, and can build a support report you read before it
leaves. Both are off or manual until you act.

## Telemetry (off by default)

- **Setting:** `codemcp.telemetry.enabled` (default `false`; Settings > Security and tools). The first time a release build
  with a telemetry address runs, one modal question offers to turn it on. Declining or closing it changes nothing and the
  question is not asked again. What happens while the question is open (the first install among it) is sent only if you
  agree.
- **Two switches:** VS Code's own `telemetry.telemetryLevel` must allow it too. Either one off means nothing is sent.
- **No address, no sending:** development and CI builds have no service address compiled in and never send, whatever the
  setting says.
- **What an event holds:** a name, the product version, operating system and architecture, the interface (`vscode`), the
  channel (`stable` or `insiders`), the editor and OS version, where the project lives (`local`, `ssh`, `wsl`,
  `container`), a random session id, a random install id and one of a closed set of codes. It never holds file content,
  paths, tool arguments, URLs, names of files, agents, tasks or memories, principals, or message text.
- **Turning it off** forgets the install id in the gateway at once. The id lives only in the extension's global state.

### Events

| Event | When | Fields beyond the common ones |
|---|---|---|
| `runtime.started` / `runtime.stopped` | The gateway starts counting (the owner agreed) and exits | `feature` = `local`, `ssh`, `wsl` or `container` |
| `operation.completed` | A tool call finished | `command` = tool name, `feature` = category (`read`, `write`, `execute`, `network`, `control`), `duration_ms`, `success`, `error_code` |
| `approval.requested` / `approval.resolved` | A prompt was shown and answered (a call covered by a session grant shows none) | `feature` = category, `error_code` = `approval_denied` or `timeout` when not allowed |
| `install.completed` | The first activation of a version | `feature` = platform, for example `win32-x64` |
| `integration.bootstrap.completed` | The workspace host answered the first time; the browser program install ended | `feature` = `native`, `bridge` or `camoufox`, `error_code` on failure |
| `background.completed` | The gateway link or the workspace host was lost; a tunnel came up or went down; the workspace lease was blocked | `feature` = `gateway.reconnecting`, `gateway.failed`, `host.disconnected`, `tunnel.<named|quick|oauth_quick|openai>.<ready|connected|failed|auth_failed|retrying|reconnecting>` or `lease.blocked` |
| `report.sent` | A support report was sent | `report_id` |

Error codes are `invalid_input`, `not_found`, `conflict`, `unavailable`, `internal`, `cancelled`, `timeout`,
`not_active`, `workspace_changed`, `approval_denied` and `unsupported`. Anything else becomes `internal`.

Limits: each distinct event is counted once per gateway run (so `operation.completed` carries the first success and the
first failure of each tool, not every call), at most 100 events per run, no queue and no retry. A lost event is a missing
count. Counts are estimates and anonymous.

## Support report

Run **CodeMCP: Send Support Report...** from the Command Palette.

1. You may type what went wrong. It is shown in the report. The first 2000 bytes are kept, which is fewer than 2000
   characters for accented or non-Latin text.
2. The gateway builds the report and it opens in the editor in full: `manifest.json` (versions, platform, channel, mode, your
   text), `calls.json` (counts by outcome and the last 200 calls as time, tool, category, approval, mode, outcome,
   duration) and `events.txt` (the distinct events of this run).
3. A modal asks whether to **Send** or **Save...** the zip. Cancel does neither. Send is offered only in a build with a
   reports address; Save always works and writes the exact bytes that would be sent.

A report never holds file content, paths, tool arguments, URLs, principals, operation ids, argument fingerprints, agent
names or secrets. It is sent once, with an idempotency key, and only after you choose Send; it works whether or not
telemetry is on.

## For maintainers

Release builds read `CODEMCP_TELEMETRY_URL` and `CODEMCP_DIAGNOSTICS_URL` (repository secrets) at compile time. Events go to
`POST {url}/v1/products/codemcp/events` and reports to `POST {url}/v1/products/codemcp/reports`. The Go product reports to
the same product id, so every query for this extension filters `interface=vscode`.
