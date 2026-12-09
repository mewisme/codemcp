# Architecture

```text
MCP clients ──(local / tunnel)──> Rust gateway (child of the extension host that owns the project)
                                        │ newline-delimited envelopes (local IPC; stdio for supervision)
                                  CodeMCP extension (one extension host: local | SSH | WSL | container)
                                        │ UI side ⇄ workspace runtime: in-process typed envelope
                                        │ NAPI-RS
                                  Rust native module (edit, AST, Git, memory, agent engine)
```

## Envelope

One JSON envelope (`v`, `kind`, `id`, `windowInstanceId?`, `correlationId?`, `deadlineUnixMs?`, `cancellationId?`,
`method?`, `payload`, `error?`) is used on every internal hop. Limits: 1 MiB per frame (checked before parsing), ids
`[A-Za-z0-9._:-]{1,128}`, methods up to 64 chars, unknown fields and `__proto__`/`constructor`/`prototype` keys rejected.
Errors use one taxonomy (`NotActive`, `WorkspaceChanged`, `UntrustedWorkspace`, `ApprovalDenied`, `Cancelled`,
`DeadlineExceeded`, `RemoteDisconnected`, `UnsupportedCapability`, `TransportUnavailable`, `ProtocolMismatch`,
`PayloadTooLarge`, `InvalidRequest`, `UnknownMethod`, `Internal`). The Rust crate, the TypeScript package and the NAPI
module are all tested against `packages/protocol/fixtures/cases.json`.

## Policy and operations (gateway)

`backend.rs` runs every call through: rate limit, quiescing check, binding to the current lease, per-call review, the
**permission mode** (`policy.rs`: deny / ask / auto per category), approval when the mode says ask, then a spawned dispatch
and audit. `operations.rs` is the read model of what is running (journal calls, host resources, browser sessions) and the only
path that stops it. Nothing here grants authority; see [operations.md](operations.md) and ADR-0035.

## Workspace-runtime guarantees (in-process envelope)

* `hello` binds the workspace host to the caller's window id (latest hello wins; the previous id is fenced).
* Every reply carries the callee's activation nonce; the UI rejects replies from a different instance.
* Requests carry absolute deadlines; the host refuses expired ones before executing.
* The gateway, the extension and the native module must match exactly in version and protocol version, or the UI reports a version mismatch.
* The native module loads from a content-addressed copy; any failure degrades to "native module unavailable" with a
  sanitized reason (no absolute paths) and never crashes the extension host.

The UI and the workspace runtime are one extension, so there is no command another extension could call or impersonate
(the earlier command bridge is gone; see ADR-0029). The gateway runs where the extension runs, so windows on one host share
it and windows on different hosts (local and WSL, two SSH hosts) each have their own.

## Lifecycle

The gateway is spawned with piped stdio and exits when stdin closes, so it cannot outlive the extension host.
Graceful stop closes stdin and escalates to a kill after two seconds.
