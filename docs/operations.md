# Operations

## Runtime lifecycle

```bash
cm up
cm status
cm restart
cm down
```

The short commands are official equivalents of `cm runtime up`, `cm runtime restart`, and `cm runtime down`, respectively. Both spellings manage the same runtime and service. `cm runtime status`, `cm runtime logs`, and `cm runtime doctor` also provide grouped command paths.

Foreground debugging:

```bash
cm serve
```

## Health and logs

```bash
cm status
cm health
cm doctor
cm logs -f
cm transport openai status
cm transport list
cm transport http status
cm transport cloudflare status
```

`cm transport` groups independent MCP transport management. It does not change the scope of a full `cm restart` or bypass transport-specific authentication.

Logs can contain project paths or command output. Review diagnostics before sharing them.

## Operator interfaces

- **CLI** — scripting and automation; `cm <command> --help` is the command truth.
- **TUI** — `cm tui` for full-screen runtime/workspace/config/log/approval operation.
- **Desktop** — native Tauri operator shell backed by the local authenticated Go runtime.
- **Telegram** — optional notifications and interactive administration.

Telegram token set/remove reconciles a running runtime transactionally. Failed reconciliation restores the prior credential when possible.

## Upgrading from a release with Browser Admin

The local Browser Admin HTTP listener, REST API, sign-in token and bundled
Browser Admin UI have been retired. Use the native Desktop client for
interactive runtime management, `cm tui` for terminal administration, or the
documented CLI and Telegram operations. Direct MCP HTTP (including incoming
MCP OAuth), stdio, Telegram Mini App and OpenAI tunnel administration are
separate and remain supported.

Released `v0.3.3` and supported legacy config files are migrated when read:
`http.admin.*` and old root-level Admin HTTP/auth fields no longer appear in
current saved configuration or status. MCP HTTP settings,
MCP bearer credentials, tunnel runtime credentials and OpenAI tunnel
administration settings are preserved in the current transport-owned layout.
The obsolete Admin bearer credential cannot
authenticate to any runtime listener; managed configuration purge may clean
it up. No Admin port or replacement HTTP admin endpoint needs to be opened.

The current configuration layout stores independent ingress settings under
`transports.http`, `transports.cloudflare`, and `transports.openai` with
`schema_version: 1`. When CodeMCP converts a legacy JSON configuration, it
first creates `config.json.pre-transports-v1.bak` in the same config directory.
See [Configuration](configuration.md#schema-version-and-migration) for the
backup conflict and recovery rules.

Before upgrading a managed-direct install, back up your selected CodeMCP
configuration and workspace registry. After upgrading, verify the same config
root with:

```bash
cm config verify
cm status
cm config get transports.http.mcp.auth.enabled
cm workspace list
cm transport openai status
```

If an OAuth provider previously redirected to the removed Admin callback
endpoint, start **a new OAuth login** with the protected manual completion
flow described in [Integrations](integrations.md#upstream-mcp-oauth-without-browser-admin).
Register an acceptable redirect URI with the provider first; never reuse
an authorization code issued to an old callback.

## Updates and install ownership

**Managed direct**

```bash
cm upgrade
```

Managed-direct upgrades verify, stage, activate, and preserve rollback behavior.

**Homebrew / Scoop / Debian / RPM**

These remain package-manager-owned. Update with the package manager instead of bypassing ownership with direct self-update.

Package removal does not automatically delete per-user CodeMCP config or registered workspace state.

## Uninitialize

```bash
cm uninit
```

Uninitialization targets CodeMCP user/config state and is different from removing a binary/package.
