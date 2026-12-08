# Architecture

```text
MCP clients ──(local / tunnel)──> Rust gateway (local machine, child of the UI extension)
                                        │ newline-delimited envelopes on stdio (local IPC arrives with coordination)
                                  UI extension (local extension host)
                                        │ versioned command bridge: codemcp.ws.v1.hello / .call
                                  Workspace extension (local | SSH | WSL | container host)
                                        │ NAPI-RS
                                  Rust native module (validation today; context/memory/agents later)
```

## Envelope

One JSON envelope (`v`, `kind`, `id`, `windowInstanceId?`, `correlationId?`, `deadlineUnixMs?`, `cancellationId?`,
`method?`, `payload`, `error?`) is used on every internal hop. Limits: 1 MiB per frame (checked before parsing), ids
`[A-Za-z0-9._:-]{1,128}`, methods up to 64 chars, unknown fields and `__proto__`/`constructor`/`prototype` keys rejected.
Errors use one taxonomy (`NotActive`, `WorkspaceChanged`, `UntrustedWorkspace`, `ApprovalDenied`, `Cancelled`,
`DeadlineExceeded`, `RemoteDisconnected`, `UnsupportedCapability`, `TransportUnavailable`, `ProtocolMismatch`,
`PayloadTooLarge`, `InvalidRequest`, `UnknownMethod`, `Internal`). The Rust crate, the TypeScript package and the NAPI
module are all tested against `packages/protocol/fixtures/cases.json`.

## Bridge guarantees

* `hello` binds the workspace host to the caller's window id (latest hello wins; the previous id is fenced).
* Every reply carries the callee's activation nonce; the UI rejects replies from a different instance.
* Requests carry absolute deadlines; the host refuses expired ones before executing.
* Components must match exactly in version and protocol version, or the UI reports a version mismatch.
* The native module loads from a content-addressed copy; any failure degrades to "native module unavailable" with a
  sanitized reason (no absolute paths) and never crashes the extension host.

The command bridge is not an authentication boundary against a malicious co-hosted extension (VS Code gives extensions
no isolation from each other); it defends against collisions, stale bindings and misrouting. See ADR-0002.

## Lifecycle

The gateway is spawned with piped stdio and exits when stdin closes, so it cannot outlive the extension host.
Graceful stop closes stdin and escalates to a kill after two seconds.
