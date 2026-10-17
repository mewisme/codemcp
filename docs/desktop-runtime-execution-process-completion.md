# Desktop workspace executions, processes and completions

The existing Activity area owns execution activity and completion events. Its **Executions**, **Processes** and **Completions** tabs now show a separate Go-owned retained-record explorer above the existing independent live activity stream. The UI does not conflate a tool-call event, shell execution, background process, managed agent or completion result.

## Runtime operator boundary

All reads and destructive actions go through the authenticated Desktop native operation gateway and the current target ID, native generation, Go run ID and explicitly selected registered workspace ID. The Go application dispatcher owns:

| Record family | Canonical operations | Go owner |
|---|---|---|
| Execution | `execution.list`, `execution.view`, `execution.feed` | Persistent `shell.ExecutionHub` |
| Process | `process.list`, `process.view`, `process.clear` | `shell.ProcessManager` |
| Completion | `completion.list`, `completion.view`, `completion.current`, `completion.doctor`, `completion.feed` | Workspace-scoped completion history service |

Go bootstrap binds these operations to the existing in-process execution hub, process manager and completion service. Canonical read handlers reject empty workspace bindings, arbitrary unbounded limits and missing IDs. Execution hub reads are scoped to workspace; completion view checks the record's workspace, completion list/current/doctor/feed read only the registered workspace, and process view/clear preserve the existing Go process workspace and finished-only rules. The Desktop adapter independently validates session identity and returned record identity, rejecting mismatches rather than showing or mutating foreign data. Go remains final permission and ownership authority.

## User experience

- Executions: inspect recent Go execution records, per-execution metadata and safely rendered bounded stdout/stderr previews. A retained execution is not the same as its originating tool-call event or an agent completion.
- Processes: inspect running/finished process status and its correlated execution ID. **Clear finished** requires a destructive confirmation, re-reads Go status before mutation, rejects a running/replaced process, then refreshes the canonical list. This does not send a stop or kill signal.
- Completions: browse durable completion records separately from agent current state; inspect current/doctor Go health and read a point-in-time feed snapshot. Agent result inspection remains on the Managed Agents page.
- Active execution and completion stream histories remain on the same Activity tabs. Feed operations are **snapshot reads**, not long-running subscriptions: the UI labels this explicitly. Shared Go status-sync revisions wake domain refresh where available; manual refresh is always present, with no independent output polling loop or new stream authority.
- History defaults to 100 recent records. Operators can expand to 500 (limit-based growing-window read, not a true cursor). The UI explicitly warns at the bound; older retained records require a server-side cursor contract not present in these operations. Go execution feed snapshots are capped at 100 by default and at most 500, while visible feed events/output preview are bounded further. This intentionally does **not** claim complete infinite history or gap-free replay. Original tool-call/activity stream gap and resync warnings remain unchanged.
- The process operator `process.view` contract provides status, not stdout/stderr. Correlated execution details may contain retained output; the Desktop does not fabricate a process-output route or consume raw shell handles.

## Tests and security

Go strict JSON fixtures and application dispatcher tests exercise all operation shapes, register two workspaces, create actual completion/execution records, verify scoped reads and reject cross-workspace detail, missing scope, unavailable process operations and invalid input. Desktop adapter tests prove target/generation/run/workspace binding, list/detail/feed validation, limits and clear preflight including denied mutations. UI tests cover disconnected presentation, bounded output, destructive confirmation, independent health/feed inspection and stale runtime responses. Existing Activity event tests and desktop full regression continue to validate responsive layout and native overlay behavior.

All displayed command/output content is untrusted presentation data. The UI never executes command strings from history, never elevates permissions on a read and never infers runtime or tool permissions from UI labels. Future process live output subscriptions or cursor pagination would require a separate canonical contract; they are recorded as explicit gaps rather than declared live in the capability inventory.
