# Desktop workspace lifecycle, access and containers

Desktop Workspaces uses the existing Go application workspace service over the authenticated native operation dispatcher. A Desktop session carries the selected native target ID, switch generation and Go run ID on every operation and transfer. Requests without complete, valid binding are rejected before native invocation. Filesystem paths in forms refer to the selected Go runtime, not the Windows/Desktop host; React never directly edits the workspace registry, workspace state or filesystem.

## Workspace operations

The two-part workspace and container navigator offers registration, registered-root inspection, relocation, unregister, state purge, allowed-directory grants/revocations, container create/rename/delete and membership add/remove from either inspector. These use the canonical operation IDs and Go-owned strict inputs:

- `workspace.register`, `workspace.list`, `workspace.show`, `workspace.relocate`, `workspace.unregister` and `workspace.purge`.
- `workspace.access.list`, `workspace.access.add` and `workspace.access.remove`.
- `workspace.container.list`, `workspace.container.show`, `workspace.container.create`, `workspace.container.rename`, `workspace.container.delete`, `workspace.container.add`, `workspace.container.remove` and `workspace.container.membership.list`.

The read-only detail/membership calls are used to revalidate a resource's identity, registered root and membership state against the inspected snapshot **before** a change. Missing, replaced, stale or mismatched resources fail closed and trigger a canonical refresh rather than dispatching a mutation against the old selection. An access revoke requires the grant still to exist. The Go permission and authorization gate remains final; an optimistic UI snapshot never grants mutation rights.

Workspace relocation defaults to no duplicate-state resolution. For conflicting roots, the operator can explicitly request the Go-supported `destination`, `registered` or `merge` policy, after reviewing potential replacement/merge of workspace-managed state. Invalid policy and unresolvable conflicts remain Go-owned failures. The Desktop transport deliberately redacts raw Go filesystem conflict details; no automatic conflict resolution is selected.

Unregister removes registration only, container deletion removes a grouping only, and purge requires an exact typed workspace ID plus native and Go confirmation. These distinctions are shown in the destructive dialogs. Mutation errors, denied access, Go reconcile failure and missing resources do not result in a success notification; the page reloads current registry state to account for partial persistence.

## Session and context safety

The workspace registry lists clear failed reads rather than retaining formerly authorized access roots or memberships. Client replacement invalidates the old list immediately and late query results cannot republish it. A workspace/container route change or runtime switch fences in-flight mutation results and releases pending UI state; an obsolete result cannot navigate the replacement route or dispatch a mutation after asynchronous preflight. The existing chunked `project.context.read` remains bound to a workspace/run, supports cancel and checksum verification and invalidates the previous snapshot when the workspace root or client changes.

Container runtime context selection is intentionally not implemented as a Desktop-local authority: `workspace.container.context` belongs to the canonical agent/container scope and is not a general Desktop operator action. Desktop manages Go-owned container membership and registered workspaces; it does not create or impersonate an agent container context. Operation availability and privilege remain Go capability policy, not permission inferred from the UI.

## Boundaries and verification

Desktop typed reads/mutations are tested for payload conformance, target/run/generation binding, missing resources, membership drift, duplicate relocation policy review, stale asynchronous results and disconnected operation gating. Go transport integration verifies registration, access, container CRUD/membership, missing resources and destructive confirmation through the canonical dispatcher.

The capability coverage inventory still distinguishes implemented UI surfaces from Go operation-contract readiness. Unverified generic capability parity entries remain explicit and are not reclassified as supported without their corresponding availability and authorization proof.
