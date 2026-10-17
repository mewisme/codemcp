# Workspace project context and CodeGraph index on Desktop

The Workspace inspector provides two distinct Go-owned views: a parameterized Project Context preview and per-workspace CodeGraph index management. Neither view reads arbitrary Desktop host files, introduces a second Go service, installs global CodeGraph assets, or bypasses the authenticated native runtime operation transport.

## Project Context preview

The Context tab calls the canonical `project.context.read` with `WorkspaceID` and typed Go `Options` via the existing checksum-verified, chunked Desktop transfer. The operator can select a workspace-relative project directory, enter a memory query, set bounded instruction-byte and section-line limits, and independently include/exclude Git, Memory and Skills. Default preview limits explicitly select Git/Memory/Skills; they do not rely on the zero-value Go input silently including them.

Project paths are resolved by Go's registered workspace resolver. Directory traversal, unavailable roots and invalid context limits fail at the canonical owner. Client-side limits also prevent invalid requests. Progress is measured from actual received transfer bytes; cancellation aborts and releases the transfer lease. The preview shows Go summary counts, instruction truncation, excluded or truncated budget sections, truncated memory files and Go integration diagnostics, with a structured JSON inspector retained for complete result inspection. If the operator changes options after a preview, the view labels it as the **previous** preview until rebuilt. Changing workspace/run/client/root invalidates in-flight transfers and displayed snapshots.

## Workspace CodeGraph index

A separate CodeGraph tab uses the three canonical typed operations:

- `integration.codegraph.workspace.status` reads the Go inspected index and global executable availability.
- `integration.codegraph.workspace.init` initializes an unindexed project after explicit impact confirmation.
- `integration.codegraph.workspace.sync` synchronizes an already indexed project after explicit impact confirmation.

All three use `{workspace_id, path?}` relative to the selected, registered Go workspace and preserve native target/generation/run binding. The UI exposes the global executable's availability distinctly from the selected workspace index state and freshness. A verified executable **does not** imply the project is indexed. Init and Sync are disabled until Go has inspected a permitted index state and verified the executable; Go remains the final approval/authorization and filesystem security authority.

For long-running operations, the interface displays an indeterminate progress indicator and blocks duplicate submissions. At confirmation, it re-reads the canonical index to fence changes in workspace, path, index state and freshness. Operation ACK or output alone does not claim readiness: Desktop re-queries canonical status and requires matching workspace/project identity plus a Go-reported indexed (and, for Sync, fresh) state. Skipped results are labelled separately from mutations. Failed validation or a post-ACK status mismatch yields an explicit unverified result rather than a fabricated success. Switching workspace, client, runtime or project invalidates responses still in flight.

CodeGraph installation and global integrations remain independent operator capabilities; this view never invokes install, starts a local shell process, or assumes a missing executable can be repaired by indexing. CodeGraph status/init/sync remain subject to Go operation binding, authorization and Desktop capability coverage; any catalog coverage not independently proven stays an explicit gap.

## Verification

Desktop component and transport-contract tests cover option selection and bounded defaults, diagnostic/truncation warnings, context checksum-verified transfer input, missing runtime/run bindings, absent global executable, unindexed/dirty/fresh project state, confirmation and preflight drift, post-ACK verification and late-response workspace replacement.

The Go Desktop dispatcher integration test covers the parameterized `project.context.read` and CodeGraph workspace status through the canonical owner, refuses unregistered workspace targets and escaping project directories, and rejects index initialization when CodeGraph is disabled. Canonical strict input JSON tests include all four workspace/context contracts.
