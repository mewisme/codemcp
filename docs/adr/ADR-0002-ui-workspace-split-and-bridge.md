# ADR-0002 — UI/Workspace companion split and command bridge

Status: superseded by ADR-0029 (one extension; the command bridge is removed). Kept for history.

**Decision.** Two extensions: UI companion (`extensionKind: ["ui"]`) and Workspace companion (`["workspace"]`).
UI→workspace uses `commands.executeCommand` with: unique versioned command ids; a bind handshake carrying
`windowInstanceId` (callee rejects anything else); identity echo (`windowInstanceId` + callee instance nonce) checked
by the caller on every reply; callee-enforced 1 MiB request/result caps (the platform does not cap); typed errors.
Co-installation via `extensionPack` (**not** `extensionDependencies`, which failed to resolve across hosts).
`extensions.getExtension(...).exports` is never used across hosts (not visible remotely). Both manifests declare
`capabilities.untrustedWorkspaces`.

**Known limit.** Command registries do not arbitrate collisions across hosts, and extensions share a trust domain: a
malicious co-hosted extension can intercept the bridge. The bridge is therefore not an authentication boundary; MCP
caller authorization lives in the gateway and approvals. It defends against accidental collisions, stale binding and
misrouting.

**Alternatives.** Gateway talks to the workspace host directly (needs a listener on remote: rejected); single
extension (cannot run in both hosts); private IPC channels (private API: rejected).

**Rollback.** Replace the transport behind the typed bridge interface; envelopes are transport-neutral.
