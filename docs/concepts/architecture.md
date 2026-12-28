# Architecture

**Language:** English · [Tiếng Việt](../vi/concepts/architecture.md).

CodeMCP is one VS Code extension plus a Rust gateway process and a Rust native module. The extension runs in the extension
host that owns the workspace (local, WSL, SSH or Dev Container) and starts the gateway there.

```mermaid
flowchart TB
  Clients["MCP clients"] -->|"loopback HTTP, tunnels, OAuth"| GW
  subgraph Host["Extension host that owns the project"]
    GW["Rust gateway<br/>MCP dispatcher, policy, approvals, audit, tunnels, browser, subagents"]
    UI["Extension, UI side<br/>IPC client, approval prompts, views"]
    WS["Extension, workspace side<br/>tool catalogue, file access, editor APIs"]
    NM["Native module (NAPI)<br/>edit, AST, Git, memory"]
    GW <-->|"IPC: named pipe or 0600 socket, token, window id"| UI
    UI -->|"in-process typed envelope"| WS
    WS --- NM
  end
```

## Components

| Component | Responsibility | Source |
| --- | --- | --- |
| Gateway | Authenticates callers, speaks MCP, binds each call to the current workspace lease, applies review, permission mode, approval, rate limits and audit, dispatches to the extension, owns tunnels, browser sessions and profiles, model endpoints and [subagent](../guides/subagent.md) runs | `crates/gateway`, `crates/mcp`, `crates/coordinator` |
| Tunnels and OAuth | OpenAI Secure MCP Tunnel client, embedded Cloudflare connector, Access JWT verification, embedded OAuth 2.1 authorization server and resource server | `crates/openai-tunnel`, `crates/cf-tunnel`, `crates/cloudflare`, `crates/oauth` |
| UI side | IPC client of the gateway, approval modal, supervisor of the gateway process, sidebar view and Control Center | `extensions/codemcp/src/ui` |
| Workspace side | Executes approved tool calls through public VS Code APIs and the native module; fences each call to the activation | `extensions/codemcp/src/workspace` |
| Native module | Verified edits and anchors, structural search, Git planning and commits, SQLite memory | `crates/native-workspace` and the crates it links (`edit`, `ast`, `diff`, `vcs`, `memory`) |

## Call flow

```mermaid
sequenceDiagram
  participant C as MCP client
  participant G as Gateway
  participant U as UI side
  participant W as Workspace side
  C->>G: tools/call (authenticated, principal and scopes)
  G->>G: rate limit, bind to current lease, review, permission mode
  G->>U: ui.approve (when the mode says ask)
  U-->>G: allow once, allow session or deny
  G->>U: host.exec (bound to window, workspace, generation)
  U->>W: typed envelope
  W-->>U: result
  U-->>G: result
  G-->>C: result (recorded in the private call history)
```

A stale request fails (`NotActive`, `WorkspaceChanged`) and is never re-routed. A dispatched write of unknown fate blocks the
lease instead of being re-run ([coordination](coordination.md)).

## Policy and operations

The gateway runs every call through, in order: rate limit, quiescing check, binding to the current lease, per-call review (calls
that cannot be shown completely are refused), the **permission mode** (`policy.rs`: deny, ask or auto per category), approval
when the mode says ask, then a spawned dispatch and audit. `operations.rs` is the read model of what is running (journal calls,
host resources, browser sessions) and the only path that stops it. Nothing here grants authority beyond what authentication,
scopes, Workspace Trust and ownership already allow; see
[permissions and operations](../guides/permissions-and-operations.md) and [security](security.md). The TypeScript side never
decides policy: it shows prompts and executes approved calls.

## Envelope and protocol

One JSON envelope (`v`, `kind`, `id`, `windowInstanceId?`, `correlationId?`, `deadlineUnixMs?`, `cancellationId?`, `method?`,
`payload`, `error?`) is used on every internal hop: newline-delimited JSON, protocol `v` = 1, 1 MiB per frame (checked before
parsing), ids `[A-Za-z0-9._:-]{1,128}`, methods up to 64 characters, unknown fields and `__proto__`/`constructor`/`prototype`
keys rejected. Errors use one taxonomy (`NotActive`, `WorkspaceChanged`, `UntrustedWorkspace`, `ApprovalDenied`, `Cancelled`,
`DeadlineExceeded`, `RemoteDisconnected`, `UnsupportedCapability`, `TransportUnavailable`, `ProtocolMismatch`,
`PayloadTooLarge`, `InvalidRequest`, `UnknownMethod`, `Conflict`, `RateLimited`, `Internal`). The Rust crate (`crates/protocol`), the TypeScript package
(`packages/protocol`) and the native module are all tested against `packages/protocol/fixtures/*.json`.

Toward MCP clients the gateway is a dual-era server: the modern `2026-07-28` revision (stateless, `server/discover`) and legacy
revisions `2024-11-05` to `2025-11-25` with principal-bound sessions, plus the Tasks extension for clients that declare it
([local HTTP](../connections/local-http.md)).

