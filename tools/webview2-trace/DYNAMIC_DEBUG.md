# Dynamic managed WebView2 debugging

CodeMCP provides an operator-approved, short-lived debug surface for testing the
ChatGPT Desktop UI without editing Go selectors or restarting between tests.
The dedicated surface shares the Desktop application's existing WebView2 user
data but uses its own Temporary Chat. It is independent of a managed agent's
short-lived attempt lease.

## MCP tools

1. Call `webview_debug_session` with `workspace_id` and `action: "open"`.
   A valid, session-bound operator approval is required. The response contains
   `id`, the surface ID and the expiration timestamp. Pass `id` as
   `session_id` in subsequent commands.
2. Call `webview_debug_query` with `session_id`, `action: "inspect"` and
   `selector: "[data-reasoning-slider]"` to inspect bounded UI metadata.
   Use `action: "wait"`, `timeout_ms: 5000`, `interval_ms: 200` to wait for
   exactly one visible match. Use `expected_count: 0` to wait until a popup
   disappears, or `attribute: "aria-expanded"`, `equals: "false"` to
   verify a specific state on one visible control. Supported attributes
   include `aria-valuenow`, `aria-checked`, `data-state` and
   `data-selected-reasoning-effort`. `action: "events"` starts or reads a bounded
   DOM-change sequence counter and the latest 24 sanitized UI events
   (attribute names, previous/current bounded state, roles and element tags;
   never editable text or chat messages).
3. Call `webview_debug_action` with `action: "click"`, `"focus"`,
   `"scroll"`, `"key"` or `"text"`
   for operator-approved, restricted UI interactions. `click` only supports
   non-destructive model/menu controls. `key` uses the Desktop native keyboard
   allowlist; arrow keys require a focused model/effort control. `text` can
   only enter a single line into a verified empty
   Temporary Chat composer. No Send action exists.
4. Call `webview_debug_session` with `action: "close"` and `session_id`.

For a visual snapshot, use `webview_debug_capture` with `workspace_id` and
`session_id`. Each screenshot needs its own operator approval and returns a
bounded PNG/JPEG image; optional `selector` or `full_page` may be provided,
but not both.

`webview_debug_query` also accepts `agent_id` **instead of** `session_id`
to inspect an active owned managed-agent surface without modifying it. Such an
attach is strictly read-only and ends with that agent's existing lease.

## Safety and lifecycle

- One dedicated debug surface per backend, with a 10-minute inactivity TTL and
  an absolute 30-minute lifetime. Closing the runtime, losing the Desktop host,
  or logging out closes the surface.
- With multiple Desktop hosts, the session prefers the single active primary
  ChatGPT profile; ambiguous hosts are rejected instead of picking another
  logged-in profile silently.
- Every command is bound to the workspace and originating trusted MCP session
  or transport-promoted controller identity (including tunnels without a
  native MCP session ID). Debug
  commands serialize within the owned surface; no concurrent writer is attached
  to a running managed-agent tab.
- Dedicated debug sessions verify Temporary Chat before and after each command.
  If the page navigates away, the command is rejected rather than returning
  data from another conversation or accepting a UI action there.
- Opening a session and every mutating action requires its own operator
  approval. A consumed approval is bound to the exact arguments, workspace,
  tool and MCP session and cannot be replayed.
- DOM queries include only bounded visible control metadata; conversation
  messages and editable text are excluded. Arbitrary script evaluation, HTTP
  requests, navigation and unrestricted DevTools commands are not MCP features.
- This runtime extension requires **one** backend/Desktop rebuild and restart.
  Thereafter dynamic selectors and actions require no source changes.