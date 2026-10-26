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

`cm config ls` shows canonical accepted-value hints; `--no-accepts` hides that column.

Commit and pull request attribution are enabled by default through `attribution.commit` and `attribution.pull_request`. Attribution is effective only in builds that contain the verified CodeMCP attribution email. Source and developer builds leave that build-time identity empty by default, so they do not add CodeMCP attribution even while the persisted settings remain enabled.

```bash
cm config set attribution.commit false
cm config set attribution.pull_request false
```

`attribution.pull_request` applies only when pull request creation is owned by CodeMCP; it does not modify pull requests created by unrelated tools or shell commands.

Prefer domain commands such as `cm tunnel`, `cm telegram`, `cm llm`, and `cm integration` when a setting has richer lifecycle or secret semantics.

## Managed secrets

Credentials are not normal plaintext config values. Managed secrets include tunnel credentials, Telegram bot tokens, LLM provider credentials, TypeSafe/SystemOne keys, and supported upstream OAuth/client secrets.

Changing a credential that affects a running runtime is reconciled through its application owner rather than by writing a raw file.

## Cloudflare ingress

Cloudflare ingress configuration lives under `integrations.cloudflare`, not at the configuration root. `cm auth cloudflare create [--recover]`, `enable`, `disable`, and `status` manage its own MCP credential independently of the loopback-only `cm auth mcp` commands; `cm auth status` reports both without revealing token values. `integrations.cloudflare.quick.enabled` controls authenticated in-memory Quick Tunnel MCP ingress. `integrations.cloudflare.managed.enabled` controls the independent Dashboard-managed connector; `integrations.cloudflare.managed.token_env` names the environment variable containing the connector token (default `CF_TUNNEL_TOKEN`), not the secret itself. Both modes may be enabled together. Consult [Cloudflare integration](integrations.md#cloudflare-tunnel-embedded-go-module) for origin requirements and security constraints. Neither mode installs or manages a standalone tunnel binary.

## Authentication and exposure

HTTP MCP auth and local Admin auth are separate. The OpenAI tunnel runtime key is transport authentication and does not replace MCP/tool authorization.

```bash
cm auth --help
cm config ls
```

The default ChatGPT tunnel path does not require public inbound MCP exposure. If you enable direct HTTP, choose bind/exposure settings intentionally and keep authentication enabled unless you have a deliberate trusted-loopback exception.