## Workspace-runtime guarantees

- `hello` binds the workspace host to the caller's window id (latest hello wins; the previous id is fenced).
- Every reply carries the callee's activation nonce; the UI rejects replies from a different instance.
- Requests carry absolute deadlines; the host refuses expired ones before executing.
- The gateway, the extension and the native module must match exactly in version and protocol version. A window that finds a
  gateway of another version shows the connection as failed, says that another version is running and keeps looking until that
  gateway is gone; a native module of another version is not loaded and is reported as unavailable.
- The native module loads from a content-addressed copy after its SHA-256 record is checked; a failure to load degrades to "native
  module unavailable" with a sanitized reason (no absolute paths) and does not stop the extension host.
- The native module runs inside the extension host, and release builds abort on a Rust panic (`panic = "abort"`). An error it
  returns is an ordinary tool error; a panic in it would end the whole extension host: VS Code restarts the host, every extension of the window
  restarts with it, and work that was running is lost. No input that causes one is known.

The UI side and the workspace side are one extension, so no command exists that another extension could call or impersonate.
The gateway runs where the extension runs: windows on one host share it, and windows on different hosts (local and WSL, two SSH
hosts) each have their own.

## Lifecycle

The gateway is spawned with piped stdio and exits when stdin closes, so it cannot outlive the extension host. Graceful stop closes
stdin and escalates to a kill after two seconds. Stdio carries only control messages (`ready`, `ping`, `status`). One gateway
owns a state directory through an OS file lock.

## Design decisions

- **One gateway per host, not a daemon.** Tunnels, authentication and the MCP listener run once per machine, in a process of their
  own that belongs to the extension host that started it. A crash of the gateway does not harm the extension host. The reverse does
  not hold: when that extension host ends or crashes, the gateway and its tunnels end with it, so no orphan remains, and another
  open window starts a new gateway ([coordination](coordination.md#recovery)).
- **One extension.** VS Code runs an extension id in exactly one host per window, so a single extension with
  `extensionKind ["workspace","ui"]` runs where the workspace lives. This removes any command bridge between extensions.
- **Policy in one place.** Authorization, approvals and permission modes exist only in Rust. TypeScript is a thin adapter over
  public VS Code APIs (documents, `workspace.fs`, `WorkspaceEdit`, terminals, Git, debug, language providers).
- **Local IPC only.** A named pipe with a DACL for the current user (Windows) or a `0600` socket in a `0700` directory (Unix), a
  per-session token on the first frame and envelopes bound to the authenticated window id. No TCP listener.
- **Fencing instead of heartbeats.** Ownership is an OS file lock; the workspace lease is a single SQLite row mutated in
  immediate transactions with a monotonic generation. Ordering never uses wall-clock time, and an unknown outcome blocks the
  workspace until a person reconciles it.
- **Own MCP dispatcher.** `crates/mcp` is a small dual-era dispatcher behind a `Backend` trait so that every request carries its
  own principal and transport and each call is bound to the lease at admission. The server side does not use `rmcp`: that crate is the
  client for upstream MCP servers (`crates/upstream`) and, like the official TypeScript SDK, an independent client in tests.
- **Managed processes for commands.** `run_command` spawns the command itself and mirrors its output into a `Pseudoterminal`
  instead of driving the user's shell, because shell integration cannot report exit codes reliably and `sendText` gives no
  completion signal. The result is a true exit status, bounded masked output, an allow-listed environment and a verified tree
  kill; the cost is that aliases and session environment are not available.
- **Revision-guarded edits.** Reads return a SHA-256 revision (dirty editor text when open); edits carry the revision and
  line anchors, are re-checked immediately before the editor applies them, and report applied, failed or uncertain per file.
- **Transactional Git.** Staging happens in a temporary index; the user's index is compared by digest before and after, and
  commits contain exactly the approved content. Nothing pushes, amends, rebases, resets or switches branches.
- **Embedded Cloudflare connector.** The connector runs in the gateway over QUIC, with no `cloudflared` process and no origin
  port. Every route authenticates callers itself; the connector token only registers the connector.
- **One browser engine.** Camoufox, driven by the gateway over its automation pipe. It is downloaded and verified by the Asset
  Manager from Runtimes & Assets and never bundled in the extension. There is no Integrated Browser, installed browser or CDP driver.
- **No OS sandbox; telemetry is opt-in.** Workspace Trust, path containment and approvals are policy. State is local; the call
  history is private to the user and never uploaded; exports are user actions. Anonymous usage and failure counts (codes only)
  leave only after the owner turns on `codemcp.telemetry.enabled`, from the gateway, in a build that has a service address
  ([telemetry and support reports](../guides/telemetry-and-support-reports.md)).
- **Schemas in place.** Protocol, tool API, extension and SQLite schema identifiers keep their values while the product is
  unpublished; stores that cannot be opened are reported and quarantined, never silently rewritten ([storage](../reference/storage.md)).