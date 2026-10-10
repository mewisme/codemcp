# Troubleshooting

Start here:

```bash
cm status
cm health
cm doctor
cm config verify
cm tunnel status
cm logs -f
```

## Broken historical systemd service keeps restarting

An old user-service definition may still reference an executable that was
removed by a later installation or a Go development rebuild. `cm restart`
and `cm down` operate on the **current** configuration root; neither removes
service definitions owned by another historical root.

On Linux, preview only CodeMCP-owned user-service definitions whose executable
is missing/unusable or reported by systemd as `203/EXEC`:

```bash
cm doctor --cleanup-services
cm doctor --cleanup-services --json
```

To remove **one** verified broken service definition:

```bash
cm doctor --cleanup-services --service-id chatgpt-mcp-user-aa20d6b03be1 --apply
```

The preview is read-only. Cleanup requires an explicit service ID, verifies
its embedded config-root hash and managed startup command, and rechecks that
the service has no live process before disabling and removing its user unit. Active,
unverified, and current-runtime services are never automatically deleted;
configurations, logs, and healthy services are preserved. macOS launchd,
Windows Scheduled Tasks, and system-scope services are not yet supported by
this cleanup command.

## Tunnel enabled but not connected

Verify the tunnel ID, runtime key, **Tunnels Read + Use**, OpenAI organization/workspace associations, and outbound HTTPS. OpenAI reference: <https://developers.openai.com/api/docs/guides/secure-mcp-tunnels>.

## ChatGPT cannot see the tunnel

Platform tunnel permissions and ChatGPT developer-mode workspace access are separate. Ensure the tunnel is associated with the target ChatGPT workspace, not only a Platform organization.

## Workspace path rejected

```bash
cm workspace list
cm workspace show ws_...
```

Register the project explicitly instead of widening access unnecessarily.

## Managed child appears stuck or retries repeatedly

Inspect the agent's recovery state and attempt generation through the operator
UI or managed-agent tools, then verify `cm status`, `cm doctor`, and
`cm logs -f`. A child which has not finished `agent_claim` within the
default 2-minute token lifetime is retried, even if its browser is already
idle. For a claimed working child, the normal no-tool-response timeout is
10 minutes with no in-flight tool calls. Verified ChatGPT Web generating/tool
activity may extend that window to a hard limit of 30 minutes, but a stale
browser tab or a frozen generating indicator cannot extend it indefinitely.
A replacement may have a new tab while the previous attempt's browser or
Desktop WebSurface is still being cleaned up.

Recovery carries only a bounded checkpoint and server-observed progress
facts, not the old browser conversation or hidden reasoning. Check current
workspace files, Git state, and process results before retrying an operation.
Repeated physical cleanup failures can reach the independent orphan ceiling,
temporarily delaying further replacements; do not reuse the old claimed
session. See [Managed agents and recovery](managed-agents.md).

## Telegram token change failed

Token changes reconcile the running runtime. On failure, CodeMCP attempts to restore the prior credential and reports rollback/reconciliation status.

```bash
cm telegram token status
cm status
cm logs -f
```

## Generic MCP HTTP fails

```bash
cm mcp http --help
```

Base is the direct-transport default. Use `--profile openai` only when the client needs the OpenAI projection. Protected HTTP still requires configured MCP authentication.

## Clean source checkout does not build

```bash
make bootstrap
make build
```

The Go binary embeds Browser Admin and Telegram Mini App assets. Canonical `make check`, `make test`, and `make test-race` build frontend assets first.

## Package-managed install does not self-upgrade

Homebrew, Scoop, Debian, and RPM remain package-manager-owned. Use that package manager's update flow. `cm upgrade` is for managed-direct ownership.
