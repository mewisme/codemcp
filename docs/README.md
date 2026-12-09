# CodeMCP documentation

Start with the [project README](../README.md) for what CodeMCP is and how to install it. This index groups the rest by intent.
Conventions for writing documentation are in [CONTRIBUTING.md](../CONTRIBUTING.md#documentation).

## Getting started and operating

| Document | Covers |
| --- | --- |
| [Editor UI](ui.md) | Sidebar views, Control Center pages, status bar, wording rules |
| [Configuration reference](configuration.md) | Settings, environment variables, commands |
| [Operations and permission modes](operations.md) | What is running, stopping it, the five permission modes, approvals |
| [Storage, upgrades and recovery](storage.md) | Where state lives, schema upgrades, backup and export |
| [Releasing](release.md) | Building, verifying and (manually) publishing a package |

## Connecting clients

| Document | Covers |
| --- | --- |
| [MCP surface](mcp.md) | Local HTTP endpoint, protocol versions, listener security, binding |
| [OpenAI Secure MCP Tunnel](openai-tunnel.md) | Outbound tunnel setup and behavior |
| [Cloudflare tunnels](cloudflare.md) | Embedded Named and Quick Tunnel connector, Access and OAuth modes |
| [OAuth for remote MCP clients](oauth.md) | OAuth 2.1 ingress, consent, scopes, revocation |

## Capabilities

| Document | Covers |
| --- | --- |
| [Tools, approvals and security model](tools.md) | Tool catalogue, categories, approval rules |
| [Intelligence](intelligence.md) | Skills, project context, memory |
| [Chat tasks and managed agents](agents.md) | Person-mediated chat tasks, opt-in managed agents, MCP Tasks |
| [Browser](browser.md) | Integrated Browser and installed-browser backends, provider sign-in |
| [Provider terms](provider-terms.md) | Why chat tasks are person-mediated |

## Concepts and architecture

| Document | Covers |
| --- | --- |
| [Architecture](architecture.md) | Components, envelope, policy flow, lifecycle |
| [Coordination](coordination.md) | One active workspace, lease states, handoff, recovery |
| [Security](security.md) | Threat model, trust boundaries, residual risk |
| [Decisions (ADRs)](adr/ADR-0001-gateway-placement.md) | One record per decision, `ADR-0001` to `ADR-0041`; each has a `Status:` line and later ADRs can supersede earlier ones |

## Verification and evidence

| Document | Covers |
| --- | --- |
| [Support matrix](support-matrix.md) | What was tested on which editor, host and platform |
| [Traceability](traceability.md) | Capability to implementation to test |
| [Verification record](audit/verification.md) | Commands run and their results |
| [Audit records](audit/capabilities.md) | Capability audit, evidence matrix, risks, performance, UI evidence ([evidence matrix](audit/evidence-matrix.md), [risks](audit/risks.md), [performance](audit/performance.md), [UI refactor](audit/ui-refactor.md), [final traceability](audit/final-traceability.md)) |
| [Early feasibility record](phase-0/README.md) | Archived research and spikes that preceded implementation |

Third-party and upstream notices: [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md). Release history: [CHANGELOG.md](../CHANGELOG.md).
