# Configuration

## Config root

Default:

```text
~/.cm/
```

Isolated root:

```bash
CM_CONFIG_DIR=/tmp/codemcp-test cm status
cm --config-dir /tmp/codemcp-test status
```

A config root owns structured config, secret-store identity, runtime state, logs, metadata cache, and workspace registry.

## Environment overrides

Environment variables are invocation-local unless a command explicitly writes configuration.

- `CM_CONFIG_DIR` selects the config/state root.
- `CM_INSTALL_INTEGRATIONS=0` (also `false`, `no`, or `off`) keeps install/bootstrap detection and reuse of existing integration executables but suppresses downloads for missing managed integration assets.
- `CM_INSTALL_INTEGRATIONS=1` (also `true`, `yes`, or `on`) keeps the default behavior of provisioning missing eligible managed integrations.

`cm install --no-install-integrations` is the CLI equivalent of the false environment value and takes precedence over `CM_INSTALL_INTEGRATIONS`. Invalid environment values are rejected rather than treated as enabled.

## Settings

```bash
cm config ls
cm config get <key>
cm config set <key> <value>
cm config unset <key>
cm config verify
```

Additional supported operations include `cm config path`, `snapshot`, `diff`, `patch`, `why`, `rotate`, `reveal`, and `migrate`. Inspect their help and authorization requirements before use. The CLI does not offer a portable configuration bundle transfer workflow; back up the configuration root through your own protected backup process.

`cm config ls` shows canonical accepted-value hints; `--no-accepts` hides that column.

Commit and pull request attribution are enabled by default through `attribution.commit` and `attribution.pull_request`. Attribution is effective only in builds that contain the verified CodeMCP attribution email. Source and developer builds leave that build-time identity empty by default, so they do not add CodeMCP attribution even while the persisted settings remain enabled.

```bash
cm config set attribution.commit false
cm config set attribution.pull_request false
```

`attribution.pull_request` applies only when pull request creation is owned by CodeMCP; it does not modify pull requests created by unrelated tools or shell commands.

Prefer domain commands such as `cm transport`, `cm telegram`, `cm llm`, and `cm integration` when a setting has richer lifecycle or secret semantics. `cm tunnel`, `cm http`, and `cm auth` are retained compatibility command paths, not the names of schema-v1 storage fields.

## Transport-owned config schema

Current saved `config.json` has `"schema_version": 1` and a `"transports"` object. Transport ownership is independent of integrations and runtime lifecycle:

| Transport config path | Purpose |
| --- | --- |
| `transports.http` | Local HTTP MCP listener, port, exposure, security, and loopback MCP authentication. |
| `transports.cloudflare` | Cloudflare Quick and Dashboard-managed ingress and its separate MCP authentication. |
| `transports.openai` | OpenAI Secure MCP Tunnel connection and administration options. |

For example, `transports.http.mcp.enabled`, `transports.cloudflare.quick.enabled`, `transports.cloudflare.managed.enabled`, and `transports.openai.enabled` are separate settings. The prior top-level `http` and `tunnel` objects and `integrations.cloudflare` are **legacy storage paths**, not the current JSON layout. The new layout rejects conflicting legacy and canonical transport objects rather than silently choosing one.

Use validated CLI settings rather than hand-editing a running config:

```bash
cm transport list
cm transport http status
cm transport http auth create
cm transport http enable
cm transport http disable
cm transport cloudflare status
cm transport cloudflare auth create
cm transport cloudflare quick enable
cm transport cloudflare managed disable
cm transport openai status
cm config get transports.http.mcp.enabled
cm config get transports.cloudflare.quick.enabled
cm config get transports.openai.enabled
```

Create or recover the corresponding MCP credential before enabling an authenticated HTTP or Cloudflare listener. Cloudflare authentication does not use the loopback HTTP credential.

### Schema version and migration

When a supported legacy JSON configuration is read or saved, CodeMCP converts its transport fields to schema v1 and creates a private `config.json.pre-transports-v1.bak` **before** rewriting the original. The backup is in the same configuration root and has mode `0600`. CodeMCP will not overwrite an existing backup if its contents differ from the legacy file or its permissions are unsafe; the operation fails and requires operator review. Retain the backup until you have verified the migrated runtime, registered workspaces, and credentials.

After upgrading, inspect the effective root and verify the migrated config:

```bash
cm config path
cm config verify
cm transport list
cm status
```

If migration stops on a backup conflict, inspect the original and backup offline, resolve the discrepancy deliberately, and retry. Do not delete an existing backup automatically or copy managed secrets into issue reports. These migration backups are local recovery artifacts, **not** portable config bundles.

## Managed secrets

Credentials are not normal plaintext config values. Managed secrets include tunnel credentials, Telegram bot tokens, LLM provider credentials, TypeSafe/SystemOne keys, and supported upstream OAuth/client secrets.

Changing a credential that affects a running runtime is reconciled through its application owner rather than by writing a raw file.

## Cloudflare ingress

Cloudflare ingress configuration lives under `transports.cloudflare`, separately from integrations, local HTTP, and the OpenAI tunnel. `cm transport cloudflare auth create [--recover]`, `enable`, `disable`, and `status` manage its MCP credential independently of `cm transport http auth` (also available as `cm auth mcp`). `cm auth status` reports both credential states without revealing token values. `transports.cloudflare.quick.enabled` controls authenticated in-memory Quick Tunnel MCP ingress. `transports.cloudflare.managed.enabled` controls the Dashboard-managed connector; `transports.cloudflare.managed.token_env` names a `CM_SECRET_`-prefixed **one-time import environment variable** (default `CM_SECRET_CLOUDFLARE_TOKEN`), **not** the secret value. The connector token is stored in encrypted SecretStore and used without the environment variable after successful import. Both modes may be enabled together. Consult [Cloudflare integration](integrations.md#cloudflare-tunnel-embedded-go-module) for origin requirements and security constraints. Neither mode installs or manages a standalone tunnel binary.

## Authentication and exposure

HTTP MCP auth and local Admin auth are separate. The OpenAI tunnel runtime key is transport authentication and does not replace MCP/tool authorization.

```bash
cm auth --help
cm transport http auth status
cm transport cloudflare auth status
cm transport list
```

The default ChatGPT tunnel path does not require public inbound MCP exposure. If you enable direct HTTP, choose bind/exposure settings intentionally and keep authentication enabled unless you have a deliberate trusted-loopback exception.

For an intentionally unauthenticated, **loopback-only** MCP HTTP listener, acknowledge that exception before disabling its authentication:

```bash
cm config set transports.http.exposure.mode none
cm config set transports.http.security.allow_unauthenticated_loopback true
cm transport http auth disable
cm transport http enable
```

This exception applies only to the local HTTP listener (`transports.http.*`), never to Cloudflare ingress (`transports.cloudflare.*`). Any local process can access that unauthenticated listener. To restore authentication, create a local HTTP MCP credential with `cm transport http auth create`, then use `cm transport http auth enable`; disable the loopback exception afterward.
