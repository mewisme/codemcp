<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../assets/branding/svg/dark/codemcp-wordmark-dark.svg">
    <img src="../assets/branding/svg/light/codemcp-wordmark-light.svg" width="300" alt="CodeMCP">
  </picture>
</p>

<h1 align="center">Documentation</h1>

<p align="center">
  <strong>Language:</strong> English · <a href="vi/index.md">Tiếng Việt</a>
</p>

The [project README](../README.md) explains what CodeMCP is and how to install it. This index groups the rest by intent.

## Getting started

| Document | Covers |
| --- | --- |
| [Quick start](getting-started/quick-start.md) | Install, activate a workspace, connect a first client |
| [Troubleshooting](troubleshooting.md) | Symptoms, causes and fixes |

## Integrations

| Document | Covers |
| --- | --- |
| [Telegram](integrations/telegram.md) · [Tiếng Việt](vi/integrations/telegram.md) | Private bot chat: BotFather setup, one-code pairing with local Approve/Deny, roles and permissions, notification privacy, token rotation, troubleshooting |

## Guides

| Document | Covers |
| --- | --- |
| [Editor UI](guides/editor-ui.md) | Sidebar, Control Center pages, status bar |
| [Capabilities](guides/capabilities.md) · [Tiếng Việt](vi/guides/capabilities.md) | Upstream MCP servers, trust, credentials, and the rules, prompts, agents, tools, workflows, profiles and bundles defined in files |
| [Permissions and operations](guides/permissions-and-operations.md) | The five permission modes, approvals, what is running, stopping it |
| [Runtimes & Assets](guides/runtimes-and-assets.md) | The Control Center page for `execute`'s runtimes: Bun download and verification, Python, kernels, settings, actions |
| [Browser](guides/browser.md) | The Camoufox browser, profiles, live viewer, provider sign-in |
| [Chat tasks and managed agents](guides/chat-tasks-and-managed-agents.md) | Person-mediated chat tasks, opt-in managed agents on any backend you enable, routing and failover, per-agent policy, MCP Tasks |
| [Agent backends](guides/agent-backends.md) | The Control Center page where managed agents are set up: ChatGPT Web, Gemini Web and model API endpoints, failover order, keys, budgets |
| [Memory and skills](guides/memory-and-skills.md) | Skills, project context, memory |
| [Telemetry and support reports](guides/telemetry-and-support-reports.md) | Opt-in anonymous counts, the events and codes sent, and the support report you read before it is sent |
| [Activity and call history](guides/activity-and-call-history.md) | The private, live record of every tool call: input, result, approvals, links, capture states, retention, export and clearing |

## Connections

| Document | Covers |
| --- | --- |
| [ChatGPT setup (step by step)](connections/chatgpt-setup.md) · [Tiếng Việt](vi/connections/chatgpt-setup.md) | OpenAI Secure MCP Tunnel, Cloudflare Named Tunnel, OAuth, ChatGPT custom MCP server fields and URLs |
| [Overview](connections/overview.md) | Choosing a transport and how each one authenticates |
| [Local HTTP](connections/local-http.md) | Loopback endpoint, protocol versions, listener security |
| [OpenAI Secure MCP Tunnel](connections/openai-tunnel.md) | Outbound tunnel setup |
| [Cloudflare tunnels](connections/cloudflare.md) | Embedded Named and Quick Tunnel connector, Access and OAuth modes |
| [OAuth](connections/oauth.md) | OAuth 2.1 ingress, consent, scopes, revocation |

## Concepts

| Document | Covers |
| --- | --- |
| [Architecture](concepts/architecture.md) | Components, envelope, policy flow, design decisions |
| [Coordination](concepts/coordination.md) | One active workspace, lease states, handoff, recovery |
| [Multi-root workspaces](concepts/multi-root.md) | Root ids, choosing a folder, folder changes, per-folder paths, project stores |
| [Security](concepts/security.md) | Threat model, trust boundaries, residual risks |
| [Provider terms](concepts/provider-terms.md) | Why chat tasks are person-mediated |

## Reference

| Document | Covers |
| --- | --- |
| [Configuration](reference/configuration.md) | Settings, environment variables, commands |
| [Tools](reference/tools.md) | Tool catalogue, categories, approval rules |
| [MCP modes](reference/mcp-modes.md) · [Tiếng Việt](vi/reference/mcp-modes.md) | Code mode (`search` + `execute`) and direct mode, switching, the two contracts, migration from `eval` |
| [Resources](reference/resources.md) | The `codemcp://` read-only references: families, grammar, paging, native MCP resources |
| [Prompts and help](reference/prompts.md) | MCP workflow prompts, `codemcp://help/...` guides, what they are and are not |
| [Execute](reference/eval.md) | Running Python and JavaScript/TypeScript cells in retained kernels: trust, state, limits, output |
| [Storage](reference/storage.md) | Where state lives, schema handling, backup and export |

## Development

| Document | Covers |
| --- | --- |
| [Building and testing](development/building-and-testing.md) | Toolchain, scripts, test layers |
| [Releasing](development/releasing.md) | Packaging, verification, manual publishing |
| [Compatibility](development/compatibility.md) | Supported editors, hosts and platforms, and what is covered by tests |
| [Writing prompts](development/prompts.md) | Authoring tool descriptions, guides and workflow prompts; the validator, token statistics and the tests that guard them |
| [Native prompts](development/native-ux.md) | Which editor notifications, Quick Picks and Input Boxes exist and why (a test keeps this list complete) |
| [Upstream sources](development/upstream-sources.md) | Third-party code incorporated into first-party crates |
| [Capability infrastructure](development/capability-infrastructure.md) | Upstream MCP and definition files: decisions, unsupported features, rollback, risk register |

Licenses and notices: [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md). Release history: [CHANGELOG.md](../CHANGELOG.md).
