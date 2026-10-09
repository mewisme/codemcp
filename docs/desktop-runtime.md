# Desktop runtime contract

CodeMCP treats Desktop as a product surface over the existing Go runtime. The
launcher is not a second backend: domain mutations continue to flow through
the canonical application dispatcher, managed runtime lifecycle, agent
manager, notification coordinator, and setup/integration services.

## Runtime targets

A launcher may attach to one runtime target at a time:

- native Windows;
- one selected WSL distribution;
- native Unix on Linux or macOS.

Target identity is derived from runtime location, platform, distribution, and
configuration root. It is separate from runtime/run identity and from
workspace identity. Switching targets closes the previous Desktop session,
discards its credential, clears launcher-side workspace selection, and
requires a fresh bootstrap. The managed Go runtime itself survives launcher
detach unless an explicit runtime lifecycle operation stops it.

## Protocol and sessions

The Desktop protocol is versioned and bidirectional. A single-use bootstrap
ticket establishes an authenticated session bound to protocol version,
runtime instance, run, target, and session IDs. Session credentials are
random, kept only in memory, and stored internally only as verifiers.

Each session has independent control and stream channels:

- control carries operations, callbacks, setup, target state, and WebSurface
  requests;
- stream carries bounded live runtime events, activity, approvals,
  executions, completions, tool calls, and managed-agent lifecycle data.

Either channel may disconnect and reconnect without replacing the other.
Runtime replacement invalidates all old sessions and credentials. Version
negotiation succeeds only when the launcher advertises the current supported
protocol version.

## Local transports

All transports carry the same framed protocol and channel semantics:

- Unix: a current-user socket in the CodeMCP state directory, with a private
  directory/socket mode and peer-user validation on Linux and macOS;
- Windows: a current-user Named Pipe protected by a user-specific ACL;
- WSL: loopback TCP, enabled only inside WSL and never bound to a public
  interface.

Endpoint discovery contains only connection metadata and runtime identities;
it never contains bootstrap or session credentials.

## Stream recovery

Live subscriptions use canonical source sequences. A reconnecting consumer
may resume from a retained cursor without renumbering events. If a cursor is
older than retained history, the runtime emits an explicit gap with
resynchronization required, followed by a deterministic snapshot/resync
batch. Overflow and projection failures likewise produce explicit gaps rather
than silently dropping continuity.

Historical logs remain a separate paginated journal query surface. Live
stream cursors and log-query cursors are intentionally different contracts.

## WebSurface and ChatGPT

Desktop hosts expose engine-neutral logical Surface IDs. Go retains ownership
of ChatGPT automation, authentication decisions, managed-agent lifecycle, and
fanout policy. The launcher owns WebView presentation and an opaque persistent
profile identity; cookies, storage, passwords, and browser profile paths are
not transferred to Go.

Managed-agent WebSurface leases use the same idle-expiry expectation as the
native browser backend. Capacity, cancellation, launcher loss, expiry, and
runtime shutdown release or fail leases deterministically. If a complete
Desktop host contract is unavailable, the existing Chromium/CDP provider
remains the fallback.

When a managed child stalls, Go may create a replacement generation with a
new physical WebSurface resource key but the **same public AgentID**. The
previous surface is fenced and cleaned up asynchronously with bounded orphan
accounting; a late close of the old surface cannot release the new lease.
Healthy direct-agent follow-ups retain the existing surface/conversation.
The launcher renders these Go-owned lifecycle updates but never decides
whether a generation is stale or may be retried. See
[Managed agents and recovery](managed-agents.md).

## Setup and notifications

Desktop setup composes the existing install, configuration, migration,
service, and managed-integration authorities. Setup is inspectable,
idempotent/resumable through inspect-execute-verify, reuses existing installs,
and does not expose generated secrets. Optional skipped state is launcher
presentation state and is not persisted as Go configuration.

Native Desktop notifications are delivered through the canonical notification
coordinator. Launcher delivery failure degrades only that notification path
and cannot fail the originating operation.

## Reference validation

The internal reference client and fake WebSurface host are validation
harnesses, not product UI. They exercise bootstrap/session authentication,
control and stream reconnect, stale-runtime rejection, operation dispatch,
callbacks, stream cursor recovery, setup, notifications, and Go-owned
ChatGPT/WebSurface behavior without requiring a launcher implementation.
